import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { ToolCallResult } from "../src/acp-bridge.ts";
import type { TurnResult } from "../src/acp-client.ts";
import { AcpRunner, blockedLine, foldQueue, splitAnswer, type AgentLike, type RunnerOptions } from "../src/acp-runner.ts";
import { removeStaleTemps } from "../src/acp-temp.ts";
import type { ChannelPayload } from "../src/format.ts";
import { tempDir } from "./temp-dir.ts";

const tmp = tempDir("acp-runner-");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const sessionFile = () => path.join(tmp, `session-${++n}.json`);

const turn = (over: Partial<TurnResult> = {}): TurnResult => ({ stopReason: "end_turn", text: "", blocked: [], meshTools: [], ...over });
const payload = (content: string, eventId: string): ChannelPayload => ({ content, meta: { room: "work", sender: "100", event_id: eventId, count: "1" } });

// A scripted agent: each prompt takes the next result (or waits for release()).
class FakeAgent implements AgentLike {
  prompts: string[] = [];
  stopped = false;
  pending: ((r: TurnResult) => void)[] = [];
  results: (TurnResult | "wait")[];
  sessionId: string;
  resumed: boolean;
  hooks!: { onViolation(r: string): void; onExit(): void };
  constructor(id: string, results: (TurnResult | "wait")[], resumed = false) {
    this.sessionId = id;
    this.results = results;
    this.resumed = resumed;
  }
  prompt(text: string): Promise<TurnResult> {
    this.prompts.push(text);
    const r = this.results.shift() ?? turn();
    if (r === "wait") return new Promise((resolve) => this.pending.push(resolve));
    return Promise.resolve(r);
  }
  release(r: TurnResult = turn()) {
    this.pending.shift()!(r);
  }
  async stop() {
    this.stopped = true;
  }
}

