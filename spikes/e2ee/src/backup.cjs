// Server-side room key backup for the spike bot (architecture §4.8).
//
//   npm run backup
//
// 1. Opens secret storage with the bot's recovery key.
// 2. Reuses the backup whose key is in secret storage, or creates a new backup
//    version and stores its private key in secret storage ("m.megolm_backup.v1").
// 3. Enables the backup and uploads all room keys from the local crypto store.
// 4. Restore check: re-derives the backup key from the recovery key alone (as a
//    rebuilt bot would), downloads the backup and decrypts every session in it.
//
// The recovery key comes from SPIKE_RECOVERY_KEY, or from RECOVERY_KEY.txt in the
// state dir if it is still there. It is never printed.
const fs = require("node:fs");
const { BackupDecryptionKey, SecretStorageKey } = require("@matrix-org/matrix-sdk-crypto-nodejs");
const paths = require("./paths.cjs");
const { log, loadCreds, acquireLock, createClient } = require("./bot.cjs");

const BACKUP_SECRET = "m.megolm_backup.v1";

function readRecoveryKey() {
  if (process.env.SPIKE_RECOVERY_KEY) return process.env.SPIKE_RECOVERY_KEY.trim();
  if (fs.existsSync(paths.recoveryKeyFile)) return fs.readFileSync(paths.recoveryKeyFile, "utf8").trim();
  console.error(`No recovery key. Set SPIKE_RECOVERY_KEY, or put it back into ${paths.recoveryKeyFile} for this run.`);
  process.exit(1);
}

async function accountDataOrNull(client, type) {
  try {
    const content = await client.getAccountData(type);
    return content && Object.keys(content).length ? content : null;
  } catch {
    return null;
  }
}

// Same lookup the SDK does internally: default key ID → key description → key.
async function openSecretStorage(client, recoveryKey) {
  const def = await accountDataOrNull(client, "m.secret_storage.default_key");
  if (!def?.key) throw new Error("This bot has no secret storage. Run `npm run spike` first to create its identity.");
  const eventType = `m.secret_storage.key.${def.key}`;
  const description = await client.getAccountData(eventType);
  return SecretStorageKey.fromAccountData(recoveryKey, eventType, JSON.stringify(description));
}

async function main() {
  const creds = loadCreds();
  acquireLock();
  const { client } = await createClient(creds, { autojoin: false });
  const machine = client.crypto.engine.machine;
  const ssKey = await openSecretStorage(client, readRecoveryKey());

  let info = await client.getKeyBackupVersion();
  const stored = await accountDataOrNull(client, BACKUP_SECRET);
  let backupKey;
  let created = false;
  if (info && stored) {
    backupKey = BackupDecryptionKey.fromBase64(ssKey.decrypt(JSON.stringify(stored), BACKUP_SECRET));
    if (backupKey.megolmV1PublicKey.publicKeyBase64 !== info.auth_data.public_key) {
      throw new Error(`Backup version ${info.version} on the server doesn't match the key in secret storage.`);
    }
    log(`Reusing backup version ${info.version}`);
  } else {
    if (info) log(`Backup version ${info.version} exists but its key isn't in secret storage; creating a new version.`);
    backupKey = BackupDecryptionKey.createRandomKey();
    const pub = backupKey.megolmV1PublicKey;
    await client.signAndCreateKeyBackupVersion({ algorithm: pub.algorithm, auth_data: { public_key: pub.publicKeyBase64 } });
    await client.setAccountData(BACKUP_SECRET, JSON.parse(ssKey.encrypt(backupKey.toBase64(), BACKUP_SECRET)));
    info = await client.getKeyBackupVersion();
    created = true;
    log(`Created backup version ${info.version}, key stored in secret storage`);
  }

  await machine.saveBackupDecryptionKey(backupKey, info.version);
  await client.enableKeyBackup(info);

  // Each call uploads one batch; repeat until every local room key is backed up.
  for (let i = 0; i < 100; i++) {
    const counts = await machine.roomKeyCounts();
    if (counts.backedUp >= counts.total) break;
    await client.crypto.engine.backupRoomKeys();
  }
  const counts = await machine.roomKeyCounts();
  log(`Local room keys: ${counts.total}, backed up: ${counts.backedUp}`);

  // Restore check, using only the recovery key and the server.
  const restoredKey = BackupDecryptionKey.fromBase64(
    ssKey.decrypt(JSON.stringify(await client.getAccountData(BACKUP_SECRET)), BACKUP_SECRET),
  );
  const backup = await client.doRequest("GET", "/_matrix/client/v3/room_keys/keys", { version: info.version });
  let decrypted = 0;
  let failed = 0;
  const rooms = Object.entries(backup.rooms ?? {});
  for (const [, room] of rooms) {
    for (const [, session] of Object.entries(room.sessions ?? {})) {
      const d = session.session_data;
      try {
        const exported = JSON.parse(restoredKey.decryptV1(d.ephemeral, d.mac, d.ciphertext));
        if (exported.session_key) decrypted++;
        else failed++;
      } catch {
        failed++;
      }
    }
  }

  const report = {
    ok: counts.total > 0 && counts.backedUp === counts.total && decrypted === counts.total && failed === 0,
    backupVersion: info.version,
    created,
    roomKeysLocal: counts.total,
    roomKeysBackedUp: counts.backedUp,
    roomsInBackup: rooms.length,
    sessionsDecryptedWithRecoveryKeyOnly: decrypted,
    sessionsFailed: failed,
  };
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

main().catch((e) => {
  console.error("Backup failed:", e.body?.error || e.message || e);
  process.exit(1);
});
