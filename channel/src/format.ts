// Turns a batch of inbound messages into one `notifications/claude/channel` payload.
// meta keys must be identifiers (letters, digits, underscore); values are strings.
import type { Inbound } from "./filter.ts";
import { encodePayload } from "./outgoing.ts";
import type { UsageWindow } from "./status.ts";

export type ChannelPayload = { content: string; meta: Record<string, string> };

export function formatBatch(batch: Inbound[], opts: { backlog?: boolean } = {}): ChannelPayload {
  const last = batch[batch.length - 1];
  const lines = batch.map((ev) => (batch.length === 1 ? ev.body : `${ev.sender}: ${ev.body}`));
  const meta: Record<string, string> = {
    room: "work",
    sender: last.sender,
    event_id: last.eventId,
    msg_type: last.agent?.type ?? "chat",
    hops: String(last.agent?.hops ?? 0),
    count: String(batch.length),
  };
  const taskId = last.agent?.task_id ?? last.threadRoot;
  if (taskId) meta.task_id = taskId;
  // Structured data from the sending agent, kept apart from the text so it can't be confused with it (§3.4).
  const payload = encodePayload(last.agent?.payload);
  if (payload) meta.payload = payload;
  if (opts.backlog) meta.backlog = "true";
  return { content: lines.join("\n\n"), meta };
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
    meta: { msg_type: "usage_warning", five_hour_pct: String(pct), resets_at: String(w.resets_at) },
  };
}

export function formatBacklogSummary(count: number, latest: Inbound): ChannelPayload {
  return {
    content:
      `${count} messages addressed to you arrived while this agent was offline. ` +
      `The latest, from ${latest.sender}: ${latest.body}`,
    meta: { room: "work", sender: latest.sender, event_id: latest.eventId, msg_type: "backlog_summary", count: String(count), backlog: "true" },
  };
}
