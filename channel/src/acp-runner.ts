// Entry point for an Antigravity agent on the mesh (docs/antigravity.md §3): keeps the Discord connection,
// filter and pipeline of the Claude channel (mesh.ts) and drives `agy acp` instead of a Claude Code session.
//   npm run acp -- [--project <folder>] [--new-session]
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge, newPipePath, type ToolCallResult } from "./acp-bridge.ts";
import { agentEnv, checkAgySettings, checkFolders, checkGitCommands, checkRunnerConfig, everyoneCanView, onlyTrustedHistory, ownerFromApplication } from "./acp-checks.ts";
import { AcpAgent, type TurnResult } from "./acp-client.ts";
import { newAgentTemp, removeStaleTemps } from "./acp-temp.ts";
import { classifyFailure, findRefusal, isCertain, pausedFile, readPause, writePause } from "./acp-refusal.ts";
import { AGENT_NAME, profilePath, writeAgentProfile } from "./acp-profile.ts";
import type { Decision } from "./acp-policy.ts";
import { DEFAULT_MAX_TEXT } from "./discord-codec.ts";
import { createRest } from "./discord-rest.ts";
import { renderChannelBlock, type ChannelPayload } from "./format.ts";
import { log } from "./log.ts";
import { ConfigError, isExpectedError, startMesh, type Mesh } from "./mesh.ts";
import { loadConfig, loadCreds, paths, readJsonOrUndefined, writeJsonAtomic, type Config, type DiscordCreds } from "./state.ts";
import type { LocalState, LocalUsage } from "./status.ts";
import { createToolHandler } from "./tools.ts";

const VERSION = "0.9.0";

// ---- The part that is tested without agy or Discord ---------------------------------------------

// What the runner needs from an agent; AcpAgent in production, a fake in tests.
export type AgentLike = {
  sessionId: string;
  resumed: boolean;
  prompt(text: string): Promise<TurnResult>;
  stop(): Promise<void>;
  output?(): string; // the end of what the agent printed outside the protocol
};

export type StartAgent = (o: { resumeSessionId?: string; onViolation(reason: string): void; onExit(): void }) => Promise<AgentLike>;
type Call = (name: string, args: Record<string, unknown>) => Promise<ToolCallResult>;

export type RunnerOptions = {
  startAgent: StartAgent;
  call: Call; // the mesh tool handler (tools.ts)
  maxText: number;
  maxQueued: number; // max_backlog: blocks waiting beyond this are folded (§3.2)
  sessionFile: string;
  newSession?: boolean;
  sleep?: (ms: number) => Promise<void>;
  isAuthError?: (e: unknown) => boolean;
  onGiveUp?: (reason: string) => void;
  onRefused?: (what: string, certain: boolean) => void; // Google refused access; called before onGiveUp
};

type Waiting = { payload: ChannelPayload; delivered: () => void };

export const RESTART_DELAYS_MS = [1_000, 5_000, 30_000, 300_000];
const MAX_PARTS = 5;

// Fixed text only: agy's own error strings carry local paths (§3.3, AG-L3).
const STOP_TEXT: Record<string, string> = {
  refusal: "couldn't finish: the model refused.",
  max_tokens: "couldn't finish: the answer got too long.",
  max_turn_requests: "couldn't finish: too many steps in one turn.",
  cancelled: "couldn't finish: the turn was cancelled.",
  violation: "stopped: the agent did something the runner doesn't allow. Starting a new session; see the runner log.",
  error: "couldn't finish: error, see the runner log.",
};

export const looksLikeAuthError = (e: unknown): boolean => /\b(auth|unauthori[sz]ed|sign ?in|log ?in|credential|oauth)/i.test(String((e as any)?.message ?? e));

// Splits an answer into Discord-sized messages, at paragraph or line breaks where possible.
export function splitAnswer(text: string, max: number, maxParts = MAX_PARTS): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest && parts.length < maxParts) {
    if (rest.length <= max) {
      parts.push(rest);
      rest = "";
      break;
    }
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf(" ", max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) {
    const note = "\n(answer cut off; it was too long for chat)";
    const last = parts.length - 1;
    parts[last] = (parts[last].slice(0, Math.max(0, max - note.length)) + note).slice(0, max);
  }
  return parts;
}

