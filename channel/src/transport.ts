// The chat underneath the mesh (docs/discord.md §3.1). index.ts only talks to a Transport;
// matrix.ts is one implementation, discord.ts (D3) the second. Everything above it is shared.
import type { Inbound } from "./filter.ts";
import type { SendRequest } from "./outgoing.ts";
import type { Config, Creds, DiscordCreds, MatrixCreds } from "./state.ts";
import type { Heartbeat } from "./status.ts";
import type { Undecryptable } from "./undecryptable.ts";

export const TRANSPORT_KINDS = ["matrix", "discord"] as const;
export type TransportKind = (typeof TRANSPORT_KINDS)[number];

export type TransportHandlers = {
  onMessage(ev: Inbound): void; // normalized; `mentions` is complete (the transport did any text-based matching)
  onHeartbeat(hb: Heartbeat, sender: string, receivedAt: number): void; // receivedAt = server timestamp, ms
  onUndecryptable?(items: Undecryptable[]): void; // Matrix only
};

export type Transport = {
  kind: TransportKind;
  me: string; // own user ID in this transport's format
  workRoomId: string; // Inbound.roomId of messages in the work room (threads included)
  maxText: number; // longest text mesh_send accepts; one send is always one message
  start(handlers: TransportHandlers): Promise<void>;
  send(req: SendRequest): Promise<string>; // returns the message ID
  sendHeartbeat(hb: Heartbeat): Promise<void>;
  history(opts: { taskId?: string; limit: number }): Promise<string>;
  stop(): void;
};

// One place, derived from the kind only, never from config (review F10).
export const requireEncrypted = (kind: TransportKind): boolean => kind === "matrix";

export const isUserId: Record<TransportKind, (s: string) => boolean> = {
  matrix: (s) => /^@[^:\s]+:\S+$/.test(s),
  discord: (s) => /^\d{17,20}$/.test(s),
};

// For error messages: what a user ID looks like.
export const USER_ID_SHAPE: Record<TransportKind, string> = {
  matrix: "Matrix user IDs like @name:server",
  discord: "Discord user IDs (17-20 digits)",
};

export const isTransportKind = (v: unknown): v is TransportKind => TRANSPORT_KINDS.includes(v as TransportKind);

// config.json picks the transport (X1); checkCreds already made sure creds.json is for the same one.
// The factories are passed in, so this module stays light (the statusline imports it via state.ts).
export type TransportFactories = {
  matrix(creds: MatrixCreds, config: Config, onFatal: (err: Error) => void): Promise<Transport>;
  discord(creds: DiscordCreds, config: Config, onFatal: (err: Error) => void): Promise<Transport>;
};

export function openTransport(config: Config, creds: Creds, onFatal: (err: Error) => void, factories: TransportFactories): Promise<Transport> {
  if (config.transport === "discord") return factories.discord(creds as DiscordCreds, config, onFatal);
  return factories.matrix(creds as MatrixCreds, config, onFatal);
}
