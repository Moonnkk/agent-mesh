import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, isAddressedTo, toInbound, type FilterContext, type Inbound } from "../src/filter.ts";

const ctx: FilterContext = {
  me: "@claude-backend:example.org",
  workRoomId: "!work",
  isLead: false,
  allowedAgents: new Set(["@claude-lead:example.org"]),
  allowedHumans: new Set(["@monk:example.org"]),
  maxHops: 6,
};

const msg = (over: Partial<Inbound> = {}): Inbound => ({
  roomId: "!work",
  eventId: "$1",
  sender: "@monk:example.org",
  body: "@claude-backend please look at this",
  ts: 0,
  encrypted: true,
  mentions: [],
  ...over,
});

test("wakes for an allowlisted human mention", () => {
  assert.deepEqual(decide(msg(), ctx), { wake: true, reason: "human mention" });
});

test("drops unencrypted, other rooms, own messages and strangers", () => {
  assert.equal(decide(msg({ encrypted: false }), ctx).reason, "not end-to-end encrypted");
  assert.equal(decide(msg({ roomId: "!other" }), ctx).reason, "not the work room");
  assert.equal(decide(msg({ sender: ctx.me }), ctx).reason, "own message");
  assert.equal(decide(msg({ sender: "@stranger:evil.org" }), ctx).reason, "sender not on allowlist");
});

test("drops messages not addressed to this agent", () => {
  assert.equal(decide(msg({ body: "general chatter" }), ctx).reason, "not addressed to this agent");
  assert.equal(decide(msg({ body: "@claude-backend-2 not me" }), ctx).reason, "not addressed to this agent");
  assert.equal(decide(msg({ body: "email claude-backend@x.org" }), ctx).reason, "not addressed to this agent");
});

test("recognises pills (m.mentions), full IDs and @localpart in the body", () => {
  assert.ok(isAddressedTo({ mentions: [ctx.me], body: "Claude Backend: hi" }, ctx.me));
  assert.ok(isAddressedTo({ mentions: [], body: "hey @claude-backend:example.org, go" }, ctx.me));
  assert.ok(isAddressedTo({ mentions: [], body: "@Claude-Backend: go" }, ctx.me));
});

test("enforces the hop limit for agents but not for humans", () => {
  const agent = msg({ sender: "@claude-lead:example.org", agent: { type: "task.assign", hops: 6 } });
  assert.equal(decide(agent, ctx).reason, "hop limit reached");
  assert.equal(decide({ ...agent, agent: { hops: 5 } }, ctx).wake, true);
  assert.equal(decide(msg({ agent: { hops: 99 } }), ctx).wake, true);
});

test("the lead wakes for task.create without a mention", () => {
  const create = msg({ body: "new task: invoices", agent: { type: "task.create" } });
  assert.equal(decide(create, ctx).wake, false);
  assert.equal(decide(create, { ...ctx, isLead: true }).wake, true);
});

test("the lead wakes for task.handoff without a mention, other types still need one", () => {
  const handoff = msg({ body: "handing off invoices", agent: { type: "task.handoff", task_id: "$t" } });
  assert.equal(decide(handoff, ctx).wake, false);
  assert.equal(decide(handoff, { ...ctx, isLead: true }).wake, true);
  assert.equal(decide(msg({ body: "done", agent: { type: "task.result" } }), { ...ctx, isLead: true }).wake, false);
});

test("toInbound reads mentions, thread and agent metadata", () => {
  const ev = toInbound(
    "!work",
    {
      type: "m.room.message",
      event_id: "$e",
      sender: "@monk:example.org",
      origin_server_ts: 42,
      content: {
        msgtype: "m.text",
        body: "do it",
        "m.mentions": { user_ids: [ctx.me] },
        "m.relates_to": { rel_type: "m.thread", event_id: "$root" },
        "io.github.moonnkk.agent_mesh": { v: 1, type: "task.assign", hops: 1 },
      },
    },
    true,
  );
  assert.deepEqual(ev, {
    roomId: "!work",
    eventId: "$e",
    sender: "@monk:example.org",
    body: "do it",
    ts: 42,
    encrypted: true,
    mentions: [ctx.me],
    threadRoot: "$root",
    agent: { v: 1, type: "task.assign", hops: 1 },
  });
  assert.equal(toInbound("!work", { type: "m.reaction", content: {} }, true), null);
});
