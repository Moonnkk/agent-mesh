import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Debouncer } from "../src/debounce.ts";
import type { FilterContext, Inbound } from "../src/filter.ts";
import type { ChannelPayload } from "../src/format.ts";
import { createPipeline } from "../src/pipeline.ts";

const ctx: FilterContext = {
  me: "@agent:x",
  workRoomId: "!work",
  isLead: false,
  allowedAgents: new Set(),
  allowedHumans: new Set(["@human:x"]),
  maxHops: 6,
};

let n = 0;
const msg = (over: Partial<Inbound> = {}): Inbound => ({
  roomId: "!work",
  eventId: `$${++n}`,
  sender: "@human:x",
  body: `@agent message ${n}`,
  ts: Date.now(),
  encrypted: true,
  mentions: [],
  ...over,
});

test("debouncer batches bursts and respects the max wait", async () => {
  const batches: number[][] = [];
  const d = new Debouncer<number>(30, (b) => void batches.push(b), 80);
  d.push(1);
  d.push(2);
  await sleep(60);
  assert.deepEqual(batches, [[1, 2]]);
  for (let i = 0; i < 6; i++) {
    d.push(i);
    await sleep(20);
  }
  assert.ok(batches.length >= 2, "flushed before the burst ended");
});

test("live messages are delivered once, as one batch", async () => {
  const sent: ChannelPayload[] = [];
  const p = createPipeline(ctx, { debounceMs: 20, maxBacklog: 10, startedAt: 0 }, async (x) => void sent.push(x));
  const a = msg();
  p.handle(a);
  p.handle(a); // duplicate (e.g. late decryption)
  p.handle(msg());
  p.handle(msg({ body: "not addressed" }));
  await sleep(50);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].meta.count, "2");
  for (const key of Object.keys(sent[0].meta)) assert.match(key, /^[A-Za-z0-9_]+$/);
});

test("backlog: few messages as a batch, many as one summary", async () => {
  const sent: ChannelPayload[] = [];
  const startedAt = Date.now();
  const p = createPipeline(ctx, { debounceMs: 20, maxBacklog: 2, startedAt, backlogQuietMs: 20 }, async (x) => void sent.push(x));
  p.handle(msg({ ts: startedAt - 1000 }));
  p.handle(msg({ ts: startedAt - 900 }));
  await sleep(50);
  assert.equal(sent.at(-1)!.meta.backlog, "true");
  assert.equal(sent.at(-1)!.meta.count, "2");

  for (let i = 0; i < 3; i++) p.handle(msg({ ts: startedAt - 500 }));
  await sleep(50);
  assert.equal(sent.at(-1)!.meta.msg_type, "backlog_summary");
  assert.equal(sent.at(-1)!.meta.count, "3");
});