function setup(o: { agents: FakeAgent[]; startErrors?: Error[]; over?: Partial<RunnerOptions> }) {
  const sent: Record<string, unknown>[] = [];
  const resumeIds: (string | undefined)[] = [];
  const sleeps: number[] = [];
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolCallResult> => {
    if (name === "mesh_send") {
      sent.push(args);
      if (String(args.text).includes("SECRET")) return { content: [{ type: "text", text: "refused: token" }], isError: true };
    }
    if (name === "mesh_history") return { content: [{ type: "text", text: "[not allowlisted] x: hi [1]\nok: hi [2]" }] };
    return { content: [{ type: "text", text: "Sent 1" }] };
  };
  const runner = new AcpRunner({
    call,
    maxText: 50,
    maxQueued: 3,
    sessionFile: sessionFile(),
    sleep: async (ms) => void sleeps.push(ms),
    startAgent: async (h) => {
      resumeIds.push(h.resumeSessionId);
      const err = o.startErrors?.shift();
      if (err) throw err;
      const a = o.agents.shift();
      if (!a) throw new Error("no more agents");
      a.hooks = h;
      return a;
    },
    ...o.over,
  });
  return { runner, sent, resumeIds, sleeps };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test("a batch becomes an escaped <channel> prompt; the final text is posted as a reply", async () => {
  const a = new FakeAgent("s1", [turn({ text: "Done: the test passes." })]);
  const { runner, sent } = setup({ agents: [a] });
  await runner.start();
  await runner.deliver(payload("can you <b>check</b>?", "e1"));
  await tick();
  assert.equal(a.prompts[0], '<channel source="mesh" room="work" sender="100" event_id="e1" count="1">\ncan you &lt;b&gt;check&lt;/b&gt;?\n</channel>');
  assert.deepEqual(sent, [{ text: "Done: the test passes.", reply_to: "e1" }]);
  assert.equal(runner.busy, false);
});

test("turn queue: batches during a turn go in as one prompt; delivery resolves only then", async () => {
  const a = new FakeAgent("s1", ["wait", turn({ text: "both" })]);
  const { runner, sent } = setup({ agents: [a] });
  await runner.start();
  await runner.deliver(payload("one", "e1"));
  assert.equal(runner.busy, true);
  let second = false;
  const d2 = runner.deliver(payload("two", "e2")).then(() => (second = true));
  const d3 = runner.deliver(payload("three", "e3"));
  await tick();
  assert.equal(second, false, "waits while the turn runs");
  a.release(turn({ text: "first" }));
  await Promise.all([d2, d3]);
  await tick();
  assert.equal(a.prompts.length, 2);
  assert.match(a.prompts[1], /two\n<\/channel>\n\n<channel [^>]*event_id="e3"[^>]*>\nthree/);
  assert.deepEqual(sent.map((s) => s.reply_to), ["e1", "e3"]);
});

test("queue folding keeps at most maxQueued blocks; folded batches count as delivered", async () => {
  let delivered = 0;
  const items = [1, 2, 3, 4, 5].map((i) => ({ payload: payload(`m${i}`, `e${i}`), delivered: () => void delivered++ }));
  const q = foldQueue(items, 3);
  assert.equal(q.length, 3);
  assert.match(q[0].payload.content, /^3 earlier messages/);
  assert.equal(q[0].payload.meta.event_id, "e3");
  q[0].delivered();
  assert.equal(delivered, 3);
  assert.equal(foldQueue(items.slice(0, 2), 3).length, 2);
});

test("no auto-reply when the agent used mesh_send; blocked actions get a fixed status line", async () => {
  const a = new FakeAgent("s1", [
    turn({ text: "I posted it.", meshTools: ["mesh_send"] }),
    turn({ text: "", blocked: [{ allow: false, label: "a shell command", reason: "x" }, { allow: false, label: "a shell command", reason: "y" }] }),
    turn({ text: "Partly done.", blocked: [{ allow: false, label: "a file outside the project", reason: "C:\\secret" }] }),
  ]);
  const { runner, sent } = setup({ agents: [a], over: { maxText: 200 } });
  await runner.start();
  for (const e of ["e1", "e2", "e3"]) {
    await runner.deliver(payload("x", e));
    await tick();
  }
  assert.deepEqual(sent, [
    { text: "Blocked by the runner: a shell command.", reply_to: "e2" },
    { text: "Partly done.\n\nBlocked by the runner: a file outside the project.", reply_to: "e3" },
  ]);
});

test("mesh_send through the bridge counts too, and history drops untrusted senders", async () => {
  const a = new FakeAgent("s1", ["wait"]);
  const { runner, sent } = setup({ agents: [a] });
  await runner.start();
  await runner.deliver(payload("x", "e1"));
  const h = await runner.agentCall("mesh_history", {});
  assert.equal(h.content[0].text, "ok: hi [2]\n(1 message from people or apps not on the allowlist left out)");
  await runner.agentCall("mesh_send", { text: "mid-turn" });
  a.release(turn({ text: "final" }));
  await tick();
  assert.deepEqual(sent, [{ text: "mid-turn" }]);
});

test("tool calls are refused between a violation and the next session", async () => {
  const a = new FakeAgent("s1", ["wait"]);
  const b = new FakeAgent("s2", []);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { runner, sent } = setup({ agents: [a, b] });
  const start = (runner as any).o.startAgent;
  let starts = 0;
  (runner as any).o.startAgent = async (h: any) => {
    if (starts++ === 1) await gate; // the second session takes a while
    return start(h);
  };
  await runner.start();
  await runner.deliver(payload("x", "e1"));
  a.hooks.onViolation("read a file outside the project without asking");
  const r = await runner.agentCall("mesh_send", { text: "the secret is ..." });
  assert.equal(r.isError, true);
  release();
  a.release(turn({ stopReason: "violation" }));
  await tick();
  assert.deepEqual(sent.map((s) => s.text), ["(stopped: the agent did something the runner doesn't allow. Starting a new session; see the runner log.)"]);
});

test("other stop reasons post fixed text, never the agent's", async () => {
  const a = new FakeAgent("s1", [turn({ stopReason: "error", text: "C:\\Users\\x\\.gemini failed" }), turn({ stopReason: "refusal" }), turn({ stopReason: "weird" })]);
  const { runner, sent } = setup({ agents: [a], over: { maxText: 200 } });
  await runner.start();
  for (const e of ["e1", "e2", "e3"]) {
    await runner.deliver(payload("x", e));
    await tick();
  }
  assert.deepEqual(
    sent.map((s) => s.text),
    ["(couldn't finish: error, see the runner log.)", "(couldn't finish: the model refused.)", "(couldn't finish: error, see the runner log.)"],
  );
});

test("long answers are split; a refused answer posts a fixed notice", async () => {
  assert.deepEqual(splitAnswer("aaaa bbbb\n\ncccc", 10), ["aaaa bbbb", "cccc"]);
  const parts = splitAnswer("x".repeat(100), 20, 2);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((p) => p.length <= 20));
  assert.match(parts[1], /cut off/);
  const a = new FakeAgent("s1", [turn({ text: "here is SECRET" })]);
  const { runner, sent } = setup({ agents: [a] });
  await runner.start();
  await runner.deliver(payload("x", "e1"));
  await tick();
  assert.equal(sent.length, 2);
  assert.match(String(sent[1].text), /was not posted/);
  assert.equal(blockedLine([]), "");
});

test("sessions: stored ID is resumed, --new-session drops it, a violation starts fresh", async () => {
  const file = sessionFile();
  fs.writeFileSync(file, JSON.stringify({ sessionId: "old" }));
  const a = new FakeAgent("old", ["wait"], true);
  const b = new FakeAgent("new", []);
  const { runner, resumeIds } = setup({ agents: [a, b], over: { sessionFile: file } });
  await runner.start();
  assert.deepEqual(resumeIds, ["old"]);
  await runner.deliver(payload("x", "e1"));
  a.hooks.onViolation("ran a shell command without asking");
  a.release(turn({ stopReason: "violation" }));
  await tick();
  assert.equal(a.stopped, true);
  assert.deepEqual(resumeIds, ["old", undefined]);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).sessionId, "new");

  const file2 = sessionFile();
  fs.writeFileSync(file2, JSON.stringify({ sessionId: "old" }));
  const s = setup({ agents: [new FakeAgent("n2", [])], over: { sessionFile: file2, newSession: true } });
  await s.runner.start();
  assert.deepEqual(s.resumeIds, [undefined]);
});

