// The part of an agent-mesh agent that doesn't depend on which agent runs behind it (docs/antigravity.md §3.1):
// config, lock, transport, filter, pipeline, status heartbeats and the mesh tools. Two entry points use it:
// index.ts (Claude Code channel: delivers through an MCP notification) and acp-runner.ts (drives an ACP agent).
import type { FilterContext } from "./filter.ts";
import type { ChannelPayload } from "./format.ts";
import { log } from "./log.ts";
import { createDiscordTransport, FatalDiscordError } from "./discord.ts";
import { createMatrixTransport, FatalMatrixError } from "./matrix.ts";
import { Conversation, RateLimiter } from "./outgoing.ts";
import { createPipeline } from "./pipeline.ts";
import { startPublisher } from "./publisher.ts";
import { findToken, tokenRefusal } from "./secrets.ts";
import { acquireLock, credsSecret, loadConfig, loadCreds, paths, readJsonOrUndefined, type Config, type Creds } from "./state.ts";
import { acceptHeartbeat, buildHeartbeat, StatusCache, summarize, type Heartbeat, type LocalState, type LocalUsage } from "./status.ts";
import type { ToolDeps } from "./tools.ts";
import { openTransport, type Transport, type TransportFactories } from "./transport.ts";

// A problem in config.json or creds.json: stops the agent with a clear message (discord.md §3.2).
export class ConfigError extends Error {}

// Errors the user can act on, logged without a stack trace.
export const isExpectedError = (err: unknown): boolean =>
  err instanceof FatalMatrixError || err instanceof FatalDiscordError || err instanceof ConfigError;

export type MeshOptions = {
  version: string;
  // Hands a batch to the agent. Resolves once the agent has it; the Discord cursors wait for that (review L3).
  deliver(payload: ChannelPayload): Promise<void>;
  // The transport stopped for good (bad token, lost access, ...).
  onFatal(err: Error): void;
  // This agent's own usage and busy/idle state for its heartbeat. Default: the statusline/hook files.
  localStatus?: () => { usage?: LocalUsage; state?: LocalState };
  // Extra checks on the loaded config before anything connects; throw ConfigError to refuse.
  checkConfig?: (config: Config, creds: Creds) => void;
  // For tests: other transports.
  factories?: TransportFactories;
};

export type Mesh = {
  config: Config;
  creds: Creds;
  transport: Transport;
  conversation: Conversation;
  toolDeps: ToolDeps;
  // Delivers whatever the debouncers still hold (on shutdown).
  flushPending(): Promise<void>;
  // Stops heartbeats, posts "offline" (best effort, never longer than 2 s), stops the transport, releases the lock.
  stop(): Promise<void>;
};

const defaultLocalStatus = () => ({
  usage: readJsonOrUndefined<LocalUsage>(paths.usage),
  state: readJsonOrUndefined<LocalState>(paths.state),
});

export async function startMesh(opts: MeshOptions): Promise<Mesh> {
  let config: Config, creds: Creds;
  try {
    config = loadConfig();
    creds = loadCreds(config.transport);
  } catch (e: any) {
    throw new ConfigError(e?.message ?? String(e));
  }
  opts.checkConfig?.(config, creds);
  const releaseLock = acquireLock();

  let transport: Transport;
  try {
    transport = await openTransport(config, creds, opts.onFatal, opts.factories ?? { matrix: createMatrixTransport, discord: createDiscordTransport });
  } catch (e) {
    releaseLock();
    throw e;
  }
  const ctx: FilterContext = {
    kind: transport.kind,
    me: transport.me,
    workRoomId: transport.workRoomId,
    isLead: config.isLead,
    allowedAgents: new Set(config.allowedAgents),
    allowedHumans: new Set(config.allowedHumans),
    maxHops: config.maxHops,
  };
  const secret = credsSecret(creds);
  const conversation = new Conversation();
  const pipeline = createPipeline(
    ctx,
    {
      debounceMs: config.debounceMs,
      maxBacklog: config.maxBacklog,
      startedAt: Date.now(),
      onWake: (ev, human) => conversation.add(ev, human),
    },
    opts.deliver,
  );

  // Status (M3): heartbeats from the status room, ours built from the local status.
  const statusCache = new StatusCache();
  const intervalMs = config.heartbeatIntervalS * 1000;
  const localStatus = opts.localStatus ?? defaultLocalStatus;
  const buildOwn = () =>
    buildHeartbeat({
      me: transport.me,
      account: config.account,
      role: config.role,
      isLead: config.isLead,
      version: opts.version,
      ...localStatus(),
      currentTask: conversation.last?.taskId,
    });

  try {
    await transport.start({
      onMessage: (ev) => pipeline.handle(ev),
      // Same checks for every transport (discord.md §3.1). A server time in the future counts as now.
      onHeartbeat: (hb, sender, receivedAt) => {
        if (acceptHeartbeat(hb, sender, transport.me, ctx.allowedAgents)) statusCache.update(hb, Math.min(receivedAt, Date.now()));
      },
    });
  } catch (e) {
    transport.stop();
    releaseLock();
    throw e;
  }

  let sayGoodbye = async () => {};
  if (config.statusRoom) {
    const publish = async (hb: Heartbeat) => {
      const token = findToken(JSON.stringify(hb), secret);
      if (token) throw new Error(tokenRefusal(token));
      await transport.sendHeartbeat(hb);
      statusCache.update(hb);
    };
    const publisher = startPublisher({ build: buildOwn, publish, intervalMs });
    sayGoodbye = async () => {
      publisher.stop();
      await publisher.publishNow({ ...buildOwn(), state: "offline" });
    };
  } else {
    log("No status_room configured: heartbeats are off, and agent_status only shows this agent.");
  }

  const toolDeps: ToolDeps = {
    conversation,
    limiter: new RateLimiter(config.sendRatePerMin),
    transport,
    allowedRecipients: new Set([...config.allowedAgents, ...config.allowedHumans]),
    findToken: (text) => findToken(text, secret),
    status: () => {
      statusCache.update(buildOwn()); // our own entry is always current
      return summarize(statusCache.all(), Date.now(), intervalMs);
    },
  };

  let stopped = false;
  return {
    config,
    creds,
    transport,
    conversation,
    toolDeps,
    flushPending: pipeline.flushAll,
    async stop() {
      if (stopped) return;
      stopped = true;
      try {
        await Promise.race([sayGoodbye(), new Promise((r) => setTimeout(r, 2000))]);
        transport.stop();
      } catch {}
      releaseLock();
    },
  };
}
