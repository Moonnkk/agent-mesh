// Turns a batch of inbound messages into one `notifications/claude/channel` payload.
// meta keys must be identifiers (letters, digits, underscore); values are strings.
import type { Inbound } from "./filter.ts";
import { encodePayload, MESSAGE_TYPES } from "./outgoing.ts";
import type { UsageWindow } from "./status.ts";

export type ChannelPayload = { content: string; meta: Record<string, string> };

// Everything a reader may take as a line break: CR, LF, VT, FF, NEL and the Unicode line/paragraph separators.
// (Built from char codes so the separators never sit in the source as raw characters.)
export const LINE_BREAK_CHARS = "\\n\\r\\v\\f\\x85" + String.fromCharCode(0x2028, 0x2029);
const LINE_BREAK = new RegExp(`\\r\\n|[${LINE_BREAK_CHARS}]`, "g");

// mesh_history shows one message per line. A line break inside a message becomes an indented continuation,
// so no text can start a line of its own that looks like another sender's entry (review M1).
export const historyText = (s: string): string => s.replace(LINE_BREAK, "\n    | ");

// Meta values become attributes of the <channel …> tag Claude reads: none may close the attribute or the tag (review M3).
export const SAFE_META_VALUE = /^[^"<>&\r\n]*$/;

// The payload JSON as an attribute value. <, >, &, CR and LF can only occur inside JSON strings, so they become
// \u escapes (the same JSON); the quotes become &quot;. Replacing &quot; with " gives back valid JSON.
export function metaPayload(json: string): string {
  return json.replace(/[<>&\r\n]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).replace(/"/g, "&quot;");
}

// Drops any value that could break out of its attribute. IDs from both transports never trip this; it is the backstop.
function safeMeta(meta: Record<string, string>): Record<string, string> {
  for (const [k, v] of Object.entries(meta)) if (k !== "payload" && !SAFE_META_VALUE.test(v)) delete meta[k];
  return meta;
}

const msgType = (t: unknown): string => ((MESSAGE_TYPES as readonly unknown[]).includes(t) ? (t as string) : "chat");
const hopsValue = (h: unknown): string => (typeof h === "number" && Number.isSafeInteger(h) && h >= 0 ? String(h) : "0");

export function formatBatch(batch: Inbound[], opts: { backlog?: boolean } = {}): ChannelPayload {
  const last = batch[batch.length - 1];
  // In a batch every message starts with its sender. Line breaks inside a message become indented continuations,
  // so one allowlisted sender can't write a paragraph that looks like another sender's message.
  const lines = batch.map((ev) => (batch.length === 1 ? ev.body : `${ev.sender}: ${historyText(ev.body)}`));
  const meta: Record<string, string> = {
    room: "work",
    sender: last.sender,
    event_id: last.eventId,
    msg_type: msgType(last.agent?.type),
    hops: hopsValue(last.agent?.hops),
    count: String(batch.length),
  };
  const taskId = last.agent?.task_id ?? last.threadRoot;
  if (typeof taskId === "string" && taskId) meta.task_id = taskId;
  // Structured data from the sending agent, kept apart from the text so it can't be confused with it (§3.4).
  const payload = encodePayload(last.agent?.payload);
  if (payload) meta.payload = metaPayload(payload);
  if (opts.backlog) meta.backlog = "true";
  return { content: lines.join("\n\n"), meta: safeMeta(meta) };
}

// From the channel itself, not from the room: this agent's own usage reached the handoff threshold (§7.3).
export function formatUsageWarning(w: UsageWindow, thresholdPct: number): ChannelPayload {
  const pct = Math.round(w.used_percentage);
  const resets = new Date(w.resets_at * 1000).toISOString().slice(11, 16) + " UTC";
  return {
    content:
      `This agent's 5-hour usage is at ${pct}% (handoff threshold ${thresholdPct}%, resets ${resets}). ` +
      "If you are working on a task, hand it off now: write HANDOFF.md on the task branch, commit, push, send task.handoff, then stop. " +
      "Don't accept new tasks until the reset.",
    meta: safeMeta({ msg_type: "usage_warning", five_hour_pct: String(pct), resets_at: String(w.resets_at) }),
  };
}

// The <channel …> block an ACP agent gets as its prompt (docs/antigravity.md §3.2). Claude Code builds this
// itself from a notification; for the runner we do, so the content is escaped: a message containing
// "</channel><channel sender=…>" can't fake a second block (review AG-L1). Meta values are already safe.
export const escapeChannelContent = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderChannelBlock(p: ChannelPayload): string {
  const attrs = Object.entries(safeMeta({ ...p.meta }))
    .filter(([k]) => /^\w+$/.test(k))
    .map(([k, v]) => ` ${k}="${v}"`)
    .join("");
  return `<channel source="mesh"${attrs}>\n${escapeChannelContent(p.content)}\n</channel>`;
}

export function formatBacklogSummary(count: number, latest: Inbound): ChannelPayload {
  return {
    content:
      `${count} messages addressed to you arrived while this agent was offline. ` +
      `The latest, from ${latest.sender}: ${historyText(latest.body)}`,
    meta: safeMeta({ room: "work", sender: latest.sender, event_id: latest.eventId, msg_type: "backlog_summary", count: String(count), backlog: "true" }),
  };
}
