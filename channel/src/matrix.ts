// Matrix side of the channel: the bot's one permanent device, E2EE, sync.
import botSdk from "@vector-im/matrix-bot-sdk";
import cryptoNode from "@matrix-org/matrix-sdk-crypto-nodejs";
import { enableBackupIfPresent } from "./backup.ts";
import { toInbound, type Inbound } from "./filter.ts";
import { log, logDebug } from "./log.ts";
import { paths, type Config, type Creds } from "./state.ts";

const { MatrixClient, RustSdkCryptoStorageProvider, SimpleFsStorageProvider } = botSdk;
// StoreType is an ambient const enum in the typings but a real object at runtime.
const { StoreType } = cryptoNode as any;

export class FatalMatrixError extends Error {}

export function createClient(creds: Creds): any {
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
export async function prepare(creds: Creds, config: Config, onFatal: (err: Error) => void) {
  const client = createClient(creds);
  stopOnRevokedToken(client, onFatal);

  const whoami = await client.getWhoAmI();
  if (whoami.device_id !== creds.deviceId) {
    throw new FatalMatrixError(`Token belongs to device ${whoami.device_id}, expected ${creds.deviceId}.`);
  }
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
      throw new FatalMatrixError(`Can't join ${roomId}: ${e.body?.error ?? e.message}. Invite ${whoami.user_id} first.`);
    }
  }
  for (const roomId of ourRooms) {
    if (!(await client.crypto.isRoomEncrypted(roomId))) {
      throw new FatalMatrixError(`${roomId} is not encrypted. Agent rooms must be end-to-end encrypted.`);
    }
  }

  const backupVersion = await enableBackupIfPresent(client);

  async function start(onMessage: (ev: Inbound) => void): Promise<void> {
    // Only accept invites to our own rooms.
    client.on("room.invite", async (roomId: string) => {
      if (!ourRooms.has(roomId)) return logDebug(`Ignoring invite to ${roomId}`);
      await client.joinRoom(roomId);
      log(`Joined ${roomId} after invite`);
    });

    // Only decrypted events count (wake rule 0). Plaintext messages in our rooms are ignored.
    client.on("room.decrypted_event", (roomId: string, event: any) => {
      const ev = toInbound(roomId, event, true);
      if (ev) onMessage(ev);
    });

    // Retry failed decryptions when a room key arrives later (spike finding 5).
    const pending = new Map<string, { roomId: string; event: any; since: number }>();
    client.on("room.failed_decryption", (roomId: string, event: any, e: Error) => {
      if (!ourRooms.has(roomId)) return;
      pending.set(event.event_id, { roomId, event, since: Date.now() });
      logDebug(`Can't decrypt ${event.event_id} from ${event.sender} yet: ${e.message}`);
    });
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
          logDebug(`Late decryption worked for ${eventId}`);
          const ev = toInbound(item.roomId, clear.raw, true);
          if (ev) onMessage(ev);
        } catch {}
      }
    });

    await client.start();
    log(`Connected as ${whoami.user_id} (device ${whoami.device_id}), work room ${workRoomId}` + (backupVersion ? `, key backup v${backupVersion}` : ""));
  }

  return { client, me: whoami.user_id as string, workRoomId, statusRoomId, start, stop: () => client.stop() };
}
