// Client side of the Agent Client Protocol (ACP v1: JSON-RPC 2.0, one JSON object per line over stdio),
// for driving an agent such as `agy acp` (docs/antigravity.md §3). Every permission request goes through
// acp-policy.ts; tool calls that ran without asking end the session (§3.5, AG-H3).
import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import { AGENT_NAME, FULL_AGENT_COMMANDS, PROFILE_REL } from "./acp-profile.ts";
import { decide, permissionOutcome, unaskedIsFine, type AcpToolCall, type Decision, type PolicyContext } from "./acp-policy.ts";

// A start problem that trying again won't fix: the runner stops instead of restarting the agent.
export class AcpFatalError extends Error {
  readonly fatal = true;
}

export class AcpError extends Error {
  code?: number;
  data?: unknown;
  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

type Handlers = {
  onNotification(method: string, params: any): void;
  onRequest(method: string, params: any): Promise<unknown>;
  onClose(): void;
  onOther?(line: string): void; // a line that isn't JSON
};

// Plain JSON-RPC over a pair of streams.
export function connect(input: Readable, output: Writable, handlers: Handlers) {
  let nextId = 1;
  let closed = false;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  const write = (msg: object) => {
    if (!closed) output.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  };
  const close = () => {
    if (closed) return;
    closed = true;
    for (const p of pending.values()) p.reject(new AcpError("The agent exited."));
    pending.clear();
    handlers.onClose();
  };
  const rl = readline.createInterface({ input });
  rl.on("line", (line) => {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return handlers.onOther?.(line); // agents may print other lines; only JSON-RPC counts
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.method !== undefined && msg.id !== undefined) {
      handlers.onRequest(msg.method, msg.params).then(
        (result) => write({ id: msg.id, result: result ?? null }),
        (e: any) => write({ id: msg.id, error: { code: e?.code ?? -32603, message: String(e?.message ?? e) } }),
      );
    } else if (msg.method !== undefined) {
      handlers.onNotification(msg.method, msg.params);
    } else if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) p.reject(new AcpError(String(msg.error.message ?? "error"), msg.error.code, msg.error.data));
      else p.resolve(msg.result);
    }
  });
  rl.on("close", close);
  return {
    request<T = any>(method: string, params: unknown, timeoutMs = 120_000): Promise<T> {
      if (closed) return Promise.reject(new AcpError("The agent exited."));
      const id = nextId++;
      write({ id, method, params });
      return new Promise<T>((resolve, reject) => {
        const timer = timeoutMs > 0 ? setTimeout(() => {
          pending.delete(id);
          reject(new AcpError(`${method} timed out after ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs) : undefined;
        timer?.unref?.();
        pending.set(id, {
          resolve: (v) => (clearTimeout(timer), resolve(v as T)),
          reject: (e) => (clearTimeout(timer), reject(e)),
        });
      });
    },
    notify(method: string, params: unknown) {
      write({ method, params });
    },
    close,
    get closed() {
      return closed;
    },
  };
}

export type McpServerEntry = { name: string; command: string; args: string[]; env: { name: string; value: string }[] };

export type AcpAgentOptions = {
  command: string; // absolute path, started without a shell (AG-H2)
  args: string[];
  cwd: string;
  env: Record<string, string>; // the whole environment of the agent: nothing else is inherited (§6.2)
  mcpServers: McpServerEntry[];
  policy: Omit<PolicyContext, "sessionId">;
  model?: string;
  // Started with the runner's restricted agent (acp-profile.ts): the start fails unless agy's command list
  // shows that agent, and a later list showing agy's normal agent is a violation.
  restrictedAgent?: boolean;
  commandsWaitMs?: number; // how long to wait for that list (tests)
  resumeSessionId?: string; // session/load this one if the agent can, else start a new session
  // Something ran that the policy didn't allow, or the mode changed: the session must end.
  onViolation(reason: string): void;
  onExit(): void;
  onOutput?(text: string): void; // everything the agent prints outside the protocol, uncut (log gets a short form)
  log?: (...args: unknown[]) => void;
  spawnFn?: typeof spawn; // tests
};

export type TurnResult = {
  stopReason: string; // end_turn, max_tokens, refusal, cancelled, ... or "violation" / "error"
  text: string; // the agent's message chunks of this turn
  blocked: Decision[]; // rejected permission requests, for the status line
  meshTools: string[]; // mesh tools the agent was allowed to call
  usage?: { used?: number; size?: number };
  violation?: string;
  error?: string; // stopReason "error": what the agent said
};

const ALLOWED_MODES = new Set(["default", "plan"]);

export class AcpAgent {
  sessionId = "";
  resumed = false;
  agentVersion = "";
  lastHeard = Date.now(); // when the agent last sent anything, to tell a long turn from a hang
  private conn!: ReturnType<typeof connect>;
  private child!: ChildProcess;
  private replaying = false;
  private turn: TurnResult | undefined;
  private asked = new Map<string, boolean>(); // toolCallId -> allowed
  private policyCtx!: PolicyContext;
  private ended = false;
  private tainted = false; // after a violation: every further permission request is refused
  private opts: AcpAgentOptions;
  private commands: string[] | undefined;
  private commandsSeen: (() => void) | undefined;
  private ready = false;

  private constructor(opts: AcpAgentOptions) {
    this.opts = opts;
  }

  static async start(opts: AcpAgentOptions): Promise<AcpAgent> {
    const a = new AcpAgent(opts);
    try {
      await a.init();
    } catch (e) {
      await a.stop();
      throw e;
    }
    return a;
  }

  private async init(): Promise<void> {
    const o = this.opts;
    this.child = (o.spawnFn ?? spawn)(o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true });
    this.child.stderr?.on("data", (d) => {
      o.onOutput?.(String(d));
      o.log?.("agent stderr:", String(d).trimEnd().slice(0, 500));
    });
    const spawned = new Promise<void>((resolve, reject) => {
      this.child.once("spawn", () => resolve());
      this.child.once("error", (e) => reject(new AcpError(`Couldn't start ${o.command}: ${e.message}`)));
    });
    this.child.once("exit", () => this.conn?.close());
    this.conn = connect(this.child.stdout!, this.child.stdin!, {
      onNotification: (m, p) => {
        this.lastHeard = Date.now();
        this.onNotification(m, p);
      },
      onRequest: (m, p) => {
        this.lastHeard = Date.now();
        return this.onRequest(m, p);
      },
      onOther: (line) => o.onOutput?.(`${line}\n`),
      onClose: () => {
        if (!this.ended) o.onExit();
        this.ended = true;
      },
    });
    await spawned;

    const init = await this.conn.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "agent-mesh", version: "1" },
    });
    if (init?.protocolVersion !== 1) throw new AcpError(`The agent speaks ACP version ${init?.protocolVersion}, not 1.`);
    this.agentVersion = String(init?.agentInfo?.version ?? "");
    const canLoad = init?.agentCapabilities?.loadSession === true;

    const session = { cwd: o.cwd, mcpServers: o.mcpServers };
    if (o.resumeSessionId && canLoad) {
      this.sessionId = o.resumeSessionId;
      this.replaying = true; // session/load replays the old conversation first; none of it is acted on (§3.6)
      try {
        await this.conn.request("session/load", { ...session, sessionId: o.resumeSessionId });
        this.resumed = true;
      } catch (e: any) {
        o.log?.(`Couldn't resume session ${o.resumeSessionId} (${e?.message ?? e}); starting a new one.`);
        this.sessionId = "";
      } finally {
        this.replaying = false;
      }
    }
    if (!this.sessionId) {
      this.commands = undefined; // a failed session/load may have sent a list; it says nothing about the new session
      const r = await this.conn.request("session/new", session);
      if (typeof r?.sessionId !== "string" || !r.sessionId) throw new AcpError("session/new returned no session ID.");
      this.sessionId = r.sessionId;
    }
    this.policyCtx = { ...o.policy, sessionId: this.sessionId };
    // Mode default: every edit and command comes to us (AG-H1). Set again after every new or loaded session.
    await this.conn.request("session/set_mode", { sessionId: this.sessionId, modeId: "default" });
    if (o.model) {
      try {
        await this.conn.request("session/set_config_option", { sessionId: this.sessionId, configId: "model", value: o.model });
      } catch (e: any) {
        o.log?.(`Couldn't set the model to ${o.model}: ${e?.message ?? e}. Using the agent's default.`);
      }
    }
    if (o.restrictedAgent) {
      if (!this.commands) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, o.commandsWaitMs ?? 15_000);
          this.commandsSeen = () => (clearTimeout(timer), resolve());
        });
        this.commandsSeen = undefined;
      }
      if (!this.commands) {
        throw new AcpFatalError("Antigravity didn't say which commands it offers, so the runner can't confirm it uses the runner's restricted agent. Update agy, or report this.");
      }
      const full = this.commands.filter((c) => FULL_AGENT_COMMANDS.has(c));
      if (full.length) {
        throw new AcpFatalError(`Antigravity didn't load the runner's restricted agent "${AGENT_NAME}" (it offers /${full.join(", /")}, which only its normal agent has). Check that ${PROFILE_REL.join("/")} in the project is readable and that no other agent file overrides it.`);
      }
    }
    this.ready = true;
  }

  private onCommands(list: unknown): void {
    const names = Array.isArray(list) ? list.map((c) => String(c?.name ?? "")).filter(Boolean) : [];
    this.commands = names;
    this.commandsSeen?.();
    if (this.ready && this.opts.restrictedAgent && names.some((c) => FULL_AGENT_COMMANDS.has(c))) {
      this.violate("Antigravity switched to its normal agent, with all its tools");
    }
  }

  private violate(reason: string): void {
    this.tainted = true;
    if (this.turn && !this.turn.violation) this.turn.violation = reason;
    this.conn.notify("session/cancel", { sessionId: this.sessionId });
    this.opts.onViolation(reason);
  }

  private onNotification(method: string, params: any): void {
    if (method !== "session/update" || !params) return;
    const u = params.update ?? {};
    const kind = u.sessionUpdate;
    // The command list isn't conversation content: it counts during a replay too, and may come before the ID is known.
    if (kind === "available_commands_update" && (params.sessionId === this.sessionId || !this.sessionId)) return this.onCommands(u.availableCommands);
    if (this.replaying || params.sessionId !== this.sessionId) return;
    if (kind === "current_mode_update") {
      if (!ALLOWED_MODES.has(u.currentModeId)) this.violate(`the session switched to mode ${JSON.stringify(u.currentModeId)}`);
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") return this.watchToolCall(u);
    if (!this.turn) return;
    if (kind === "agent_message_chunk" && u.content?.type === "text" && typeof u.content.text === "string") this.turn.text += u.content.text;
    if (kind === "usage_update") this.turn.usage = { used: u.used, size: u.size };
  }

  // §3.5 "Watching what wasn't asked".
  private watchToolCall(u: AcpToolCall & { sessionUpdate: string }): void {
    const review = u._meta?.antigravity?.autoReview;
    if (review?.mode !== undefined && !ALLOWED_MODES.has(review.mode)) return this.violate(`a tool call ran in mode ${JSON.stringify(review.mode)}`);
    const id = typeof u.toolCallId === "string" ? u.toolCallId : "";
    const fine = () => unaskedIsFine(u, this.policyCtx);
    if (review?.decision === "approved" && !this.asked.get(id) && !fine()) return this.violate(`the agent approved ${describe(u)} by itself`);
    if (u.status === "completed") {
      if (this.asked.get(id) === false) return this.violate(`${describe(u)} ran although it was rejected`);
      if (!this.asked.has(id) && !fine()) return this.violate(`${describe(u)} ran without asking`);
    }
  }

  private async onRequest(method: string, params: any): Promise<unknown> {
    if (method === "session/request_permission") {
      const d: Decision = this.tainted
        ? { allow: false, label: "an action after a policy violation", reason: "the session is ending" }
        : decide(params?.toolCall, params?.sessionId, this.policyCtx);
      const id = params?.toolCall?.toolCallId;
      if (typeof id === "string") this.asked.set(id, d.allow);
      if (!d.allow) {
        this.turn?.blocked.push(d);
        this.opts.log?.(`Blocked ${d.label}: ${d.reason}`);
      } else {
        this.opts.log?.(`Allowed ${describe(params.toolCall)}`);
        if (params?.toolCall?.name === "call_mcp_tool") this.turn?.meshTools.push(String(params.toolCall.args?.ToolName));
      }
      return { outcome: permissionOutcome(params?.options, d.allow) };
    }
    // We advertise no fs and no terminal capability, so nothing else should come; refuse it.
    throw new AcpError(`Method not supported: ${method}`, -32601);
  }

  // One prompt turn. ACP allows one at a time per session; the runner queues (§3.2).
  async prompt(text: string, timeoutMs = 30 * 60_000): Promise<TurnResult> {
    if (this.turn) throw new AcpError("A turn is already running.");
    const turn: TurnResult = { stopReason: "", text: "", blocked: [], meshTools: [] };
    this.turn = turn;
    try {
      const r = await this.conn.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] }, timeoutMs);
      turn.stopReason = typeof r?.stopReason === "string" ? r.stopReason : "unknown";
    } catch (e: any) {
      turn.stopReason = "error";
      turn.error = [e?.message ?? String(e), e?.data === undefined ? "" : JSON.stringify(e.data)].join(" ").trim().slice(0, 10_000);
      this.opts.log?.(`Turn failed: ${e?.message ?? e}`);
      if (/timed out/.test(String(e?.message))) this.cancel();
    } finally {
      this.turn = undefined;
    }
    if (turn.violation) turn.stopReason = "violation";
    return turn;
  }

  get busy(): boolean {
    return this.turn !== undefined;
  }

  cancel(): void {
    this.conn.notify("session/cancel", { sessionId: this.sessionId });
  }

  // Closes the agent's stdin, kills it after 2 s if it is still running, and resolves once it has exited.
  stop(): Promise<void> {
    this.ended = true;
    const c = this.child;
    if (!c || c.exitCode !== null || c.signalCode !== null || c.pid === undefined) return Promise.resolve();
    const exited = new Promise<void>((resolve) => c.once("exit", () => resolve()));
    try {
      c.stdin?.end();
    } catch {}
    const timer = setTimeout(() => c.kill(), 2000);
    return exited.finally(() => clearTimeout(timer));
  }
}

const describe = (u: AcpToolCall): string => (u.name === "run_command" ? "a shell command" : u.kind === "edit" ? "a file edit" : u.kind === "read" ? "a file read" : `a ${u.name ?? "tool"} call`);
