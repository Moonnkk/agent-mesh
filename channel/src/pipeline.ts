// Inbound message → filter → debounce → channel payload.
// Messages older than the process start count as backlog (arrived while offline):
// up to `maxBacklog` are delivered as one batch, more become a single summary (§6).
import { Debouncer } from "./debounce.ts";
import { decide, type FilterContext, type Inbound } from "./filter.ts";
import { formatBacklogSummary, formatBatch, type ChannelPayload } from "./format.ts";
import { log, logDebug } from "./log.ts";

export type PipelineOptions = {
  debounceMs: number;
  maxBacklog: number;
  startedAt: number;
  backlogQuietMs?: number;
  // Called for every message that will reach Claude (used to answer it later).
  onWake?: (ev: Inbound, human: boolean) => void;
};

const SEEN_LIMIT = 2000;

export function createPipeline(ctx: FilterContext, opts: PipelineOptions, send: (payload: ChannelPayload) => Promise<void>) {
  const live = new Debouncer<Inbound>(opts.debounceMs, (batch) => send(formatBatch(batch)));
  const backlog = new Debouncer<Inbound>(
    opts.backlogQuietMs ?? 3000,
    (batch) =>
      send(batch.length > opts.maxBacklog ? formatBacklogSummary(batch.length, batch[batch.length - 1]) : formatBatch(batch, { backlog: true })),
    (opts.backlogQuietMs ?? 3000) * 5,
  );
  // The same event can show up twice (sync, then a late decryption); deliver it once.
  const seen = new Set<string>();

  return {
    handle(ev: Inbound): void {
      if (seen.has(ev.eventId)) return;
      seen.add(ev.eventId);
      if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value!);

      const decision = decide(ev, ctx);
      (decision.notable ? log : logDebug)(`${ev.eventId} from ${ev.sender}: ${decision.wake ? "wake" : "drop"} (${decision.reason})`);
      if (!decision.wake) return;
      opts.onWake?.(ev, ctx.allowedHumans.has(ev.sender));
      (ev.ts < opts.startedAt ? backlog : live).push(ev);
    },
    async flushAll(): Promise<void> {
      await backlog.flush();
      await live.flush();
    },
  };
}
