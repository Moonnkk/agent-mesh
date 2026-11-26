import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHeartbeat } from "../src/matrix-codec.ts";
import { DecryptionWatch, undecryptableContent, type Undecryptable } from "../src/undecryptable.ts";

const item = (eventId: string, since: number, over: Partial<Undecryptable> = {}): Undecryptable => ({ eventId, sender: "@monk:x", room: "work", since, ...over });

test("an undecryptable message is reported once, after a minute", () => {
  const w = new DecryptionWatch();
  w.track(item("$a", 0));
  assert.deepEqual(w.due(59_999), []);
  assert.deepEqual(w.due(60_000).map((i) => i.eventId), ["$a"]);
  assert.deepEqual(w.due(120_000), []);
  w.track(item("$a", 130_000)); // seen again (e.g. after a sync gap): still not reported twice
  assert.deepEqual(w.due(300_000), []);
});

test("a key that arrives in time cancels the report; old entries are forgotten", () => {
  const w = new DecryptionWatch();
  w.track(item("$late", 0));
  w.track(item("$stuck", 0));
  w.resolved("$late");
  assert.deepEqual(w.due(60_000).map((i) => i.eventId), ["$stuck"]);

  const offline = new DecryptionWatch();
  offline.track(item("$old", 0));
  assert.deepEqual(offline.due(2 * 60 * 60_000), []); // nobody looked for over an hour: drop it silently
});

test("the report is a readable notice that no status cache takes for a heartbeat", () => {
  const one = undecryptableContent("@claude-a:x", [item("$a", 0)]);
  assert.equal(one.msgtype, "m.notice");
  assert.equal(one.body, "claude-a can't decrypt a message (no room key after a minute): $a from @monk:x (work room)");
  assert.equal(parseHeartbeat({ type: "m.room.message", sender: "@claude-a:x", content: one }), null);

  const many = undecryptableContent("@claude-a:x", Array.from({ length: 7 }, (_, i) => item(`$${i}`, 0, { room: "status" })));
  assert.match(many.body as string, /^claude-a can't decrypt 7 messages .*\$4 from @monk:x \(status room\), and 2 more$/);
  assert.equal((many["io.github.moonnkk.agent_mesh"] as any).events.length, 7);
});
