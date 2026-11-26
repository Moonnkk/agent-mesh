// Messages that stay undecryptable (architecture §4.8): if the room key hasn't arrived after
// a minute, report it once in the status room so a human notices. Ciphertext never reaches Claude.
// Pure logic, so it can be unit-tested without Matrix.
import { AGENT_KEY } from "./matrix-codec.ts";

export type Undecryptable = { eventId: string; sender: string; room: "work" | "status"; since: number };

export class DecryptionWatch {
  private readonly waiting = new Map<string, Undecryptable & { reported: boolean }>();
  private readonly afterMs: number;
  private readonly forgetMs: number;

  constructor(afterMs = 60_000, forgetMs = 60 * 60_000) {
    this.afterMs = afterMs;
    this.forgetMs = forgetMs;
  }

  track(item: Undecryptable): void {
    if (!this.waiting.has(item.eventId)) this.waiting.set(item.eventId, { ...item, reported: false });
  }

  // The key arrived after all.
  resolved(eventId: string): void {
    this.waiting.delete(eventId);
  }

  // Events that have waited long enough, each returned only once.
  due(nowMs: number): Undecryptable[] {
    const out: Undecryptable[] = [];
    for (const [eventId, item] of this.waiting) {
      if (nowMs - item.since > this.forgetMs) this.waiting.delete(eventId);
      else if (!item.reported && nowMs - item.since >= this.afterMs) {
        item.reported = true;
        out.push({ eventId: item.eventId, sender: item.sender, room: item.room, since: item.since });
      }
    }
    return out;
  }
}

const MAX_LISTED = 5;

// m.notice for humans in Element; the structured part is for tooling. Not a heartbeat, so status caches ignore it.
export function undecryptableContent(me: string, items: Undecryptable[]): Record<string, unknown> {
  const name = me.slice(1).split(":")[0];
  const listed = items.slice(0, MAX_LISTED).map((i) => `${i.eventId} from ${i.sender} (${i.room} room)`);
  const more = items.length > MAX_LISTED ? `, and ${items.length - MAX_LISTED} more` : "";
  return {
    msgtype: "m.notice",
    body: `${name} can't decrypt ${items.length === 1 ? "a message" : `${items.length} messages`} (no room key after a minute): ${listed.join(", ")}${more}`,
    "m.mentions": {},
    [AGENT_KEY]: {
      v: 1,
      type: "status.undecryptable",
      agent: me,
      events: items.slice(0, 50).map((i) => ({ event_id: i.eventId, sender: i.sender, room: i.room })),
    },
  };
}
