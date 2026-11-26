import assert from "node:assert/strict";
import { test } from "node:test";
import type { Inbound } from "../src/filter.ts";
import { checkRecipients, Conversation, encodePayload, MAX_PAYLOAD, nextHops, RateLimiter, validate, type SendRules } from "../src/outgoing.ts";
import { createToolHandler } from "../src/tools.ts";
import { isUserId } from "../src/transport.ts";

const inbound = (over: Partial<Inbound> = {}): Inbound => ({
  roomId: "!work",
  eventId: "$in",
  sender: "@alice:example.org",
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
  assert.equal(validate({ text: "" }, matrix), "text is required");
  assert.match(validate({ text: "x".repeat(16_001) }, matrix) ?? "", /longer than 16000/);
  assert.match(validate({ text: "hi", to: ["monk"] }, matrix) ?? "", /Matrix user IDs like @name:server/);
  assert.match(validate({ text: "hi", type: "rm -rf" }, matrix) ?? "", /type must be/);
  assert.equal(validate({ text: "hi", to: ["@alice:example.org"], type: "task.result" }, matrix), null);
});

test("validate uses the transport's user IDs and text limit", () => {
  assert.match(validate({ text: "x".repeat(1901) }, discord) ?? "", /longer than 1900 characters\. Shorten it/);
  assert.equal(validate({ text: "x".repeat(1900) }, discord), null);
  assert.equal(validate({ text: "hi", to: ["123456789012345678"] }, discord), null);
  assert.match(validate({ text: "hi", to: ["@alice:example.org"] }, discord) ?? "", /Discord user IDs/);
  assert.match(validate({ text: "hi", to: ["123456789012345678"] }, matrix) ?? "", /Matrix user IDs/);
  assert.ok(isUserId.discord("12345678901234567") && !isUserId.discord("1234567890123456") && !isUserId.discord("123456789012345678901"));
  assert.ok(isUserId.matrix("@a:b") && !isUserId.matrix("a:b") && !isUserId.matrix("@a b:c"));
});

test("reply_to and task_id must be message IDs of the transport (review L4)", () => {
  const snowflake = "123456789012345678";
  for (const key of ["reply_to", "task_id"]) {
    assert.equal(validate({ text: "hi", [key]: "$abc_DEF-123" }, matrix), null);
    assert.equal(validate({ text: "hi", [key]: snowflake }, discord), null);
    for (const bad of [{ event_id: "$x" }, ["$x"], 42, null, "", "abc", "$a b", '$x"><y']) {
      assert.match(validate({ text: "hi", [key]: bad }, matrix) ?? "", new RegExp(`${key} must be a Matrix event ID`), `${key}=${JSON.stringify(bad)}`);
    }
    for (const bad of [Number(snowflake), "$abc", "1234", `${snowflake}0000`, ` ${snowflake}`]) {
      assert.match(validate({ text: "hi", [key]: bad }, discord) ?? "", new RegExp(`${key} must be a Discord message or thread ID`), `${key}=${JSON.stringify(bad)}`);
    }
  }
});

test("mesh_send: a send that fails posts nothing and uses up no rate-limit token; bad IDs never reach the transport (review L4)", async () => {
  let fail = true;
  const requests: unknown[] = [];
  const call = createToolHandler({
    conversation: new Conversation(),
    limiter: new RateLimiter(1),
    transport: {
      kind: "matrix",
      maxText: 16_000,
      send: async (req) => {
        requests.push(req);
        if (fail) throw new Error("task_id is not a thread");
        return "$sent";
      },
      history: async () => "",
    },
    allowedRecipients: new Set(),
    findToken: () => null,
    status: () => "",
  });
  await assert.rejects(call("mesh_send", { text: "hi", to: [] }), /not a thread/);
  fail = false;
  assert.match((await call("mesh_send", { text: "hi", to: [] })).content[0].text, /^Sent \$sent/);
  assert.match((await call("mesh_send", { text: "hi", to: [] })).content[0].text, /Rate limit reached/);

  const before = requests.length;
  const bad = await call("mesh_send", { text: "hi", to: [], task_id: { "m.in_reply_to": {} } });
  assert.ok(bad.isError);
  assert.equal((await call("mesh_history", { task_id: "not-an-event" })).isError, true);
  assert.equal(requests.length, before);
});

test("rate limiter: a token given back can be taken again (review L4)", () => {
  const r = new RateLimiter(1, 1000, () => 0);
  assert.ok(r.tryTake());
  assert.ok(!r.tryTake());
  r.giveBack();
  assert.ok(r.tryTake());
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
  const allowed = new Set(["@alice:example.org", "@claude-lead:example.org"]);
  assert.equal(checkRecipients([], allowed), null);
  assert.equal(checkRecipients(["@alice:example.org", "@claude-lead:example.org"], allowed), null);
  assert.equal(checkRecipients(["@alice:example.org", "@ceo:corp.com"], allowed), "to may only name allowlisted humans and agents; not allowlisted: @ceo:corp.com");
});
