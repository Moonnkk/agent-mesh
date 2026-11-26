// Outgoing messages (architecture §5, discord.md §3.4): threads, mentions, hop counter, rate limit,
// input checks. Transport-neutral: each transport renders a SendRequest itself.
// Pure logic, so it can be unit-tested without a chat server.
import type { Inbound } from "./filter.ts";
import { isMessageId, isUserId, MESSAGE_ID_SHAPE, USER_ID_SHAPE, type TransportKind } from "./transport.ts";

export const MESSAGE_TYPES = ["chat", "task.create", "task.assign", "task.claim", "task.question", "task.result", "task.handoff", "task.cancel"] as const;
export const MAX_PAYLOAD = 1000; // characters of JSON, on every transport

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

  // The last token taken goes back: the message it was for was never posted (review L4).
  giveBack(): void {
    this.stamps.pop();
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

// The payload as JSON, if it is a plain object of at most MAX_PAYLOAD characters; otherwise undefined.
// Used for sending (validate) and for showing a received payload to Claude.
export function encodePayload(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  let json: string;
  try {
    json = JSON.stringify(payload);
  } catch {
    return undefined;
  }
  return json.length <= MAX_PAYLOAD ? json : undefined;
}

export type SendRules = { kind: TransportKind; maxText: number };

export function validate(
  args: { text?: unknown; to?: unknown; type?: unknown; payload?: unknown; reply_to?: unknown; task_id?: unknown },
  rules: SendRules,
): string | null {
  if (typeof args.text !== "string" || !args.text.trim()) return "text is required";
  if (args.text.length > rules.maxText) {
    return `text is longer than ${rules.maxText} characters. Shorten it, or put the details on the task branch and send a summary.`;
  }
  // Both end up in the transport's request (on Matrix in m.relates_to as they are), so only real IDs (review L4).
  for (const key of ["reply_to", "task_id"] as const) {
    if (args[key] !== undefined && !isMessageId[rules.kind](args[key])) return `${key} must be ${MESSAGE_ID_SHAPE[rules.kind]}`;
  }
  const valid = isUserId[rules.kind];
  if (args.to !== undefined && (!Array.isArray(args.to) || args.to.some((u) => typeof u !== "string" || !valid(u)))) {
    return `to must be a list of ${USER_ID_SHAPE[rules.kind]}`;
  }
  if (args.type !== undefined && !MESSAGE_TYPES.includes(args.type as (typeof MESSAGE_TYPES)[number])) {
    return `type must be one of: ${MESSAGE_TYPES.join(", ")}`;
  }
  if (args.payload !== undefined) {
    if (!args.payload || typeof args.payload !== "object" || Array.isArray(args.payload)) return "payload must be a JSON object";
    if (encodePayload(args.payload) === undefined) {
      return `payload is longer than ${MAX_PAYLOAD} characters of JSON. Put the details on the task branch instead.`;
    }
  }
  return null;
}

// An agent may only address team members: `to` must be on the allowlists (both transports).
export function checkRecipients(to: string[], allowed: ReadonlySet<string>): string | null {
  const strangers = to.filter((u) => !allowed.has(u));
  return strangers.length ? `to may only name allowlisted humans and agents; not allowlisted: ${strangers.join(", ")}` : null;
}
