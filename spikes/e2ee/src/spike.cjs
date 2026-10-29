// E2EE spike for agent-mesh (architecture §4.8, milestone M0.5).
//
//   npm run spike    one-shot test: set up identity, send an encrypted message,
//                    confirm we can decrypt it, print a JSON report, exit 0/1
//   npm run listen   stay online, answer "!ping" with "pong" (Ctrl+C to stop)
//
// Optional env:
//   SPIKE_RECOVERY_KEY  confirm an existing identity on a fresh crypto store
//   SPIKE_TIMEOUT_S     seconds to wait for our own message to decrypt (default 30)
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const paths = require("./paths.cjs");
const { log, loadCreds, acquireLock, createClient } = require("./bot.cjs");

const mode = process.argv[2] === "listen" ? "listen" : "test";
const timeoutS = Number(process.env.SPIKE_TIMEOUT_S || 30);

async function ensureIdentity(client) {
  if (!(await client.crypto.isRecoveryAvailable())) {
    const recoveryKey = await client.crypto.createIdentity();
    fs.writeFileSync(paths.recoveryKeyFile, recoveryKey + "\n", { mode: 0o600 });
    log(`Created cross-signing identity. Recovery key written to ${paths.recoveryKeyFile}`);
    log("Move it into your password manager, then delete that file.");
    return "created";
  }
  if (process.env.SPIKE_RECOVERY_KEY) {
    await client.crypto.confirmIdentityWithRecoveryKey(process.env.SPIKE_RECOVERY_KEY);
    return "confirmed-with-recovery-key";
  }
  return "existing";
}

async function main() {
  const creds = loadCreds();
  acquireLock();
  const { client, whoami } = await createClient(creds);
  const identity = await ensureIdentity(client);

  const roomId = await client.resolveRoom(creds.room);
  if (!(await client.getJoinedRooms()).includes(roomId)) {
    try {
      await client.joinRoom(roomId);
    } catch (e) {
      // Expected on the very first run: set up identity first, invite afterwards, so other
      // clients never cache this bot as "no devices" (see HANDOFF gotchas).
      log(`Identity is ready (${identity}), but the bot can't join ${creds.room} yet: ${e.body?.error || e.message}`);
      log(`Invite ${whoami.user_id} to the room now, then run this again.`);
      process.exit(2);
    }
    log(`Joined ${creds.room}`);
  }
  if (!(await client.crypto.isRoomEncrypted(roomId))) {
    console.error(`${creds.room} is NOT encrypted. Enable encryption on the room and retry.`);
    process.exit(1);
  }

  const nonce = crypto.randomBytes(4).toString("hex");
  const stats = { decrypted: 0, failedDecryption: 0, selfEcho: false };

  // Diagnostics: which to-device messages (e.g. room keys) reach us. Types and senders only, never content.
  const processSync = client.processSync.bind(client);
  client.processSync = async (raw, emitFn) => {
    for (const ev of raw?.to_device?.events ?? []) log(`to-device in: ${ev.type} from ${ev.sender}`);
    return processSync(raw, emitFn);
  };

  // Events that failed to decrypt, retried when new room keys arrive (architecture §4.8).
  const pending = new Map();
  client.on("to_device.decrypted", async (msg) => {
    log(`to-device decrypted: ${msg.type} from ${msg.sender}`);
    if (msg.type !== "m.room_key" && msg.type !== "m.forwarded_room_key") return;
    for (const [eventId, raw] of pending) {
      try {
        const clear = await client.crypto.decryptRoomEvent({ raw }, roomId);
        pending.delete(eventId);
        stats.failedDecryption--;
        stats.decrypted++;
        log(`Late decrypt OK for ${eventId}`);
        await onMessage(roomId, clear.raw);
      } catch {}
    }
  });

  client.on("room.decrypted_event", (rid) => {
    if (rid === roomId) stats.decrypted++;
  });
  client.on("room.failed_decryption", (rid, event, e) => {
    if (rid !== roomId) return;
    stats.failedDecryption++;
    pending.set(event.event_id, event);
    log(`Could not decrypt ${event.event_id} from ${event.sender} (device ${event.content?.device_id}, session ${event.content?.session_id}): ${e.message}`);
  });
  client.on("room.message", (rid, event) => onMessage(rid, event));

  async function onMessage(rid, event) {
    if (rid !== roomId || !event.content?.body) return;
    const body = event.content.body;
    if (event.sender === whoami.user_id) {
      if (body.includes(`nonce=${nonce}`)) stats.selfEcho = true;
      return;
    }
    log(`recv ${event.sender}: ${body}`);
    if (mode === "listen" && body.trim() === "!ping") {
      await client.replyNotice(roomId, event, `pong from ${os.hostname()} (${process.platform}), decrypted ok`);
    }
  }

  await client.start();
  const sentEventId = await client.sendText(
    roomId,
    `agent-mesh E2EE spike: hello from ${os.hostname()} (${process.platform}-${process.arch}) nonce=${nonce}`,
  );
  log(`Sent encrypted message ${sentEventId}`);

  if (mode === "listen") {
    log(`Listening in ${creds.room}. Send "!ping" from Element. Ctrl+C to stop.`);
    return;
  }

  const deadline = Date.now() + timeoutS * 1000;
  while (!stats.selfEcho && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
  }
  client.stop();

  const report = {
    ok: stats.selfEcho && stats.failedDecryption === 0,
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    userId: whoami.user_id,
    deviceId: whoami.device_id,
    identity,
    room: creds.room,
    roomEncrypted: true,
    sentEventId,
    ownMessageDecrypted: stats.selfEcho,
    decryptedEvents: stats.decrypted,
    failedDecryptions: stats.failedDecryption,
  };
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

main().catch((e) => {
  console.error("Spike failed:", e.body?.error || e.message || e);
  process.exit(1);
});
