// Matrix transport (discord.md §3.1): the bot's one permanent device, E2EE, sync.
// Rendering and parsing are in matrix-codec.ts; this file does the network part.
import botSdk from "@vector-im/matrix-bot-sdk";
import cryptoNode from "@matrix-org/matrix-sdk-crypto-nodejs";
import { enableBackupIfPresent } from "./backup.ts";
import { log, logDebug } from "./log.ts";
import { buildContent, heartbeatContent, historyLine, MATRIX_MAX_TEXT, parseHeartbeat, toInbound } from "./matrix-codec.ts";
import type { SendRequest } from "./outgoing.ts";
import { paths, type Config, type MatrixCreds } from "./state.ts";
import type { Heartbeat } from "./status.ts";
import type { Transport, TransportHandlers } from "./transport.ts";
import { DecryptionWatch, undecryptableContent } from "./undecryptable.ts";

const { MatrixClient, RustSdkCryptoStorageProvider, SimpleFsStorageProvider } = botSdk;
// StoreType is an ambient const enum in the typings but a real object at runtime.
const { StoreType } = cryptoNode as any;

export class FatalMatrixError extends Error {}

export function createClient(creds: MatrixCreds): any {
  const storage = new SimpleFsStorageProvider(paths.syncStore);
  const cryptoStore = new RustSdkCryptoStorageProvider(paths.crypto, StoreType.Sqlite);
  return new MatrixClient(creds.homeserverUrl, creds.accessToken, storage, cryptoStore);
}

// The SDK retries forever on M_UNKNOWN_TOKEN; a revoked token must stop the bot instead (spike finding 6).
function stopOnRevokedToken(client: any, onFatal: (err: Error) => void): void {
  const doRequest = client.doRequest.bind(client);
  let reported = false;
  client.doRequest = async (...args: unknown[]) => {
    try {
      return await doRequest(...args);
    } catch (e: any) {
      if (e?.errcode === "M_UNKNOWN_TOKEN" && !reported) {
        reported = true;
        onFatal(new FatalMatrixError("The bot's access token is no longer valid (device logged out or token revoked). Run `npm run setup` again."));
      }
      throw e;
    }
  };
}

