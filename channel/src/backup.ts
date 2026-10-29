// Server-side room key backup (architecture §4.8, proven in spike M0.5).
import cryptoNode from "@matrix-org/matrix-sdk-crypto-nodejs";
import { log } from "./log.ts";

const { BackupDecryptionKey, SecretStorageKey } = cryptoNode;
const BACKUP_SECRET = "m.megolm_backup.v1";

async function accountDataOrNull(client: any, type: string): Promise<any> {
  try {
    const content = await client.getAccountData(type);
    return content && Object.keys(content).length ? content : null;
  } catch {
    return null;
  }
}

export async function openSecretStorage(client: any, recoveryKey: string) {
  const def = await accountDataOrNull(client, "m.secret_storage.default_key");
  if (!def?.key) throw new Error("This bot has no secret storage yet.");
  const eventType = `m.secret_storage.key.${def.key}`;
  const description = await client.getAccountData(eventType);
  return SecretStorageKey.fromAccountData(recoveryKey, eventType, JSON.stringify(description));
}

// The spec signs auth_data. The SDK's signAndCreateKeyBackupVersion/updateKeyBackupVersion sign the
// whole {algorithm, auth_data} object instead, which no client can verify, so we sign it ourselves.
async function signedAuthData(client: any, publicKey: string) {
  const authData = { public_key: publicKey };
  return { ...authData, signatures: await client.crypto.sign(authData) };
}

async function isTrusted(client: any, info: any): Promise<boolean> {
  const machine = client.crypto.engine.machine;
  if ((await machine.verifyBackup(JSON.stringify(info))).trusted()) return true;
  // Also trust a backup whose private key this device holds locally (saved by setup).
  const local = await machine.getBackupKeys();
  return Boolean(
    local.decryptionKeyBase64 &&
      local.backupVersion === info.version &&
      BackupDecryptionKey.fromBase64(local.decryptionKeyBase64).megolmV1PublicKey.publicKeyBase64 === info.auth_data.public_key,
  );
}

// Reuses the backup whose key is in secret storage, or creates a new version and stores its key there.
export async function ensureBackup(client: any, recoveryKey: string): Promise<{ version: string; created: boolean }> {
  const ssKey = await openSecretStorage(client, recoveryKey);
  const machine = client.crypto.engine.machine;
  const info = await client.getKeyBackupVersion();
  const stored = await accountDataOrNull(client, BACKUP_SECRET);
  if (info && stored) {
    const key = BackupDecryptionKey.fromBase64(ssKey.decrypt(JSON.stringify(stored), BACKUP_SECRET));
    if (key.megolmV1PublicKey.publicKeyBase64 === info.auth_data.public_key) {
      await machine.saveBackupDecryptionKey(key, info.version);
      if (!(await machine.verifyBackup(JSON.stringify(info))).trusted()) {
        await client.doRequest("PUT", `/_matrix/client/v3/room_keys/version/${info.version}`, null, {
          algorithm: info.algorithm,
          auth_data: await signedAuthData(client, info.auth_data.public_key),
          version: info.version,
        });
        log(`Re-signed key backup version ${info.version}.`);
      }
      return { version: info.version, created: false };
    }
    log(`Backup version ${info.version} doesn't match the key in secret storage; creating a new version.`);
  }
  const key = BackupDecryptionKey.createRandomKey();
  const pub = key.megolmV1PublicKey;
  const { version } = await client.doRequest("POST", "/_matrix/client/v3/room_keys/version", null, {
    algorithm: pub.algorithm,
    auth_data: await signedAuthData(client, pub.publicKeyBase64),
  });
  await client.setAccountData(BACKUP_SECRET, JSON.parse(ssKey.encrypt(key.toBase64(), BACKUP_SECRET)));
  await machine.saveBackupDecryptionKey(key, version);
  return { version, created: true };
}

// The SDK only keeps "backup enabled" in memory, so this runs on every start (spike finding 7).
export async function enableBackupIfPresent(client: any): Promise<string | null> {
  const info = await client.getKeyBackupVersion();
  if (!info) {
    log("No server-side key backup for this bot. Run `npm run setup` to create one.");
    return null;
  }
  if (!(await isTrusted(client, info))) {
    log(`Key backup version ${info.version} isn't signed by this bot and its key isn't stored here; not using it. Run \`npm run setup\`.`);
    return null;
  }
  await client.enableKeyBackup(info);
  void client.crypto.engine.backupRoomKeys().catch((e: Error) => log("Key backup upload failed:", e.message));
  return info.version;
}
