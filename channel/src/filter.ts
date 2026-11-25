// Wake rules (architecture §6, discord.md §3.3): decide whether an inbound message reaches Claude.
// Pure functions, so they can be unit-tested without a chat server. Transport-neutral: each
// transport turns its events into an Inbound and fills `mentions` completely.
import { requireEncrypted, type TransportKind } from "./transport.ts";

export type AgentMeta = {
  v?: number;
  type?: string;
  task_id?: string;
  hops?: number;
  payload?: unknown;
};

export type Inbound = {
  roomId: string;
  eventId: string;
  sender: string;
  body: string;
  ts: number;
  encrypted: boolean;
  mentions: string[];
  threadRoot?: string;
  agent?: AgentMeta;
};

export type FilterContext = {
  kind: TransportKind; // rule 0 is derived from it via requireEncrypted(), never configured
  me: string;
  workRoomId: string;
  isLead: boolean;
  allowedAgents: ReadonlySet<string>;
  allowedHumans: ReadonlySet<string>;
  maxHops: number;
};

// `notable`: a drop that hints at a broken or tampered sender, logged even without AGENT_MESH_DEBUG.
export type Decision = { wake: boolean; reason: string; notable?: boolean };

const validHops = (h: unknown): h is number => typeof h === "number" && Number.isInteger(h) && h >= 0;

export function decide(ev: Inbound, ctx: FilterContext): Decision {
  if (requireEncrypted(ctx.kind) && !ev.encrypted) return { wake: false, reason: "not end-to-end encrypted" };
  if (ev.roomId !== ctx.workRoomId) return { wake: false, reason: "not the work room" };
  if (ev.sender === ctx.me) return { wake: false, reason: "own message" };

  const isHuman = ctx.allowedHumans.has(ev.sender);
  if (!isHuman && !ctx.allowedAgents.has(ev.sender)) return { wake: false, reason: "sender not on allowlist" };

  // The lead owns new tasks and reassigns handoffs, so it gets both even without a mention.
  const forLead = ctx.isLead && (ev.agent?.type === "task.create" || ev.agent?.type === "task.handoff");
  const addressed = ev.mentions.includes(ctx.me) || forLead;
  if (!addressed) return { wake: false, reason: "not addressed to this agent" };

  // Fails closed (review F1): an agent message without a hop counter must not reset it to 0.
  if (!isHuman) {
    const hops = ev.agent?.hops;
    if (!validHops(hops)) return { wake: false, reason: "agent message without agent metadata (no valid hops)", notable: true };
    if (hops >= ctx.maxHops) return { wake: false, reason: "hop limit reached" };
  }

  return { wake: true, reason: isHuman ? "human mention" : "agent mention" };
}