// Folds the oldest blocks into one summary block when more than `max` wait (§3.2).
export function foldQueue(items: Waiting[], max: number): Waiting[] {
  if (items.length <= max) return items;
  const folded = items.slice(0, items.length - max + 1);
  const latest = folded[folded.length - 1].payload;
  const summary: Waiting = {
    payload: {
      content: `${folded.length} earlier messages arrived while you were working and were folded. Read them with mesh_history if they matter.`,
      meta: { room: "work", msg_type: "backlog_summary", count: String(folded.length), ...(latest.meta.event_id ? { event_id: latest.meta.event_id } : {}) },
    },
    delivered: () => folded.forEach((w) => w.delivered()),
  };
  return [summary, ...items.slice(items.length - max + 1)];
}

export class AcpRunner {
  busy = false;
  contextUsedPct: number | undefined;
  private agent: AgentLike | undefined;
  private queue: Waiting[] = [];
  private restarts = 0;
  private stopped = false;
  private starting: Promise<void> | undefined;
  private sentThisTurn = false;
  private noticePosted = false;
  private readonly o: RunnerOptions;

  constructor(o: RunnerOptions) {
    this.o = o;
    if (o.newSession) fs.rmSync(o.sessionFile, { force: true });
  }

  // The mesh tool handler as the agent sees it: history without untrusted senders (AG-M3), sends counted.
  async agentCall(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
    // Between a violation (or exit) and the next session nothing goes out (A3 live check: the read that
    // triggers a violation has already happened when the runner sees it).
    if (!this.agent) return { content: [{ type: "text", text: "The session is ending." }], isError: true };
    const r = await this.o.call(name, args);
    if (name === "mesh_history" && !r.isError) return { content: [{ type: "text", text: onlyTrustedHistory(r.content.map((c) => c.text).join("\n")) }] };
    if (name === "mesh_send" && !r.isError) this.sentThisTurn = true;
    return r;
  }

  async start(): Promise<void> {
    await this.ensureAgent();
  }

