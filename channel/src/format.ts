// Turns a batch of inbound messages into one `notifications/claude/channel` payload.
// meta keys must be identifiers (letters, digits, underscore); values are strings.
import type { Inbound } from "./filter.ts";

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
  if (opts.backlog) meta.backlog = "true";
  return { content: lines.join("\n\n"), meta };
}

export function formatBacklogSummary(count: number, latest: Inbound): ChannelPayload {
  return {
    content:
      `${count} messages addressed to you arrived while this agent was offline. ` +
      `The latest, from ${latest.sender}: ${latest.body}`,
    meta: { room: "work", sender: latest.sender, event_id: latest.eventId, msg_type: "backlog_summary", count: String(count), backlog: "true" },
  };
}
