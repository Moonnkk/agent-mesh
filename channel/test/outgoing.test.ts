import assert from "node:assert/strict";
import { test } from "node:test";
import type { Inbound } from "../src/filter.ts";
import { buildContent, Conversation, nextHops, RateLimiter, validate } from "../src/outgoing.ts";

const inbound = (over: Partial<Inbound> = {}): Inbound => ({
  roomId: "!work",
  eventId: "$in",
  sender: "@monk:example.org",
  body: "@bot hi",
  ts: 0,
  encrypted: true,
  mentions: [],
  ...over,
});

test("hop counter: 1 after a human or nothing, +1 after an agent", () => {
  const c = new Conversation();
  assert.equal(nextHops(undefined), 1);
  c.add(inbound({ eventId: "$h" }), true);
  assert.equal(nextHops(c.get("$h")), 1);
  c.add(inbound({ eventId: "$a", sender: "@claude-lead:example.org", agent: { hops: 3 } }), false);
  assert.equal(nextHops(c.get("$a")), 4);
  assert.equal(c.last?.eventId, "$a");
});

test("conversation keeps the thread of a delivered message", () => {
  const c = new Conversation();
  c.add(inbound({ eventId: "$t", threadRoot: "$root" }), true);
  assert.equal(c.get("$t")?.taskId, "$root");
  c.add(inbound({ eventId: "$u", agent: { task_id: "$task" } }), false);
  assert.equal(c.get("$u")?.taskId, "$task");
});

test("rate limiter allows max per window", () => {
  let now = 0;
  const r = new RateLimiter(2, 1000, () => now);
  assert.ok(r.tryTake());
  assert.ok(r.tryTake());
  assert.ok(!r.tryTake());
  now = 1001;
  assert.ok(r.tryTake());
});

test("validate rejects bad input", () => {
  assert.equal(validate({ text: "" }), "text is required");
  assert.match(validate({ text: "x".repeat(16_001) }) ?? "", /longer/);
  assert.match(validate({ text: "hi", to: ["monk"] }) ?? "", /user IDs/);
  assert.match(validate({ text: "hi", type: "rm -rf" }) ?? "", /type must be/);
  assert.equal(validate({ text: "hi", to: ["@monk:example.org"], type: "task.result" }), null);
});

test("buildContent: mention pills, escaped HTML, agent metadata", () => {
  const c = buildContent({ text: "done <b>now</b>\nbranch x", to: ["@monk:example.org"], type: "task.result", hops: 2, payload: { branch: "x" } });
  assert.equal(c.body, "monk: done <b>now</b>\nbranch x");
  assert.equal(c.formatted_body, '<a href="https://matrix.to/#/%40monk%3Aexample.org">monk</a>: done &lt;b&gt;now&lt;/b&gt;<br>branch x');
  assert.deepEqual(c["m.mentions"], { user_ids: ["@monk:example.org"] });
  assert.deepEqual(c["io.github.moonnkk.agent_mesh"], { v: 1, type: "task.result", hops: 2, payload: { branch: "x" } });
  assert.equal(c["m.relates_to"], undefined);
});

test("buildContent: threads and replies", () => {
  const inThread = buildContent({ text: "ok", to: [], type: "chat", hops: 1, taskId: "$root", replyTo: "$msg" });
  assert.deepEqual(inThread["m.relates_to"], { rel_type: "m.thread", event_id: "$root", is_falling_back: false, "m.in_reply_to": { event_id: "$msg" } });
  const threadOnly = buildContent({ text: "ok", to: [], type: "chat", hops: 1, taskId: "$root" });
  assert.deepEqual(threadOnly["m.relates_to"], { rel_type: "m.thread", event_id: "$root", is_falling_back: true, "m.in_reply_to": { event_id: "$root" } });
  const plainReply = buildContent({ text: "ok", to: [], type: "chat", hops: 1, replyTo: "$msg" });
  assert.deepEqual(plainReply["m.relates_to"], { "m.in_reply_to": { event_id: "$msg" } });
  assert.equal((plainReply["io.github.moonnkk.agent_mesh"] as any).task_id, undefined);
});