  // The pipeline's deliver(): resolves once the batch went to the agent as part of a prompt (review L3).
  deliver(payload: ChannelPayload): Promise<void> {
    return new Promise((resolve) => {
      this.queue.push({ payload, delivered: resolve });
      this.queue = foldQueue(this.queue, this.o.maxQueued);
      void this.pump();
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const a = this.agent;
    this.agent = undefined;
    await a?.stop();
  }

  private ensureAgent(): Promise<void> {
    if (this.agent || this.stopped) return Promise.resolve();
    this.starting ??= this.startLoop().finally(() => (this.starting = undefined));
    return this.starting;
  }

  private async startLoop(): Promise<void> {
    const sleep = this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    while (!this.stopped && !this.agent) {
      const stored = readJsonOrUndefined<{ sessionId?: string }>(this.o.sessionFile)?.sessionId;
      let agent: AgentLike | undefined;
      try {
        agent = await this.o.startAgent({
          resumeSessionId: typeof stored === "string" ? stored : undefined,
          onViolation: (reason) => this.onViolation(agent, reason),
          onExit: () => this.onExit(agent),
        });
      } catch (e: any) {
        const text = `${e?.message ?? e} ${e?.data === undefined ? "" : JSON.stringify(e.data)}`;
        if (classifyFailure(text) === "access") return this.refused(text, true);
        if (e?.fatal === true) {
          this.stopped = true;
          log(`Couldn't start the agent: ${e.message}`);
          this.o.onGiveUp?.(`The runner stops: ${e.message}`);
          return;
        }
        if ((this.o.isAuthError ?? looksLikeAuthError)(e)) {
          this.stopped = true;
          log(`The agent couldn't sign in: ${e?.message ?? e}`);
          this.o.onGiveUp?.("Antigravity isn't signed in. Run `agy` once in a terminal and sign in, then start the runner again.");
          return;
        }
        const delay = RESTART_DELAYS_MS[Math.min(this.restarts++, RESTART_DELAYS_MS.length - 1)];
        log(`Couldn't start the agent (${e?.message ?? e}); trying again in ${delay / 1000} s.`);
        await sleep(delay);
        continue;
      }
      if (this.stopped) {
        await agent.stop();
        return;
      }
      this.agent = agent;
      writeJsonAtomic(this.o.sessionFile, { sessionId: agent.sessionId, ts: Date.now() });
      log(`Agent ready, session ${agent.sessionId}${agent.resumed ? " (resumed)" : ""}.`);
    }
    void this.pump();
  }

  // Never again before the owner looked at it: no restart, and issue-task stops as well.
  private refused(text: string, inError: boolean): void {
    if (this.stopped) return;
    const a = this.agent;
    this.stopped = true;
    this.agent = undefined;
    const what = findRefusal(text, "error") ?? text.slice(0, 500);
    log(`Google refused access: ${what}`);
    this.o.onRefused?.(what, isCertain(what, inError));
    void Promise.resolve(a?.stop()).catch(() => {}).then(() => this.o.onGiveUp?.("Google refused access to Antigravity. Open `agy` yourself and read what it says before you start anything again."));
  }

  private onExit(agent: AgentLike | undefined): void {
    if (!agent || agent !== this.agent || this.stopped) return;
    if (classifyFailure(agent.output?.() ?? "") === "access") return this.refused(agent.output!(), true);
    this.agent = undefined;
    log("The agent exited; restarting it.");
    void this.notice("the agent stopped; restarting it.");
    void this.ensureAgent();
  }

  // Something ran that the policy didn't allow: drop the session for good, it may carry injected text (AG-L3).
  private onViolation(agent: AgentLike | undefined, reason: string): void {
    log(`Policy violation: ${reason}`);
    if (!agent || agent !== this.agent) return;
    this.agent = undefined;
    fs.rmSync(this.o.sessionFile, { force: true });
    void agent.stop().then(() => this.ensureAgent());
  }

  private async pump(): Promise<void> {
    if (this.busy || !this.queue.length) return;
    if (!this.agent) return void this.ensureAgent();
    const agent = this.agent;
    const batch = this.queue;
    this.queue = [];
    this.busy = true;
    this.sentThisTurn = false;
    const text = batch.map((w) => renderChannelBlock(w.payload)).join("\n\n");
    const replyTo = [...batch].reverse().find((w) => w.payload.meta.event_id)?.payload.meta.event_id;
    const turn = agent.prompt(text);
    batch.forEach((w) => w.delivered()); // the agent has the prompt now
    let result: TurnResult;
    try {
      result = await turn;
    } catch (e: any) {
      log(`Turn failed: ${e?.message ?? e}`);
      result = { stopReason: "error", text: "", blocked: [], meshTools: [], error: String(e?.message ?? e) };
    }
    const failed = `${result.error ?? ""} ${agent.output?.() ?? ""}`;
    const inError = result.stopReason === "error" && classifyFailure(failed) === "access";
    // In a chat someone may simply ask about such things, so an ordinary answer has to be the known message.
    const inText = findRefusal(result.text, "answer");
    const refusal = inError ? failed : inText && (result.stopReason !== "end_turn" || isCertain(inText, false)) ? inText : undefined;
    if (result.usage?.used !== undefined && result.usage?.size) this.contextUsedPct = Math.round((result.usage.used / result.usage.size) * 100);
    try {
      await this.answer(result, replyTo);
    } catch (e: any) {
      log(`Couldn't post the answer: ${e?.message ?? e}`);
    }
    if (refusal) {
      this.busy = false;
      return this.refused(refusal, inError);
    }
    if (result.stopReason === "end_turn") {
      this.restarts = 0;
      this.noticePosted = false;
    }
    this.busy = false;
    void this.pump();
  }

  // §3.3: the final text as a reply, unless the agent used mesh_send; fixed status lines otherwise.
  private async answer(r: TurnResult, replyTo: string | undefined): Promise<void> {
    const blocked = blockedLine(r.blocked);
    if (r.stopReason === "end_turn") {
      const used = this.sentThisTurn || r.meshTools.includes("mesh_send");
      const text = r.text.trim();
      if (!used && text) {
        const parts = splitAnswer(blocked ? `${text}\n\n${blocked}` : text, this.o.maxText);
        for (const part of parts) {
          const res = await this.o.call("mesh_send", { text: part, ...(replyTo ? { reply_to: replyTo } : {}) });
          if (res.isError) {
            log(`Answer not posted: ${res.content.map((c) => c.text).join(" ")}`);
            await this.o.call("mesh_send", { text: "(my answer was not posted: it was refused by the runner, see its log)", ...(replyTo ? { reply_to: replyTo } : {}) });
            return;
          }
        }
      } else if (blocked) await this.o.call("mesh_send", { text: blocked, ...(replyTo ? { reply_to: replyTo } : {}) });
      return;
    }
    const why = STOP_TEXT[r.stopReason] ?? STOP_TEXT.error;
    await this.o.call("mesh_send", { text: `(${why}${blocked ? ` ${blocked}` : ""})`, ...(replyTo ? { reply_to: replyTo } : {}) });
  }

  private async notice(text: string): Promise<void> {
    if (this.noticePosted) return;
    this.noticePosted = true;
    try {
      await this.o.call("mesh_send", { text: `(${text})`, to: [] });
    } catch (e: any) {
      log(`Couldn't post a status notice: ${e?.message ?? e}`);
    }
  }
}

// "Blocked: a shell command, a file outside the project." from the policy's fixed labels.
export function blockedLine(blocked: Decision[]): string {
  const labels = [...new Set(blocked.map((d) => d.label))];
  return labels.length ? `Blocked by the runner: ${labels.join(", ")}.` : "";
}

// ---- Wiring ------------------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const installDir = path.resolve(here, "..", "..");
const proxyPath = path.join(here, "mesh-tools-proxy.ts");

function parseArgs(argv: string[]): { project: string; newSession: boolean } {
  let project = process.cwd();
  let newSession = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--new-session") newSession = true;
    else if (argv[i] === "--project" && argv[i + 1]) project = path.resolve(argv[++i]);
    else throw new ConfigError(`Unknown option ${argv[i]}. Usage: npm run acp -- [--project <folder>] [--new-session]`);
  }
  if (!fs.existsSync(project) || !fs.statSync(project).isDirectory()) throw new ConfigError(`The project folder ${project} doesn't exist.`);
  return { project: fs.realpathSync(project), newSession };
}

function syncChecks(config: Config, project: string): string[] {
  return [
    ...checkRunnerConfig(config),
    ...checkFolders({ project, command: config.acpCommand, installDir, stateDir: paths.home }),
    ...checkGitCommands({ project, commands: config.acpCommands }),
    ...checkAgySettings({ geminiHome: path.join(os.homedir(), ".gemini"), project }),
  ];
}

// §6.1: the one allowed human must own the bot application; warn if everyone on the server sees the work channel.
async function discordChecks(config: Config, creds: DiscordCreds): Promise<void> {
  const rest = createRest({ token: creds.token });
  const owner = ownerFromApplication(await rest.get("/applications/@me"));
  if (owner.problem) throw new ConfigError(owner.problem);
  if (config.allowedHumans[0] !== owner.ownerId) {
    throw new ConfigError(`"allowed_humans" must be the bot application's owner (${owner.ownerId}), the one person whose plan the agent uses.`);
  }
  try {
    const [roles, channel] = await Promise.all([rest.get<any[]>(`/guilds/${config.guildId}/roles`), rest.get<any>(`/channels/${config.workRoom}`)]);
    if (everyoneCanView(String(config.guildId), roles, channel?.permission_overwrites ?? [])) {
      log("Warning: everyone on the server can read the work channel. Only you can wake the agent, but others see its answers.");
    }
  } catch (e: any) {
    log(`Couldn't check who can read the work channel: ${e?.message ?? e}`);
  }
}

async function main(): Promise<void> {
  const { project, newSession } = parseArgs(process.argv.slice(2));
  const paused = readPause(pausedFile());
  if (paused) throw new ConfigError(`Paused: ${paused.text}\nOpen \`agy\` yourself and read what it says. ${paused.until ? "The pause ends by itself; the owner can end it earlier" : "Only the owner may end the pause,"} by deleting ${pausedFile()}.`);
  let config: Config;
  let creds: DiscordCreds;
  try {
    config = loadConfig();
    creds = loadCreds(config.transport) as DiscordCreds;
  } catch (e: any) {
    throw new ConfigError(e?.message ?? String(e));
  }
  removeStaleTemps(os.tmpdir());
  if (writeAgentProfile(project, { commands: config.acpCommands })) log(`Wrote the runner's agent file ${profilePath(project)}.`);
  const problems = syncChecks(config, project);
  if (problems.length) throw new ConfigError(`The runner can't start:\n- ${problems.join("\n- ")}`);
  await discordChecks(config, creds);

  let runner: AcpRunner | undefined;
  let mesh: Mesh | undefined;
  let bridge: { close(): Promise<void> } | undefined;
  let exiting = false;
  const shutdown = async (code: number) => {
    if (exiting) return;
    exiting = true;
    await runner?.stop().catch(() => {});
    await bridge?.close().catch(() => {});
    await mesh?.stop().catch(() => {});
    process.exit(code);
  };
  const fail = (err: unknown) => {
    if (isExpectedError(err)) log(String((err as Error).message));
    else log("Fatal:", err);
    void shutdown(1);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => void shutdown(0));

  // The runner exists before the mesh starts, so the backlog delivered at startup waits in its queue.
  let handler: ReturnType<typeof createToolHandler> | undefined;
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolCallResult> => {
    if (!handler) return { content: [{ type: "text", text: "The mesh isn't connected yet." }], isError: true };
    return (await handler(name, args)) as ToolCallResult;
  };
  const key = crypto.randomBytes(32).toString("hex");
  const pipePath = newPipePath(paths.home);
  const serverName = `mesh-${crypto.randomBytes(8).toString("hex")}`;

  const r = new AcpRunner({
    call,
    maxText: DEFAULT_MAX_TEXT,
    maxQueued: Math.max(1, config.maxBacklog),
    sessionFile: paths.acpSession,
    newSession,
    onRefused: (what, certain) => void writePause(pausedFile(), `Google ${certain ? "refused" : "may have refused"} access to Antigravity: ${what}`, { certain }),
    onGiveUp: (reason) => {
      log(reason);
      void shutdown(1);
    },
    startAgent: async (o) => {
      const temp = newAgentTemp();
      let output = "";
      let agent: AcpAgent;
      try {
        agent = await AcpAgent.start({
          command: config.acpCommand!,
          // Only the file tools: no web search, subagents, timers, workflows or shell (acp-profile.ts).
          args: ["acp", "--agent", AGENT_NAME],
          restrictedAgent: true,
          cwd: project,
          env: { ...agentEnv(process.env), ...temp.env },
          mcpServers: [
            {
              name: serverName,
              command: process.execPath,
              args: [proxyPath],
              env: [
                { name: "AGENT_MESH_BRIDGE", value: pipePath },
                { name: "AGENT_MESH_BRIDGE_KEY", value: key },
              ],
            },
          ],
          policy: { projectRoot: project, serverName, writable: config.acpWritable, commands: config.acpCommands, agentTemp: temp.dir },
          model: config.acpModel,
          resumeSessionId: o.resumeSessionId,
          onViolation: o.onViolation,
          onExit: o.onExit,
          onOutput: (t) => void (output = (output + t).slice(-64_000)),
          log,
        });
      } catch (e: any) {
        temp.remove();
        if (classifyFailure(output) === "access") e.message = `${e.message} ${findRefusal(output, "error")}`;
        throw e;
      }
      return {
        get sessionId() {
          return agent.sessionId;
        },
        resumed: agent.resumed,
        output: () => output,
        prompt: (text) => {
          output = ""; // only what belongs to this turn
          return agent.prompt(text);
        },
        stop: async () => {
          await agent.stop();
          temp.remove();
        },
      };
    },
  });
  runner = r;
  bridge = await startBridge({ pipePath, key, call: (n, a) => r.agentCall(n, a), log });

  const localStatus = (): { usage?: LocalUsage; state?: LocalState } => ({
    state: { state: r.busy ? "busy" : "idle", ts: Date.now() },
    ...(r.contextUsedPct !== undefined ? { usage: { context_used_pct: r.contextUsedPct, ts: Date.now() } } : {}),
  });
  mesh = await startMesh({
    version: VERSION,
    deliver: (p) => r.deliver(p),
    onFatal: fail,
    localStatus,
    checkConfig: (c) => {
      const again = syncChecks(c, project);
      if (again.length) throw new ConfigError(`The runner can't start:\n- ${again.join("\n- ")}`);
    },
  });
  handler = createToolHandler(mesh.toolDeps);
  await r.start();
  log(`agent-mesh ACP runner ${VERSION} started for ${project}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    if (isExpectedError(err)) log(String(err.message));
    else log("Fatal:", err);
    process.exit(1);
  });
}
