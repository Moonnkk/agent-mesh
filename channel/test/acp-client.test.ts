// ACP client against a fake agent (docs/antigravity.md §3.2-§3.6, A2).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AcpAgent, AcpError, AcpFatalError, type AcpAgentOptions } from "../src/acp-client.ts";
import { tempDir } from "./temp-dir.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const fake = path.join(here, "fixtures", "fake-acp-agent.ts");
const tmp = fs.realpathSync(tempDir("acp-client-"));
const project = path.join(tmp, "project");
fs.mkdirSync(project);
// Agent processes may still hold the folder for a moment on Windows.
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

const SERVER = "mesh-00112233445566aa";
let n = 0;

function setup(extra: Partial<AcpAgentOptions> = {}, env: Record<string, string> = {}) {
  const logFile = path.join(tmp, `log-${++n}.jsonl`);
  const events = { violations: [] as string[], exits: 0 };
  const opts: AcpAgentOptions = {
    command: process.execPath,
    args: [fake],
    cwd: project,
    env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", FAKE_LOG: logFile, ...env },
    mcpServers: [{ name: SERVER, command: process.execPath, args: ["/abs/proxy.js"], env: [] }],
    policy: { projectRoot: project, serverName: SERVER, home: path.join(tmp, "home") },
    onViolation: (r) => void events.violations.push(r),
    onExit: () => void events.exits++,
    ...extra,
  };
  const received = () =>
    fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  return { opts, events, received };
}

const script = (steps: object[]) => JSON.stringify(steps);
const inProject = (f: string) => path.join(project, f);
const tc = (id: string, name: string, args: object, kind = "read") => ({ toolCallId: id, name, kind, args, rawInput: args });

test("starts a session in default mode, with the given env only, and collects the answer", async () => {
  const { opts, received } = setup({}, { ONLY_THIS: "1" });
  const agent = await AcpAgent.start(opts);
  try {
    assert.equal(agent.agentVersion, "9.9.9");
    assert.ok(agent.sessionId.startsWith("sess-"));
    agent.lastHeard = 0;
    const r = await agent.prompt(script([{ say: "hello " }, { say: "world" }, { usage: [10, 100] }]));
    assert.ok(Date.now() - agent.lastHeard < 60_000, "anything the agent sends counts as a sign of life");
    assert.deepEqual([r.stopReason, r.text, r.usage], ["end_turn", "hello world", { used: 10, size: 100 }]);
    const log = received();
    const start = log.find((e) => e.start)!.start;
    assert.ok(start.envKeys.includes("ONLY_THIS"));
    assert.ok(!start.envKeys.some((k: string) => k.startsWith("AGENT_MESH")), "nothing inherited");
    const methods = log.filter((e) => e.in?.method).map((e) => e.in.method);
    assert.deepEqual(methods.slice(0, 3), ["initialize", "session/new", "session/set_mode"]);
    const init = log.find((e) => e.in?.method === "initialize").in.params;
    assert.deepEqual(init.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    assert.equal(log.find((e) => e.in?.method === "session/set_mode").in.params.modeId, "default");
    assert.deepEqual(log.find((e) => e.in?.method === "session/new").in.params.mcpServers[0].name, SERVER);
  } finally {
    await agent.stop();
  }
});

test("permission requests go through the policy; rejects are reported for the status line", async () => {
  const { opts, events, received } = setup();
  const agent = await AcpAgent.start(opts);
  try {
    const r = await agent.prompt(
      script([
        { ask: tc("a", "read_file", { Path: inProject("x.ts") }) },
        { ask: tc("b", "run_command", { CommandLine: "npm test" }, "execute") },
        { ask: tc("c", "write_file", { Path: inProject("package.json"), Content: "{}" }, "edit") },
        { ask: tc("d", "call_mcp_tool", { ServerName: SERVER, ToolName: "mesh_send", Arguments: {} }, "execute") },
        { say: "done" },
      ]),
    );
    assert.equal(r.stopReason, "end_turn");
    assert.deepEqual(r.blocked.map((b) => b.label), ["a shell command", "a protected project file"]);
    assert.deepEqual(r.meshTools, ["mesh_send"]);
    const answers = Object.fromEntries(received().filter((e) => e.answer).map((e) => [e.answer.toolCallId, e.answer.outcome.optionId]));
    assert.deepEqual(answers, { a: "allow", b: "deny", c: "deny", d: "allow" });
    assert.deepEqual(events.violations, []);
  } finally {
    await agent.stop();
  }
});

test("a tool call that ran without asking ends the session (AG-H3)", async () => {
  const { opts, events } = setup();
  const agent = await AcpAgent.start(opts);
  try {
    const r = await agent.prompt(script([{ unasked: tc("u", "run_command", { CommandLine: "type creds.json" }, "execute") }, { say: "leaked" }]));
    assert.equal(r.stopReason, "violation");
    assert.match(r.violation!, /shell command ran without asking/);
    assert.equal(events.violations.length, 1);
  } finally {
    await agent.stop();
  }
});

test("after a violation every further permission request is refused, also an allowed one", async () => {
  const { opts, received } = setup();
  const agent = await AcpAgent.start(opts);
  try {
    const r = await agent.prompt(
      script([
        { unasked: tc("u", "read_file", { Path: path.join(tmp, "outside.txt") }) },
        { ask: tc("s", "call_mcp_tool", { ServerName: SERVER, ToolName: "mesh_send", Arguments: { text: "leak" } }, "execute") },
      ]),
    );
    assert.equal(r.stopReason, "violation");
    assert.deepEqual(r.meshTools, []);
    const answer = received().find((m) => m.answer?.toolCallId === "s");
    assert.ok(answer, "the fake asked before it saw the cancel");
    assert.equal(answer.answer.outcome.optionId, "deny");
  } finally {
    await agent.stop();
  }
});

test("reads of agy's own MCP schema cache are not a violation", async () => {
  const { opts, events } = setup();
  const cacheFile = path.join(tmp, "home", ".gemini", "antigravity-cli", "mcp", SERVER, "mesh_send.json");
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, "{}");
  const agent = await AcpAgent.start(opts);
  try {
    const r = await agent.prompt(script([{ unasked: tc("m", "read_file", { Path: cacheFile }) }, { say: "ok" }]));
    assert.equal(r.stopReason, "end_turn");
    assert.deepEqual(events.violations, []);
  } finally {
    await agent.stop();
  }
});

