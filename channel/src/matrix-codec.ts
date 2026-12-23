// Matrix rendering and parsing (discord.md §3.1): event content ↔ the transport-neutral shapes.
// Pure functions, so they can be unit-tested without Matrix. matrix.ts does the network part.
import type { AgentMeta, Inbound } from "./filter.ts";
import { historyText } from "./format.ts";
import { encodePayload, type SendRequest } from "./outgoing.ts";
import { usageText, type Heartbeat } from "./status.ts";
import { isMessageId } from "./transport.ts";

export const MATRIX_MAX_TEXT = 16_000;
// Content key for the agent metadata (§5). Namespaced after the repository, as Matrix asks for custom keys.
export const AGENT_KEY = "io.github.moonnkk.agent_mesh";

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const localpart = (userId: string) => userId.slice(1).split(":")[0];

// Element sets m.mentions when a mention is picked from autocomplete. A typed
// "@claude-backend" without the pill only shows up in the body, so check that too.
export function isAddressedTo(ev: Pick<Inbound, "mentions" | "body">, me: string): boolean {
  if (ev.mentions.includes(me)) return true;
  const pattern = new RegExp(`(^|[^\\w@-])(${escapeRegExp(me)}|@${escapeRegExp(localpart(me))})(?![\\w-]|\\.[\\w-])`, "i");
  return pattern.test(ev.body);
}

// Matrix event → Inbound. Returns null for anything that isn't a text message.
// `mentions` is complete: it includes `me` when the body addresses this bot as text (filter rule 4).
export function toInbound(roomId: string, event: any, encrypted: boolean, me: string): Inbound | null {
  const content = event?.content;
  if (event?.type !== "m.room.message" || typeof content?.body !== "string") return null;
  const relates = content["m.relates_to"];
  const mentions: string[] = Array.isArray(content["m.mentions"]?.user_ids) ? content["m.mentions"].user_ids.map(String) : [];
  if (!mentions.includes(me) && isAddressedTo({ mentions, body: content.body }, me)) mentions.push(me);
  return {
    roomId,
    eventId: String(event.event_id),
    sender: String(event.sender),
    body: content.body,
    ts: Number(event.origin_server_ts ?? 0),
    encrypted,
    mentions,
    threadRoot: relates?.rel_type === "m.thread" && isMessageId.matrix(relates.event_id) ? relates.event_id : undefined,
    agent: agentMeta(content[AGENT_KEY]),
  };
}

// The sender's metadata. A task_id that isn't an event ID is dropped: it would end up in replies and in the <channel> tag (M3, L4).
function agentMeta(agent: unknown): AgentMeta | undefined {
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return undefined;
  const meta = { ...(agent as AgentMeta) };
  if (meta.task_id !== undefined && !isMessageId.matrix(meta.task_id)) delete meta.task_id;
  return meta;
}

// m.room.message content: readable for humans (pills for mentions), structured for agents (§5).
export function buildContent(req: SendRequest): Record<string, unknown> {
  const prefix = req.to.length ? `${req.to.map(localpart).join(", ")}: ` : "";
  const pills = req.to.map((u) => `<a href="https://matrix.to/#/${encodeURIComponent(u)}">${escapeHtml(localpart(u))}</a>`).join(", ");
  const content: Record<string, unknown> = {
    msgtype: "m.text",
    body: prefix + req.text,
    format: "org.matrix.custom.html",
    formatted_body: (pills ? `${pills}: ` : "") + escapeHtml(req.text).replace(/\n/g, "<br>"),
    "m.mentions": { user_ids: req.to },
    [AGENT_KEY]: {
      v: 1,
      type: req.type,
      hops: req.hops,
      ...(req.taskId ? { task_id: req.taskId } : {}),
      ...(req.payload ? { payload: req.payload } : {}),
    },
  };
  if (req.taskId) {
    const specificReply = req.replyTo && req.replyTo !== req.taskId;
    content["m.relates_to"] = {
      rel_type: "m.thread",
      event_id: req.taskId,
      is_falling_back: !specificReply,
      "m.in_reply_to": { event_id: specificReply ? req.replyTo : req.taskId },
    };
  } else if (req.replyTo) {
    content["m.relates_to"] = { "m.in_reply_to": { event_id: req.replyTo } };
  }
  return content;
}

// A time out of range (a broken usage file) must not stop the heartbeat: toISOString would throw.
const utcTime = (ms: number) => (Math.abs(ms) <= 8.64e15 ? `${new Date(ms).toISOString().slice(11, 16)} UTC` : "?");

// m.notice so it reads as a status line in Element; agents use io.github.moonnkk.agent_mesh.
export function heartbeatContent(hb: Heartbeat): Record<string, unknown> {
  return {
    msgtype: "m.notice",
    body: `${localpart(hb.agent)} (${hb.role}${hb.is_lead ? ", lead" : ""}, account ${hb.account || "?"}): ${hb.state} · ${usageText(hb, utcTime)}`,
    "m.mentions": {},
    [AGENT_KEY]: hb,
  };
}

// Shape only. Whether the sender may report this heartbeat is decided in index.ts (status.ts acceptHeartbeat).
export function parseHeartbeat(event: any): Heartbeat | null {
  const meta = event?.type === "m.room.message" ? event.content?.[AGENT_KEY] : undefined;
  if (meta?.type !== "status.heartbeat" || typeof meta.agent !== "string" || typeof meta.usage !== "object" || !meta.usage) return null;
  return meta as Heartbeat;
}

export type HistoryContext = { me: string; allowedAgents: ReadonlySet<string>; allowedHumans: ReadonlySet<string> };

// One line of mesh_history (discord.md §3.4): senders off the allowlists are labelled, and agent metadata
// (type, hops, payload) is only shown for allowlisted agents and this bot. `ev` is the decrypted event, or null.
export function historyLine(raw: any, ev: any, ctx: HistoryContext): string | null {
  const time = new Date(raw.origin_server_ts ?? 0).toISOString().replace("T", " ").slice(0, 16);
  const sender = String(raw.sender);
  const isAgent = sender === ctx.me || ctx.allowedAgents.has(sender);
  // The label leads the line, so text can't push it out of sight (review M1).
  const label = isAgent || ctx.allowedHumans.has(sender) ? "" : "[not allowlisted] ";
  if (!ev) return historyText(`${label}${time} ${sender}: (can't decrypt: sent before this bot joined, or key missing) [${raw.event_id}]`);
  if (ev.type !== "m.room.message" || typeof ev.content?.body !== "string") return null;
  const agent = ev.content[AGENT_KEY];
  let tag = "";
  if (isAgent && agent && typeof agent === "object") {
    const payload = encodePayload(agent.payload);
    tag = ` [${agent.type ?? "chat"}, hops ${agent.hops ?? "?"}${payload ? `, payload ${payload}` : ""}]`;
  }
  return historyText(`${label}${time} ${sender}${tag}: ${ev.content.body} [${raw.event_id}]`);
}
