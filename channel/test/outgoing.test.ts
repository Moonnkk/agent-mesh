import assert from "node:assert/strict";
import { test } from "node:test";
import type { Inbound } from "../src/filter.ts";
import { checkRecipients, Conversation, encodePayload, MAX_PAYLOAD, nextHops, RateLimiter, validate, type SendRules } from "../src/outgoing.ts";
import { isUserId } from "../src/transport.ts";

const inbound = (over: Partial<Inbound> = {}): Inbound => ({
  roomId: "!work",
  eventId: "$in",
  sender: "@monk:goelden.dev",
  body: "@bot hi",
  ts: 0,
  encrypted: true,
  mentions: [],
  ...over,
});

const matrix: SendRules = { kind: "matrix", maxText: 16_000 };
const discord: SendRules = { kind: "discord", maxText: 1900 };

test("hop counter: 1 after a human or nothing, +1 after an agent", () => {
  const c = new Conversation();
  assert.equal(nextHops(undefined), 1);
  c.add(inbound({ eventId: "$h" }), true);
  assert.equal(nextHops(c.get("$h")), 1);
  c.add(inbound({ eventId: "$a", sender: "@claude-lead:goelden.dev", agent: { hops: 3 } }), false);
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
  assert.equal(validate({ text: "" }, matrix), "text is required");
  assert.match(validate({ text: "x".repeat(16_001) }, matrix) ?? "", /longer than 16000/);
  assert.match(validate({ text: "hi", to: ["monk"] }, matrix) ?? "", /Matrix user IDs like @name:server/);
  assert.match(validate({ text: "hi", type: "rm -rf" }, matrix) ?? "", /type must be/);
  assert.equal(validate({ text: "hi", to: ["@monk:goelden.dev"], type: "task.result" }, matrix), null);
});

test("validate uses the transport's user IDs and text limit", () => {
  assert.match(validate({ text: "x".repeat(1901) }, discord) ?? "", /longer than 1900 characters\. Shorten it/);
  assert.equal(validate({ text: "x".repeat(1900) }, discord), null);
  assert.equal(validate({ text: "hi", to: ["123456789012345678"] }, discord), null);
  assert.match(validate({ text: "hi", to: ["@monk:goelden.dev"] }, discord) ?? "", /Discord user IDs/);
  assert.match(validate({ text: "hi", to: ["123456789012345678"] }, matrix) ?? "", /Matrix user IDs/);
  assert.ok(isUserId.discord("12345678901234567") && !isUserId.discord("1234567890123456") && !isUserId.discord("123456789012345678901"));
  assert.ok(isUserId.matrix("@a:b") && !isUserId.matrix("a:b") && !isUserId.matrix("@a b:c"));
});

test("payload: a JSON object of at most 1000 characters, on both transports", () => {
  const fits = { notes: "x".repeat(MAX_PAYLOAD - 12) }; // {"notes":"…"} is 12 characters of JSON around it
  assert.equal(JSON.stringify(fits).length, MAX_PAYLOAD);
  for (const rules of [matrix, discord]) {
    assert.equal(validate({ text: "hi", payload: fits }, rules), null);
    assert.match(validate({ text: "hi", payload: { notes: "x".repeat(MAX_PAYLOAD) } }, rules) ?? "", /payload is longer than 1000/);
    assert.match(validate({ text: "hi", payload: ["a"] }, rules) ?? "", /payload must be a JSON object/);
    assert.match(validate({ text: "hi", payload: "branch" }, rules) ?? "", /payload must be a JSON object/);
  }
  assert.equal(encodePayload({ branch: "x" }), '{"branch":"x"}');
  assert.equal(encodePayload(undefined), undefined);
  assert.equal(encodePayload([1]), undefined);
  assert.equal(encodePayload({ big: "x".repeat(MAX_PAYLOAD) }), undefined);
});

test("to must be on the allowlists", () => {
  const allowed = new Set(["@monk:goelden.dev", "@claude-lead:goelden.dev"]);
  assert.equal(checkRecipients([], allowed), null);
  assert.equal(checkRecipients(["@monk:goelden.dev", "@claude-lead:goelden.dev"], allowed), null);
  assert.equal(checkRecipients(["@monk:goelden.dev", "@ceo:corp.com"], allowed), "to may only name allowlisted humans and agents; not allowlisted: @ceo:corp.com");
});