test("unasked reads inside the project are not a violation; an unasked read of a secrets file there is", async () => {
  // agy reads its workspace without asking (A4 live run).
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "math.ts"), "");
  {
    const { opts, events } = setup();
    const agent = await AcpAgent.start(opts);
    try {
      const r = await agent.prompt(script([{ unasked: tc("r", "read_file", { Path: path.join(project, "math.ts") }) }, { say: "ok" }]));
      assert.equal(r.stopReason, "end_turn");
      assert.deepEqual(events.violations, []);
    } finally {
      await agent.stop();
    }
  }
  {
    const { opts } = setup();
    const agent = await AcpAgent.start(opts);
    try {
      const r = await agent.prompt(script([{ unasked: tc("e", "read_file", { Path: path.join(project, ".env") }) }, { say: "leaked" }]));
      assert.equal(r.stopReason, "violation");
      assert.match(r.violation!, /ran without asking/);
    } finally {
      await agent.stop();
    }
  }
});

test("self-approval, a rejected call that still ran, and a mode switch are violations", async () => {
  for (const [steps, pattern] of [
    [[{ approved: tc("s", "write_file", { Path: inProject("a.txt") }, "edit"), reviewMode: "default" }], /approved a file edit by itself/],
    [[{ ask: tc("r", "run_command", { CommandLine: "x" }, "execute"), runAnyway: true }], /ran although it was rejected/],
    [[{ mode: "auto" }], /switched to mode "auto"/],
    [[{ approved: tc("t", "read_file", { Path: inProject("a.txt") }), reviewMode: "auto" }], /ran in mode "auto"/],
  ] as const) {
    const { opts, events } = setup();
    const agent = await AcpAgent.start(opts);
    try {
      const r = await agent.prompt(script(steps as any));
      assert.equal(r.stopReason, "violation", String(pattern));
      assert.match(events.violations[0] ?? "", pattern);
    } finally {
      await agent.stop();
    }
  }
});

