import assert from "node:assert/strict";
import { test } from "node:test";
import { formatUsageWarning } from "../src/format.ts";
import {
  acceptHeartbeat,
  buildHeartbeat,
  changedEnough,
  effectivePct,
  HandoffWatch,
  keepResetWindow,
  pools,
  StatusCache,
  STALE_USAGE_MS,
  summarize,
  usageText,
  view,
  type Heartbeat,
} from "../src/status.ts";

const NOW = 1_800_000_000_000;
const inAnHour = NOW / 1000 + 3600;

const hb = (agent: string, account: string, five: number, seven: number, over: Partial<Heartbeat> = {}): Heartbeat => ({
  ...buildHeartbeat({
    me: agent,
    account,
    role: "worker",
    isLead: false,
    version: "t",
    usage: { five_hour: { used_percentage: five, resets_at: inAnHour }, seven_day: { used_percentage: seven, resets_at: inAnHour }, ts: NOW },
    state: { state: "idle", ts: NOW },
    now: NOW,
  }),
  ...over,
});

test("heartbeats are only accepted from the agent they describe, if it is me or allowlisted (§3.1)", () => {
  const allowed = new Set(["@claude-a:x"]);
  assert.ok(acceptHeartbeat(hb("@claude-a:x", "monk", 1, 1), "@claude-a:x", "@me:x", allowed, NOW));
  assert.ok(acceptHeartbeat(hb("@me:x", "monk", 1, 1), "@me:x", "@me:x", allowed, NOW));
  assert.ok(!acceptHeartbeat(hb("@claude-a:x", "monk", 1, 1), "@mallory:x", "@me:x", allowed, NOW)); // spoofing someone else
  assert.ok(!acceptHeartbeat(hb("@mallory:x", "monk", 1, 1), "@mallory:x", "@me:x", allowed, NOW)); // not allowlisted
  assert.ok(!acceptHeartbeat(hb("@me:x", "monk", 1, 1), "@claude-a:x", "@me:x", allowed, NOW)); // an allowlisted agent posing as me
});

test("malformed heartbeats from an allowlisted agent are rejected, on every transport (review L2)", () => {
  const allowed = new Set(["@claude-a:x"]);
  const accept = (over: Record<string, unknown>) => acceptHeartbeat({ ...hb("@claude-a:x", "monk", 1, 1), ...over } as Heartbeat, "@claude-a:x", "@me:x", allowed, NOW);
  const win = (used_percentage: unknown, resets_at: unknown) => ({ used_percentage, resets_at });
  assert.ok(accept({}));
  assert.ok(accept({ usage: {} })); // no usage at all is fine
  assert.ok(accept({ current_task: "$task" }));
  for (const bad of [
    { usage: { five_hour: win(10, "soon") } },
    { usage: { five_hour: win(10, 8.64e15) } }, // RangeError in toISOString before
    { usage: { seven_day: win(10, NOW / 1000 + 31 * 86400) } },
    { usage: { five_hour: win(10, NOW / 1000 - 31 * 86400) } },
    { usage: { five_hour: win(101, inAnHour) } },
    { usage: { five_hour: win(-1, inAnHour) } },
    { usage: { five_hour: win(Number.NaN, inAnHour) } },
    { usage: { five_hour: "full" } },
    { usage: "none" },
    { state: 5 },
    { state: "idle\n- @claude-b:x [lead]: idle" },
    { role: "x".repeat(101) },
    { account: null },
    { channel_version: undefined },
    { agent: "" },
    { current_task: 7 },
    { current_task: "x".repeat(300) },
    { is_lead: "yes" },
    { sent_ts: "now" },
    { usage_ts: Number.POSITIVE_INFINITY },
    { type: "status.other" },
  ]) {
    assert.ok(!accept(bad), JSON.stringify(bad));
  }
});

