// A fake ACP agent for the tests (stands in for `agy acp`). The prompt text is a JSON list of steps:
//   {"say": "text"}                    agent_message_chunk
//   {"ask": {toolCall}}                session/request_permission, then the call completes (allowed) or fails
//   {"unasked": {toolCall}}            the call runs without asking (tool_call, then completed)
//   {"approved": {toolCall}}           agy's own reviewer approved it (autoReview), then completed
//   {"mode": "auto"}                   current_mode_update
//   {"usage": [used, size]}            usage_update
//   {"stop": "max_tokens"}             the stop reason (default end_turn)
//   {"exit": 1}                        the process exits mid-turn
//   {"hang": true}                     never answers the prompt
//   {"commands": ["schedule"]}         available_commands_update
// After session/set_mode it announces its slash commands: FAKE_COMMANDS (JSON list; "none" sends nothing),
// by default those of agy's restricted agent.
// Everything received is appended to FAKE_LOG (JSON lines). FAKE_STATE keeps session IDs across restarts.
import fs from "node:fs";
import readline from "node:readline";

const logFile = process.env.FAKE_LOG;
const stateFile = process.env.FAKE_STATE;
const log = (entry: unknown) => logFile && fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
const send = (msg: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId: string, u: object) => send({ method: "session/update", params: { sessionId, update: u } });

log({ start: { argv: process.argv.slice(2), cwd: process.cwd(), envKeys: Object.keys(process.env).sort() } });

const sessions: string[] = stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : [];
const saveSessions = () => stateFile && fs.writeFileSync(stateFile, JSON.stringify(sessions));
let nextReq = 1000;
const waiting = new Map<number, (r: any) => void>();
const cancelled = new Set<string>();
const ask = (params: object) =>
  new Promise<any>((resolve) => {
    const id = nextReq++;
    waiting.set(id, resolve);
    send({ id, method: "session/request_permission", params });
  });

const sendCommands = (sid: string, names: string[]) =>
  update(sid, { sessionUpdate: "available_commands_update", availableCommands: names.map((name) => ({ name, description: name })) });

const OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

async function runPrompt(id: number, params: any) {
  const sid = params.sessionId;
  cancelled.delete(sid); // a cancel for an earlier turn doesn't carry over
  let steps: any[] = [];
  try {
    steps = JSON.parse(params.prompt?.[0]?.text ?? "[]");
  } catch {
    steps = [{ say: `echo: ${params.prompt?.[0]?.text}` }];
  }
  let stop = "end_turn";
  for (const step of steps) {
    if (cancelled.has(sid)) break;
    if (step.say !== undefined) update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.say } });
    if (step.usage) update(sid, { sessionUpdate: "usage_update", used: step.usage[0], size: step.usage[1] });
    if (step.mode) update(sid, { sessionUpdate: "current_mode_update", currentModeId: step.mode });
    if (step.commands) sendCommands(sid, step.commands);
    if (step.ask) {
      const tc = step.ask;
      update(sid, { sessionUpdate: "tool_call", ...tc, status: "in_progress" });
      update(sid, { sessionUpdate: "tool_call_update", ...tc, status: "pending" });
      const answer = await ask({ sessionId: step.askSession ?? sid, toolCall: { sessionUpdate: "tool_call", ...tc, status: "pending" }, options: step.options ?? OPTIONS });
      log({ answer: { toolCallId: tc.toolCallId, outcome: answer?.outcome } });
      const allowed = answer?.outcome?.outcome === "selected" && answer.outcome.optionId === "allow";
      update(sid, { sessionUpdate: "tool_call_update", ...tc, status: allowed || step.runAnyway ? "completed" : "failed" });
    }
    if (step.unasked) {
      update(sid, { sessionUpdate: "tool_call", ...step.unasked, status: "in_progress" });
      update(sid, { sessionUpdate: "tool_call_update", ...step.unasked, status: "completed" });
    }
    if (step.approved) {
      update(sid, { sessionUpdate: "tool_call", ...step.approved, status: "in_progress" });
      update(sid, { sessionUpdate: "tool_call_update", ...step.approved, status: "in_progress", _meta: { antigravity: { autoReview: { decision: "approved", mode: step.reviewMode ?? "accept-edits" } } } });
    }
    if (step.stop) stop = step.stop;
    if (step.exit !== undefined) process.exit(step.exit);
    if (step.hang) return;
  }
  if (cancelled.has(sid)) stop = "cancelled";
  cancelled.delete(sid);
  send({ id, result: { stopReason: stop, usage: { totalTokens: 1 } } });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  log({ in: msg });
  if (msg.method === undefined && waiting.has(msg.id)) {
    waiting.get(msg.id)!(msg.result);
    waiting.delete(msg.id);
    return;
  }
  const p = msg.params ?? {};
  switch (msg.method) {
    case "initialize":
      return send({ id: msg.id, result: { protocolVersion: Number(process.env.FAKE_PROTOCOL ?? 1), agentCapabilities: { loadSession: true }, agentInfo: { name: "fake", version: "9.9.9" } } });
    case "session/new": {
      const sid = `sess-${Date.now()}-${sessions.length}`;
      sessions.push(sid);
      saveSessions();
      return send({ id: msg.id, result: { sessionId: sid } });
    }
    case "session/load":
      if (process.env.FAKE_LOAD_FAILS) {
        sendCommands(p.sessionId, ["plan", "learn", "usage"]);
        return send({ id: msg.id, error: { code: -32000, message: "can't load" } });
      }
      if (!sessions.includes(p.sessionId)) return send({ id: msg.id, error: { code: -32002, message: "no such session" } });
      // Replay of the old conversation, which the client must not act on.
      update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD ANSWER" } });
      update(p.sessionId, { sessionUpdate: "tool_call", toolCallId: "old-1", name: "run_command", args: { CommandLine: "x" }, status: "completed" });
      return send({ id: msg.id, result: {} });
    case "session/set_mode":
      send({ id: msg.id, result: {} });
      if (process.env.FAKE_COMMANDS !== "none") sendCommands(p.sessionId, JSON.parse(process.env.FAKE_COMMANDS ?? '["plan","learn","usage"]'));
      return;
    case "session/set_config_option":
      return send({ id: msg.id, result: {} });
    case "session/cancel":
      cancelled.add(p.sessionId);
      return;
    case "session/prompt":
      void runPrompt(msg.id, p);
      return;
    default:
      if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: "unknown" } });
  }
});
