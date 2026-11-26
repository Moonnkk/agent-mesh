import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, type FilterContext, type Inbound } from "../src/filter.ts";
import { requireEncrypted } from "../src/transport.ts";

const ctx: FilterContext = {
  kind: "matrix",
  me: "@claude-backend:example.org",
  workRoomId: "!work",
  isLead: false,
  allowedAgents: new Set(["@claude-lead:example.org"]),
  allowedHumans: new Set(["@alice:example.org"]),
  maxHops: 6,
};

// The transport fills `mentions` completely, including text matches (matrix-codec.test.ts).
const msg = (over: Partial<Inbound> = {}): Inbound => ({
  roomId: "!work",
  eventId: "$1",
  sender: "@alice:example.org",
  body: "@claude-backend please look at this",
  ts: 0,
  encrypted: true,
  mentions: [ctx.me],
  ...over,
});

const fromAgent = (over: Partial<Inbound> = {}) => msg({ sender: "@claude-lead:example.org", agent: { type: "task.assign", hops: 1 }, ...over });

test("wakes for an allowlisted human mention", () => {
  assert.deepEqual(decide(msg(), ctx), { wake: true, reason: "human mention" });
});

test("drops unencrypted, other rooms, own messages and strangers", () => {
  assert.equal(decide(msg({ encrypted: false }), ctx).reason, "not end-to-end encrypted");
  assert.equal(decide(msg({ roomId: "!other" }), ctx).reason, "not the work room");
  assert.equal(decide(msg({ sender: ctx.me }), ctx).reason, "own message");
  assert.equal(decide(msg({ sender: "@stranger:evil.org" }), ctx).reason, "sender not on allowlist");
});

test("rule 0 comes from the transport kind: Matrix still drops unencrypted, Discord has no encryption", () => {
  assert.equal(requireEncrypted("matrix"), true);
  assert.equal(requireEncrypted("discord"), false);
  assert.equal(decide(msg({ encrypted: false }), { ...ctx, kind: "matrix" }).wake, false);
  assert.equal(decide(fromAgent({ encrypted: false }), { ...ctx, kind: "matrix" }).reason, "not end-to-end encrypted");
  assert.equal(decide(msg({ encrypted: false }), { ...ctx, kind: "discord" }).wake, true);
});

test("addressing is only the transport's mentions, never the text", () => {
  assert.equal(decide(msg({ mentions: [] }), ctx).reason, "not addressed to this agent");
  assert.equal(decide(msg({ mentions: [], body: "hey @claude-backend:example.org" }), ctx).reason, "not addressed to this agent");
  assert.equal(decide(msg({ mentions: ["@claude-lead:example.org"] }), ctx).reason, "not addressed to this agent");
  assert.equal(decide(msg({ body: "no name in the text at all" }), ctx).wake, true);
});

test("enforces the hop limit for agents but not for humans", () => {
  const agent = fromAgent({ agent: { type: "task.assign", hops: 6 } });
  assert.equal(decide(agent, ctx).reason, "hop limit reached");
  assert.equal(decide({ ...agent, agent: { hops: 5 } }, ctx).wake, true);
  assert.equal(decide(msg({ agent: { hops: 99 } }), ctx).wake, true);
});

test("fails closed: an agent message without valid metadata never wakes (F1)", () => {
  const reason = "agent message without agent metadata (no valid hops)";
  assert.deepEqual(decide(fromAgent({ agent: undefined }), ctx), { wake: false, reason, notable: true }); // logged even without debug
  assert.equal(decide(fromAgent({ agent: { type: "task.result" } }), ctx).reason, reason);
  assert.equal(decide(fromAgent({ agent: { hops: "2" as any } }), ctx).reason, reason);
  assert.equal(decide(fromAgent({ agent: { hops: -5 } }), ctx).reason, reason);
  assert.equal(decide(fromAgent({ agent: { hops: 1.5 } }), ctx).reason, reason);
  assert.equal(decide(fromAgent({ agent: { hops: 0 } }), ctx).wake, true);
  // The lead's task.create rule doesn't skip it either.
  assert.equal(decide(fromAgent({ mentions: [], agent: { type: "task.create" } }), { ...ctx, isLead: true }).reason, reason);
  // Humans don't need metadata: hops ?? 0 only applies to them.
  assert.equal(decide(msg({ agent: undefined }), ctx).wake, true);
});

test("the lead wakes for task.create without a mention", () => {
  const create = msg({ body: "new task: invoices", mentions: [], agent: { type: "task.create" } });
  assert.equal(decide(create, ctx).wake, false);
  assert.equal(decide(create, { ...ctx, isLead: true }).wake, true);
});

test("the lead wakes for task.handoff without a mention, other types still need one", () => {
  const handoff = fromAgent({ body: "handing off invoices", mentions: [], agent: { type: "task.handoff", task_id: "$t", hops: 1 } });
  assert.equal(decide(handoff, ctx).wake, false);
  assert.equal(decide(handoff, { ...ctx, isLead: true }).wake, true);
  assert.equal(decide(msg({ body: "done", mentions: [], agent: { type: "task.result" } }), { ...ctx, isLead: true }).wake, false);
});