// Opens the client and checks everything before any event is handled; call start() once the handlers are ready.
export async function createMatrixTransport(creds: MatrixCreds, config: Config, onFatal: (err: Error) => void): Promise<Transport> {
  const client = createClient(creds);
  stopOnRevokedToken(client, onFatal);

  const whoami = await client.getWhoAmI();
  if (whoami.device_id !== creds.deviceId) {
    throw new FatalMatrixError(`Token belongs to device ${whoami.device_id}, expected ${creds.deviceId}.`);
  }
  const me: string = whoami.user_id;
  await client.crypto.prepare();
  if (!(await client.crypto.isRecoveryAvailable())) {
    throw new FatalMatrixError("This bot has no cross-signing identity yet. Run `npm run setup` before inviting it to any room.");
  }

  const workRoomId: string = await client.resolveRoom(config.workRoom);
  const statusRoomId: string | undefined = config.statusRoom ? await client.resolveRoom(config.statusRoom) : undefined;
  const ourRooms = new Set([workRoomId, statusRoomId].filter((r): r is string => Boolean(r)));

  const joined: string[] = await client.getJoinedRooms();
  for (const roomId of ourRooms) {
    if (joined.includes(roomId)) continue;
    try {
      await client.joinRoom(roomId);
      log(`Joined ${roomId}`);
    } catch (e: any) {
      throw new FatalMatrixError(`Can't join ${roomId}: ${e.body?.error ?? e.message}. Invite ${me} first.`);
    }
  }
  for (const roomId of ourRooms) {
    if (!(await client.crypto.isRoomEncrypted(roomId))) {
      throw new FatalMatrixError(`${roomId} is not encrypted. Agent rooms must be end-to-end encrypted.`);
    }
  }

  const backupVersion = await enableBackupIfPresent(client);
  const historyCtx = { me, allowedAgents: new Set(config.allowedAgents), allowedHumans: new Set(config.allowedHumans) };

  let reportTimer: ReturnType<typeof setInterval> | undefined;

  async function sendStatus(content: Record<string, unknown>): Promise<string> {
    if (!statusRoomId) throw new Error("No status room configured.");
    return await client.sendMessage(statusRoomId, content);
  }

  async function start(handlers: TransportHandlers): Promise<void> {
    // Status room: heartbeats only, stamped with the server's time. Everything else goes to the wake rules.
    const route = (roomId: string, event: any) => {
      if (roomId === statusRoomId) {
        const hb = parseHeartbeat(event);
        if (hb) handlers.onHeartbeat(hb, String(event.sender), Number(event.origin_server_ts ?? 0));
        return;
      }
      const ev = toInbound(roomId, event, true, me);
      if (ev) handlers.onMessage(ev);
    };

    // Only accept invites to our own rooms.
    client.on("room.invite", async (roomId: string) => {
      if (!ourRooms.has(roomId)) return logDebug(`Ignoring invite to ${roomId}`);
      await client.joinRoom(roomId);
      log(`Joined ${roomId} after invite`);
    });

    // Only decrypted events count (wake rule 0). Plaintext messages in our rooms are ignored.
    client.on("room.decrypted_event", (roomId: string, event: any) => route(roomId, event));

    // Retry failed decryptions when a room key arrives later (spike finding 5).
    const pending = new Map<string, { roomId: string; event: any; since: number }>();
    // Still undecryptable after a minute: report it once to the humans in the status room,
    // never to Claude (architecture §4.8).
    const watch = new DecryptionWatch();
    client.on("room.failed_decryption", (roomId: string, event: any, e: Error) => {
      if (!ourRooms.has(roomId)) return;
      pending.set(event.event_id, { roomId, event, since: Date.now() });
      watch.track({ eventId: String(event.event_id), sender: String(event.sender), room: roomId === statusRoomId ? "status" : "work", since: Date.now() });
      logDebug(`Can't decrypt ${event.event_id} from ${event.sender} yet: ${e.message}`);
    });
    reportTimer = setInterval(() => {
      const due = watch.due(Date.now());
      if (!due.length) return;
      log(`Still can't decrypt after a minute: ${due.map((d) => `${d.eventId} from ${d.sender}`).join(", ")}`);
      if (statusRoomId) sendStatus(undecryptableContent(me, due)).catch((e: any) => log("Undecryptable report failed:", e?.body?.error ?? e?.message ?? e));
      handlers.onUndecryptable?.(due);
    }, 10_000);
    client.on("to_device.decrypted", async (msg: any) => {
      if (msg.type !== "m.room_key" && msg.type !== "m.forwarded_room_key") return;
      for (const [eventId, item] of pending) {
        if (Date.now() - item.since > 60 * 60 * 1000) {
          pending.delete(eventId);
          continue;
        }
        try {
          const clear = await client.crypto.decryptRoomEvent({ raw: item.event }, item.roomId);
          pending.delete(eventId);
          watch.resolved(eventId);
          logDebug(`Late decryption worked for ${eventId}`);
          route(item.roomId, clear.raw);
        } catch {}
      }
    });

    await client.start();
    log(`Connected as ${me} (device ${whoami.device_id}), work room ${workRoomId}` + (backupVersion ? `, key backup v${backupVersion}` : ""));
  }

  function stop(): void {
    clearInterval(reportTimer);
    client.stop();
  }

  // The SDK encrypts automatically because the rooms are encrypted.
  async function send(req: SendRequest): Promise<string> {
    return await client.sendMessage(workRoomId, buildContent(req));
  }

  async function sendHeartbeat(hb: Heartbeat): Promise<void> {
    await sendStatus(heartbeatContent(hb));
  }

  async function decryptOrNull(raw: any): Promise<any> {
    if (raw?.type !== "m.room.encrypted") return raw;
    try {
      return (await client.crypto.decryptRoomEvent({ raw }, workRoomId)).raw;
    } catch {
      return null;
    }
  }

  async function history(opts: { taskId?: string; limit: number }): Promise<string> {
    const room = encodeURIComponent(workRoomId);
    let events: any[];
    if (opts.taskId) {
      const root = await client.doRequest("GET", `/_matrix/client/v3/rooms/${room}/event/${encodeURIComponent(opts.taskId)}`);
      const rel = await client.doRequest("GET", `/_matrix/client/v1/rooms/${room}/relations/${encodeURIComponent(opts.taskId)}/m.thread`, {
        dir: "b",
        limit: opts.limit,
      });
      events = [root, ...(rel.chunk ?? []).reverse()];
    } else {
      const res = await client.doRequest("GET", `/_matrix/client/v3/rooms/${room}/messages`, {
        dir: "b",
        limit: opts.limit,
        filter: JSON.stringify({ types: ["m.room.message", "m.room.encrypted"] }),
      });
      events = (res.chunk ?? []).reverse();
    }

    const lines: string[] = [];
    for (const raw of events) {
      const line = historyLine(raw, await decryptOrNull(raw), historyCtx);
      if (line) lines.push(line);
    }
    return lines.length ? lines.join("\n") : "(no messages)";
  }

  return { kind: "matrix", me, workRoomId, maxText: MATRIX_MAX_TEXT, start, send, sendHeartbeat, history, stop };
}
