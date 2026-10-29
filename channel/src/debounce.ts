// Collects items and flushes them as one batch after `quietMs` without new items,
// or at the latest `maxWaitMs` after the first item, so a busy room can't starve it.
export class Debouncer<T> {
  private items: T[] = [];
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

  push(item: T): void {
    this.items.push(item);
    clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => void this.flush(), this.quietMs);
    this.maxTimer ??= setTimeout(() => void this.flush(), this.maxWaitMs);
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
    this.items = [];
    await this.onFlush(batch);
  }
}
