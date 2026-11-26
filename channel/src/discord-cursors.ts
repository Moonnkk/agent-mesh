// Catch-up cursors for the Discord transport (docs/discord.md §5.6): a global high-water mark (the newest
// message seen in the work channel or any of its threads) plus the newest seen message per thread.
// Discord message IDs are snowflakes, ordered by time, so "newer" is a numeric comparison.
import fs from "node:fs";
import { readJsonOrUndefined, writeJsonAtomic } from "./state.ts";

const DISCORD_EPOCH = 1420070400000n;
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export const snowflakeTime = (id: string): number => Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
export const snowflakeAt = (ms: number, seq = 0): string => (((BigInt(ms) - DISCORD_EPOCH) << 22n) + BigInt(seq)).toString();
export const isNewer = (a: string, b: string): boolean => BigInt(a) > BigInt(b);
export const newestId = (a: string | undefined, b: string | undefined): string | undefined => (!a ? b : !b ? a : isNewer(b, a) ? b : a);
export const byIdAscending = (a: { id: string }, b: { id: string }): number => (isNewer(a.id, b.id) ? 1 : isNewer(b.id, a.id) ? -1 : 0);

export type Cursors = { high?: string; threads: Record<string, string> };

const isId = (v: unknown): v is string => typeof v === "string" && /^\d{1,20}$/.test(v);

// null: no usable file. A missing file and an unreadable one are treated the same (start fresh, deliver nothing).
export function parseCursors(raw: unknown): Cursors | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.high !== undefined && r.high !== null && !isId(r.high)) return null;
  if (!r.threads || typeof r.threads !== "object" || Array.isArray(r.threads)) return null;
  const threads: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.threads as Record<string, unknown>)) if (isId(k) && isId(v)) threads[k] = v;
  return { high: isId(r.high) ? r.high : undefined, threads };
}

export class CursorStore {
  private readonly file: string;
  private readonly now: () => number;
  private data: Cursors | null = null;
  private readonly holds = new Set<string>();
  private waiting: { threadId?: string; messageId: string }[] = [];

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
  }

  // Reads the file; null means there is none (or it can't be used).
  load(): Cursors | null {
    if (!fs.existsSync(this.file)) return (this.data = null);
    this.data = parseCursors(readJsonOrUndefined<unknown>(this.file));
    return this.data ? { high: this.data.high, threads: { ...this.data.threads } } : null;
  }

  // First start, or the file was deleted: everything up to `high` counts as already seen.
  reset(high: string | undefined): void {
    this.data = { high, threads: {} };
    this.save();
  }

  // A message on its way to Claude: no cursor moves to it or past it until release(), so a message still in
  // the debouncer when the process ends is read again by the next catch-up (review L3).
  hold(messageId: string): void {
    this.holds.add(messageId);
  }

  // The held message was delivered: its own advance, and those that waited for it, go through.
  release(threadId: string | undefined, messageId: string): void {
    this.holds.delete(messageId);
    this.advance(threadId, messageId);
  }

  // After a message was handled. `threadId` is undefined for the work channel itself.
  // Waits while a message as old or older is held: the high-water mark covers every channel.
  advance(threadId: string | undefined, messageId: string): void {
    this.waiting.push({ threadId, messageId });
    let oldestHeld: string | undefined;
    for (const id of this.holds) if (!oldestHeld || isNewer(oldestHeld, id)) oldestHeld = id;
    const due = oldestHeld ? this.waiting.filter((w) => isNewer(oldestHeld, w.messageId)) : this.waiting;
    this.waiting = oldestHeld ? this.waiting.filter((w) => !isNewer(oldestHeld, w.messageId)) : [];
    const d = (this.data ??= { threads: {} });
    let changed = false;
    for (const { threadId, messageId } of due) {
      if (newestId(d.high, messageId) !== d.high) {
        d.high = messageId;
        changed = true;
      }
      if (threadId && newestId(d.threads[threadId], messageId) !== d.threads[threadId]) {
        d.threads[threadId] = messageId;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private save(): void {
    const d = this.data!;
    const cutoff = this.now() - PRUNE_AFTER_MS;
    for (const [id, cursor] of Object.entries(d.threads)) if (snowflakeTime(cursor) < cutoff) delete d.threads[id];
    writeJsonAtomic(this.file, { v: 1, high: d.high ?? null, threads: d.threads });
  }
}
