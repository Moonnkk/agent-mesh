// Collects items and flushes them as one batch after `quietMs` without new items,
// or at the latest `maxWaitMs` after the first item, so a busy room can't starve it.
export class Debouncer<T> {
  private items: T[] = [];
  private waiters: ((delivered: boolean) => void)[] = [];
  private quietTimer: NodeJS.Timeout | undefined;
  private maxTimer: NodeJS.Timeout | undefined;
  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly onFlush: (batch: T[]) => Promise<void> | void;

  constructor(quietMs: number, onFlush: (batch: T[]) => Promise<void> | void, maxWaitMs = quietMs * 5) {
    this.quietMs = quietMs;
    this.maxWaitMs = maxWaitMs;
    this.onFlush = onFlush;
  }

  // Resolves once the item's batch was flushed: true if onFlush succeeded, false if it threw. Never rejects.
  push(item: T): Promise<boolean> {
    this.items.push(item);
    const flushed = new Promise<boolean>((resolve) => this.waiters.push(resolve));
    clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => void this.flush(), this.quietMs);
    this.maxTimer ??= setTimeout(() => void this.flush(), this.maxWaitMs);
    return flushed;
  }

  get pending(): number {
    return this.items.length;
  }

  async flush(): Promise<void> {
    clearTimeout(this.quietTimer);
    clearTimeout(this.maxTimer);
    this.quietTimer = this.maxTimer = undefined;
    if (!this.items.length) return;
    const batch = this.items;
    const waiters = this.waiters;
    this.items = [];
    this.waiters = [];
    try {
      await this.onFlush(batch);
    } catch (e) {
      for (const w of waiters) w(false);
      throw e;
    }
    for (const w of waiters) w(true);
  }
}
