import assert from "node:assert/strict";
import { test } from "node:test";
import { startPublisher } from "../src/publisher.ts";
import { buildHeartbeat, type Heartbeat } from "../src/status.ts";

test("publisher: early posts keep the gap, the latest change still goes out, offline goes out at once", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_800_000_000_000 });
  let state = "idle";
  const build = () => buildHeartbeat({ me: "@a:x", account: "m", role: "w", isLead: false, version: "1", state: { state: state as "busy" | "idle", ts: 0 } });
  const sent: string[] = [];
  const p = startPublisher({ build, publish: async (hb: Heartbeat) => void sent.push(hb.state), intervalMs: 300_000 });
  const pass = async (s: number) => {
    for (let i = 0; i < s; i += 15) {
      t.mock.timers.tick(15_000);
      await new Promise((r) => setImmediate(r));
    }
  };
  await pass(0);
  assert.deepEqual(sent, ["idle"], "at start");
  state = "busy";
  await pass(105);
  assert.deepEqual(sent, ["idle"], "a change inside the gap waits");
  await pass(15);
  assert.deepEqual(sent, ["idle", "busy"], "and goes out after it");
  for (let i = 0; i < 40; i++) {
    state = i % 2 ? "busy" : "idle";
    await pass(15);
  }
  assert.ok(sent.length <= 7, `at most one every 2 minutes in 10 minutes, got ${sent.length - 2}`);
  const before = sent.length;
  await p.publishNow({ ...build(), state: "offline" });
  assert.deepEqual(sent.slice(before), ["offline"]);
  p.stop();
});

test("publisher: without a change only the interval counts", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_800_000_000_000 });
  let n = 0;
  const p = startPublisher({ build: () => buildHeartbeat({ me: "@a:x", account: "m", role: "w", isLead: false, version: "1" }), publish: async () => void n++, intervalMs: 300_000 });
  await new Promise((r) => setImmediate(r)); // the post at start is done
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(15_000);
    await new Promise((r) => setImmediate(r));
  }
  p.stop();
  assert.equal(n, 3); // start, 5 min, 10 min
});

test("publisher: a clock set back doesn't silence it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  let n = 0;
  const p = startPublisher({ build: () => buildHeartbeat({ me: "@a:x", account: "m", role: "w", isLead: false, version: "1" }), publish: async () => void n++, intervalMs: 300_000 });
  await new Promise((r) => setImmediate(r));
  now -= 3600_000;
  t.mock.timers.tick(15_000);
  await new Promise((r) => setImmediate(r));
  p.stop();
  assert.equal(n, 2);
});