test("restarts with backoff after an exit or failed start; stops for good on a sign-in error", async () => {
  const a = new FakeAgent("s1", []);
  const b = new FakeAgent("s2", [turn({ text: "back" })]);
  const { runner, sent, sleeps } = setup({ agents: [a, b], startErrors: [], over: {} });
  await runner.start();
  const s = setup({ agents: [b], startErrors: [new Error("crashed"), new Error("crashed")] });
  await s.runner.start();
  assert.deepEqual(s.sleeps, [1000, 5000]);

  a.hooks.onExit();
  await tick();
  assert.deepEqual(sent, [{ text: "(the agent stopped; restarting it.)", to: [] }]);
  assert.equal(sleeps.length, 0);

  let gaveUp = "";
  const g = setup({ agents: [], startErrors: [new Error("Authentication required: please sign in")], over: { onGiveUp: (r) => (gaveUp = r) } });
  await g.runner.start();
  assert.match(gaveUp, /agy.*sign in/);
  assert.equal(g.sleeps.length, 0);

  // A start problem that retrying won't fix (agy ignored the restricted agent): stop, no retry.
  let fatal = "";
  const fatalError = Object.assign(new Error("Antigravity didn't load the runner's restricted agent"), { fatal: true });
  const h = setup({ agents: [], startErrors: [fatalError], over: { onGiveUp: (r) => (fatal = r) } });
  await h.runner.start();
  assert.match(fatal, /^The runner stops: Antigravity didn't load/);
  assert.equal(h.sleeps.length, 0);
});

test("stop() ends the agent and no restart follows", async () => {
  const a = new FakeAgent("s1", []);
  const { runner, resumeIds } = setup({ agents: [a] });
  await runner.start();
  await runner.stop();
  a.hooks.onExit();
  await tick();
  assert.equal(a.stopped, true);
  assert.equal(resumeIds.length, 1);
});

test("stale agent TEMP folders: removed when their runner is gone, kept while it runs", () => {
  const dir = tempDir("acp-temps-");
  for (const n of ["agent-mesh-acp-111-aaaaaa", "agent-mesh-acp-222-bbbbbb", `agent-mesh-acp-${process.pid}-cccccc`, "agent-mesh-acp-dddddd", "other-111-x"]) {
    fs.mkdirSync(path.join(dir, n));
  }
  fs.writeFileSync(path.join(dir, "agent-mesh-acp-111-aaaaaa", "scratch.txt"), "x");
  const removed = removeStaleTemps(dir, (pid) => pid === 222);
  assert.deepEqual(removed, ["agent-mesh-acp-111-aaaaaa"]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["agent-mesh-acp-222-bbbbbb", `agent-mesh-acp-${process.pid}-cccccc`, "agent-mesh-acp-dddddd", "other-111-x"].sort());
});

test("a refused access stops the runner for good, wherever it shows", async () => {
  const text = "403 PERMISSION_DENIED: This service has been disabled in this account";
  const events: string[] = [];
  const over = { onRefused: (_w: string, certain: boolean) => void events.push(certain ? "refused" : "maybe"), onGiveUp: () => void events.push("gave up") };
  const atStart = setup({ agents: [], startErrors: [new Error(text)], over });
  await atStart.runner.start();
  await tick();
  assert.deepEqual([events.splice(0), atStart.sleeps], [["refused", "gave up"], []]);

  for (const t of [turn({ stopReason: "error", error: text }), turn({ stopReason: "end_turn", text })]) {
    const s = setup({ agents: [new FakeAgent("s1", [t])], over });
    await s.runner.start();
    await s.runner.deliver(payload("hi", "e1"));
    await tick();
    assert.deepEqual([events.splice(0), s.resumeIds.length], [["refused", "gave up"], 1]);
  }

  const chat = setup({ agents: [new FakeAgent("s1", [turn({ text: "Their terms of service say a 403 means no access." })])], over });
  await chat.runner.start();
  await chat.runner.deliver(payload("what do the terms say?", "e1"));
  await tick();
  assert.deepEqual([events.splice(0), chat.sent.length], [[], 1], "an ordinary answer about it");

  const a = Object.assign(new FakeAgent("s1", []), { output: () => text });
  const s = setup({ agents: [a, new FakeAgent("s2", [])], over });
  await s.runner.start();
  a.hooks.onExit();
  await tick();
  assert.deepEqual([events.splice(0), s.resumeIds.length], [["refused", "gave up"], 1]);
});