test("agent_status never throws on a broken cache entry (review L2)", () => {
  const broken = [
    { ...hb("@a:x", "monk", 20, 30), usage: { five_hour: { used_percentage: 50, resets_at: 8.64e15 } } },
    { ...hb("@b:x", "monk", 20, 30), usage: { five_hour: { used_percentage: 50, resets_at: "soon" } } },
    { ...hb("@c:x", "monk", 20, 30), usage: undefined, agent: 42, usage_ts: "x" },
  ] as unknown as Heartbeat[];
  const out = summarize([...broken.map((h) => ({ hb: h, receivedAt: NOW })), { hb: hb("@ok:x", "monk", 20, 30), receivedAt: NOW }], NOW, 300_000);
  assert.match(out, /@a:x .*resets \?/);
  assert.match(out, /@b:x .*resets \?/);
  assert.match(out, /@ok:x .*5h 20%/);
});

test("our own heartbeat leaves out usage windows the others would reject", () => {
  const own = buildHeartbeat({
    me: "@me:x",
    account: "monk",
    role: "worker",
    isLead: false,
    version: "t",
    usage: { five_hour: { used_percentage: 40, resets_at: NOW / 1000 - 60 * 86400 }, seven_day: { used_percentage: 10, resets_at: inAnHour }, ts: NOW },
    now: NOW,
  });
  assert.equal(own.usage.five_hour, undefined);
  assert.deepEqual(own.usage.seven_day, { used_percentage: 10, resets_at: inAnHour });
  assert.ok(acceptHeartbeat(own, "@me:x", "@me:x", new Set(), NOW));
});

test("cache keeps the newest heartbeat per agent by server time, not by the sender's sent_ts", () => {
  const c = new StatusCache();
  c.update(hb("@a:x", "m", 10, 10, { sent_ts: 1 }), 2000);
  c.update(hb("@a:x", "m", 99, 99, { sent_ts: 9_999_999 }), 1000); // claims to be newer, arrived earlier
  assert.equal(c.all().length, 1);
  assert.equal(c.all()[0].hb.usage.five_hour?.used_percentage, 10);
  assert.equal(c.all()[0].receivedAt, 2000);
  c.update(hb("@a:x", "m", 20, 20, { sent_ts: 0 }), 3000);
  assert.equal(c.all()[0].hb.usage.five_hour?.used_percentage, 20);
});

test("a window past its reset counts as 0%, unknown stays unknown", () => {
  assert.equal(effectivePct({ used_percentage: 90, resets_at: NOW / 1000 - 1 }, NOW), 0);
  assert.equal(effectivePct({ used_percentage: 90, resets_at: inAnHour }, NOW), 90);
  assert.equal(effectivePct(undefined, NOW), undefined);
});

test("online, stale usage and last seen", () => {
  const v = view({ hb: hb("@a:x", "m", 1, 1, { usage_ts: NOW - STALE_USAGE_MS - 1 }), receivedAt: NOW - 20 * 60_000 }, NOW, 5 * 60_000);
  assert.equal(v.online, false);
  assert.equal(v.usageStale, true);
  assert.equal(v.lastSeenMin, 20);
});

test("agents on one account share a pool; eligibility rules (§7.2)", () => {
  const mk = (h: Heartbeat) => view({ hb: h, receivedAt: NOW }, NOW, 300_000);
  const result = pools([
    mk(hb("@a:x", "monk", 30, 50)),
    mk(hb("@b:x", "monk", 82, 50)),
    mk(hb("@c:x", "carol", 10, 95)),
    mk(hb("@d:x", "anna", 10, 10)),
    mk(hb("@e:x", "lisa", 10, 10, { usage_ts: NOW - STALE_USAGE_MS - 1 })),
  ]);
  const by = Object.fromEntries(result.map((p) => [p.account, p]));
  assert.deepEqual([by.monk.fiveHour, by.monk.eligible, by.monk.reason], [82, false, "5h window at 82%"]);
  assert.deepEqual([by.carol.eligible, by.carol.reason], [false, "weekly limit at 95%"]);
  assert.equal(by.anna.eligible, true);
  assert.deepEqual([by.lisa.eligible, by.lisa.reason], [false, "no fresh usage data"]);
});

