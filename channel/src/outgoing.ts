// Outgoing messages (architecture §5): threads, mentions, hop counter, rate limit.
// Pure logic, so it can be unit-tested without Matrix.
import type { Inbound } from "./filter.ts";

export const MESSAGE_TYPES = ["chat", "task.create", "task.assign", "task.claim", "task.question", "task.result", "task.handoff", "task.cancel"] as const;
export const MAX_TEXT = 16_000;
const USER_ID = /^@[^:\s]+:\S+$/;

// What we remember about messages delivered to Claude, so a reply can find its thread, sender and hops.
export type Remembered = {
  eventId: string;
  sender: string;
  human: boolean;
  hops: number;
  taskId?: string;
};

export class Conversation {
  private readonly events = new Map<string, Remembered>();
  last: Remembered | undefined;

  add(ev: Inbound, human: boolean): void {
    const r: Remembered = { eventId: ev.eventId, sender: ev.sender, human, hops: ev.agent?.hops ?? 0, taskId: ev.agent?.task_id ?? ev.threadRoot };
    this.events.set(r.eventId, r);
    if (this.events.size > 500) this.events.delete(this.events.keys().next().value!);
    this.last = r;
  }

  get(eventId: string | undefined): Remembered | undefined {
    return eventId ? this.events.get(eventId) : undefined;
  }
}

// One agent hop per message: replying to a human starts at 1, replying to an agent adds 1.
export function nextHops(replyTo: Remembered | undefined): number {
  if (!replyTo || replyTo.human) return 1;
  return replyTo.hops + 1;
}

export class RateLimiter {
  private stamps: number[] = [];
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(max: number, windowMs = 60_000, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  tryTake(): boolean {
    const t = this.now();
    this.stamps = this.stamps.filter((s) => t - s < this.windowMs);
    if (this.stamps.length >= this.max) return false;
    this.stamps.push(t);
    return true;
  }
}

export type SendRequest = {
  text: string;
  to: string[];
  type: string;
  hops: number;
  taskId?: string;
  replyTo?: string;
  payload?: Record<string, unknown>;
};

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const localpart = (userId: string) => userId.slice(1).split(":")[0];

export function validate(args: { text?: unknown; to?: unknown; type?: unknown }): string | null {
  if (typeof args.text !== "string" || !args.text.trim()) return "text is required";
  if (args.text.length > MAX_TEXT) return `text is longer than ${MAX_TEXT} characters`;
  if (args.to !== undefined && (!Array.isArray(args.to) || args.to.some((u) => typeof u !== "string" || !USER_ID.test(u)))) {
    return "to must be a list of Matrix user IDs like @name:server";
  }
  if (args.type !== undefined && !MESSAGE_TYPES.includes(args.type as (typeof MESSAGE_TYPES)[number])) {
    return `type must be one of: ${MESSAGE_TYPES.join(", ")}`;
  }
  return null;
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
    "io.github.moonnkk.agent_mesh": {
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