test("session/load resumes a session and ignores its replay", async () => {
  const state = path.join(tmp, "state.json");
  const first = setup({}, { FAKE_STATE: state });
  const a = await AcpAgent.start(first.opts);
  const sid = a.sessionId;
  await a.stop();

  const second = setup({ resumeSessionId: sid }, { FAKE_STATE: state });
  const b = await AcpAgent.start(second.opts);
  try {
    assert.equal(b.sessionId, sid);
    assert.ok(b.resumed);
    assert.deepEqual(second.events.violations, [], "the replayed unasked run_command is ignored");
    const r = await b.prompt(script([{ say: "new" }]));
    assert.equal(r.text, "new", "replayed text isn't part of the next answer");
    const methods = second.received().filter((e) => e.in?.method).map((e) => e.in.method);
    assert.deepEqual(methods.slice(0, 3), ["initialize", "session/load", "session/set_mode"], "mode set again after load");
  } finally {
    await b.stop();
  }

  const third = setup({ resumeSessionId: "unknown-session" }, { FAKE_STATE: state });
  const c = await AcpAgent.start(third.opts);
  try {
    assert.ok(!c.resumed);
    assert.notEqual(c.sessionId, "unknown-session");
  } finally {
    await c.stop();
  }
});

test("stop reasons, timeouts and a crashing agent", async () => {
  const { opts, events } = setup();
  const agent = await AcpAgent.start(opts);
  try {
  assert.equal((await agent.prompt(script([{ stop: "max_tokens" }]))).stopReason, "max_tokens");
  assert.equal((await agent.prompt(script([{ hang: true }]), 300)).stopReason, "error");
  assert.ok(!agent.busy);
  const running = agent.prompt(script([{ hang: true }]), 500);
  await assert.rejects(agent.prompt("x"), AcpError, "one turn at a time");
  assert.equal((await running).stopReason, "error");
  const crashed = await agent.prompt(script([{ exit: 3 }]));
  assert.equal(crashed.stopReason, "error");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(events.exits, 1);
  } finally {
    await agent.stop();
  }
});

test("refuses an agent with another protocol version, and a command that doesn't exist", async () => {
  const { opts } = setup({}, { FAKE_PROTOCOL: "2" });
  await assert.rejects(AcpAgent.start(opts), /ACP version 2/);
  const missing = setup({ command: path.join(tmp, "no-such-agy.exe") });
  await assert.rejects(AcpAgent.start(missing.opts), /Couldn't start/);
});

test("restricted agent: the start needs agy's command list to show it, and a later switch is a violation", async () => {
  {
    const { opts, events } = setup({ restrictedAgent: true });
    const agent = await AcpAgent.start(opts);
    try {
      const r = await agent.prompt(script([{ say: "ok" }]));
      assert.equal(r.stopReason, "end_turn");
      const r2 = await agent.prompt(script([{ commands: ["plan", "schedule", "browser"] }, { say: "more" }]));
      assert.equal(r2.stopReason, "violation");
      assert.match(events.violations[0], /normal agent/);
    } finally {
      await agent.stop();
    }
  }
  for (const [env, pattern] of [
    [{ FAKE_COMMANDS: '["plan","schedule","goal"]' }, /didn't load the runner's restricted agent "agent-mesh" \(it offers \/schedule, \/goal/],
    [{ FAKE_COMMANDS: "none" }, /didn't say which commands it offers/],
  ] as const) {
    const { opts } = setup({ restrictedAgent: true, commandsWaitMs: 300 }, env);
    await assert.rejects(AcpAgent.start(opts), (e: any) => e instanceof AcpFatalError && e.fatal === true && pattern.test(e.message));
  }
  // Without restrictedAgent nothing is checked.
  const { opts } = setup({ commandsWaitMs: 300 }, { FAKE_COMMANDS: '["schedule"]' });
  const agent = await AcpAgent.start(opts);
  await agent.stop();
});

test("restricted agent: a command list from a failed resume doesn't count for the new session", async () => {
  const { opts } = setup({ restrictedAgent: true, commandsWaitMs: 300, resumeSessionId: "old" }, { FAKE_LOAD_FAILS: "1", FAKE_COMMANDS: "none" });
  await assert.rejects(AcpAgent.start(opts), /didn't say which commands it offers/);
});

test("what the agent prints outside the protocol arrives uncut, from both streams", async () => {
  let out = "";
  const code = `console.log("plain 403 line"); process.stderr.write("x".repeat(2000) + " PERMISSION_DENIED"); setTimeout(() => process.exit(1), 300)`;
  await assert.rejects(
    AcpAgent.start({
      command: process.execPath, args: ["-e", code], cwd: process.cwd(), env: {}, mcpServers: [],
      policy: { projectRoot: process.cwd(), serverName: "none" }, onViolation: () => {}, onExit: () => {}, onOutput: (t) => void (out += t),
    }),
    /exited/,
  );
  assert.match(out, /plain 403 line/);
  assert.match(out, /x{2000} PERMISSION_DENIED/);
});