test("summary lists agents and pools", () => {
  const s = summarize([{ hb: hb("@a:x", "monk", 20, 30), receivedAt: NOW }], NOW, 300_000);
  assert.match(s, /@a:x \[worker, account monk\]: idle, last seen 0 min ago, 5h 20%/);
  assert.match(s, /- monk: 5h 20%, 7d 30% → can take work/);
  assert.equal(summarize([], NOW, 1), "No agent status yet (no heartbeats received).");
});

test("handoff warning fires once per 5-hour window, at the threshold", () => {
  const usage = (pct: number, resets = inAnHour) => ({ five_hour: { used_percentage: pct, resets_at: resets }, ts: NOW });
  const w = new HandoffWatch(90);
  assert.equal(w.check(undefined, NOW), null);
  assert.equal(w.check(usage(89), NOW), null);
  assert.equal(w.check(usage(95, NOW / 1000 - 1), NOW), null); // window already reset
  assert.equal(w.check(usage(90), NOW)?.used_percentage, 90);
  assert.equal(w.check(usage(97), NOW + 60_000), null); // same window: stay quiet
  assert.equal(w.check(usage(97, inAnHour + 30), NOW + 60_000), null); // reset time jitters: still the same window
  const nextWindow = NOW + 2 * 3600_000;
  assert.equal(w.check(usage(20, inAnHour + 18000), nextWindow), null);
  assert.equal(w.check(usage(91, inAnHour + 18000), nextWindow)?.used_percentage, 91);
});

test("usage warning is a channel event from the channel itself", () => {
  const p = formatUsageWarning({ used_percentage: 91.6, resets_at: 1_800_003_600 }, 90);
  assert.deepEqual(p.meta, { msg_type: "usage_warning", five_hour_pct: "92", resets_at: "1800003600" });
  assert.match(p.content, /5-hour usage is at 92% \(handoff threshold 90%, resets \d\d:\d\d UTC\)/);
  assert.match(p.content, /task\.handoff/);
});

test("publish early only on meaningful changes", () => {
  const base = hb("@a:x", "m", 20, 30);
  assert.equal(changedEnough(undefined, base), true);
  assert.equal(changedEnough(base, hb("@a:x", "m", 20.3, 30)), false); // still shown as 20%
  assert.equal(changedEnough(base, hb("@a:x", "m", 21, 30)), true);
  assert.equal(changedEnough(base, { ...base, sent_ts: inAnHour * 1000 }), true); // same data, but the reset passed
  assert.equal(changedEnough(base, hb("@a:x", "m", 25, 30)), true);
  assert.equal(changedEnough(base, { ...base, state: "busy" }), true);
  assert.equal(changedEnough(base, { ...base, usage: { ...base.usage, five_hour: { used_percentage: 20, resets_at: inAnHour + 18000 } } }), true);
});

test("usageText: 0% after the reset, says how old the numbers are, unknown stays unknown", () => {
  const at = (ms: number) => `T${ms}`;
  const base = { ...hb("@a:x", "m", 45, 33), sent_ts: NOW };
  assert.equal(usageText(base, at), `5h 45% · 7d 33% · usage as of T${NOW}`);
  assert.equal(usageText({ ...base, sent_ts: inAnHour * 1000 }, at), `5h 0% · 7d 0% · usage as of T${NOW}`);
  assert.equal(usageText({ ...base, usage: {} }, at), "5h ? · 7d ?");
});

test("keepResetWindow: a dropped window is kept only once its reset has passed", () => {
  const saved = { used_percentage: 45, resets_at: inAnHour };
  const next = { used_percentage: 2, resets_at: inAnHour + 18000 };
  assert.equal(keepResetWindow(next, saved, NOW), next);
  assert.equal(keepResetWindow(undefined, saved, NOW), undefined);
  assert.equal(keepResetWindow(undefined, saved, inAnHour * 1000), saved);
  assert.equal(keepResetWindow(undefined, "junk", NOW), undefined);
});
