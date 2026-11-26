// Discord transport (docs/discord.md §5): gateway, task threads, heartbeats with backfill, catch-up
// after a restart or re-identify, history. Parsing and rendering are pure functions in discord-codec.ts;
// this file does the network part. discord.js is reached through a small structural type (DjsClient),
// so the tests can drive the transport with a fake client.
import { Client, GatewayIntentBits } from "discord.js";
import { byIdAscending, CursorStore, isNewer, newestId, snowflakeTime } from "./discord-cursors.ts";
import {
  ChannelType,
  DEFAULT_MAX_TEXT,
  extraPermissions,
  formatHistoryLine,
  inviteUrl,
  MessageType,
  missingPermissions,
  parseDiscordMessage,
  renderDiscord,
  renderHeartbeatDiscord,
  type ParseContext,
  type RawDiscordMessage,
  type RawEmbed,
} from "./discord-codec.ts";
import { log, logDebug } from "./log.ts";
import type { SendRequest } from "./outgoing.ts";
import { paths, type Config, type DiscordCreds } from "./state.ts";
import type { Heartbeat } from "./status.ts";
import { isUserId, type Transport, type TransportHandlers } from "./transport.ts";

export class FatalDiscordError extends Error {}

export const DISCORD_MAX_TEXT = DEFAULT_MAX_TEXT;
export const CATCHUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const CATCHUP_MAX_PER_CHANNEL = 100;
export const STATUS_BACKFILL = 100;
export const THREAD_AUTO_ARCHIVE_MINUTES = 10080; // 7 days
const ARCHIVED_THREAD_PAGES = 10;

// §5.1: no DMs, no members, no presence. Message Content is privileged (developer portal).
// No send path can ping by accident (F9): every send sets its own allowedMentions on top of this.
export const CLIENT_OPTIONS = {
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  allowedMentions: { parse: [] as never[], repliedUser: false },
};

// Discord API error codes we act on.
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_GUILD = 10004;
const UNKNOWN_MESSAGE = 10008;
const MISSING_ACCESS = 50001;
const MISSING_PERMISSIONS = 50013;
const THREAD_ALREADY_EXISTS = 160004;

// ---- The part of discord.js this transport uses -------------------------------------------------
export type DjsCollection<T> = { values(): IterableIterator<T> };

export type DjsMessage = {
  id: string;
  guildId: string | null;
  channelId: string;
  channel?: { type: number; parentId?: string | null } | null;
  type: number;
  webhookId?: string | null;
  applicationId?: string | null;
  interactionMetadata?: unknown;
  interaction?: unknown;
  author: { id: string; bot?: boolean; system?: boolean | null; username?: string; globalName?: string | null };
  member?: { displayName?: string } | null;
  content: string;
  embeds?: readonly { data?: unknown }[];
  mentions?: { users?: { keys(): IterableIterator<string> }; roles?: { keys(): IterableIterator<string> } };
  flags?: { bitfield: number } | null;
  reference?: { type?: number; messageId?: string } | null;
  createdTimestamp: number;
};

export type DjsMember = { roles: { botRole?: { id: string } | null } };

export type DjsChannel = {
  id: string;
  type: number;
  guildId: string;
  name?: string;
  parentId?: string | null;
  locked?: boolean | null;
  lastMessageId?: string | null;
  archiveTimestamp?: number | null;
  messages: { fetch(arg: any): Promise<any> };
  send(options: Record<string, unknown>): Promise<{ id: string }>;
  permissionsFor(member: DjsMember): { bitfield: bigint } | null;
  threads?: {
    create(options: { startMessage: string; name: string; autoArchiveDuration: number }): Promise<DjsChannel>;
    fetchActive(): Promise<{ threads: DjsCollection<DjsChannel> }>;
    fetchArchived(options: { type: "public"; limit: number; before?: Date }): Promise<{ threads: DjsCollection<DjsChannel>; hasMore?: boolean }>;
  };
};

export type DjsGuild = {
  id: string;
  members: { fetchMe(): Promise<DjsMember> };
  channels: { fetch(id: string): Promise<DjsChannel | null> };
};

export type DjsClient = {
  user: { id: string; username: string } | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
  login(token: string): Promise<unknown>;
  destroy(): unknown;
  guilds: { fetch(id: string): Promise<DjsGuild> };
  channels: { fetch(id: string): Promise<DjsChannel | null> };
  rest?: { on(event: string, listener: (...args: any[]) => void): unknown };
};

export type DiscordDeps = {
  createClient?: (options: typeof CLIENT_OPTIONS) => DjsClient;
  cursorFile?: string;
  now?: () => number;
};

const realClient = (options: typeof CLIENT_OPTIONS): DjsClient => new Client(options) as unknown as DjsClient;

// ---- Pure helpers -------------------------------------------------------------------------------

// discord.js Message → the codec's plain shape (§5.2). Everything the receive rules look at comes from here.
export function toRawDiscordMessage(m: DjsMessage): RawDiscordMessage {
  return {
    id: m.id,
    guildId: m.guildId ?? null,
    channelId: m.channelId,
    channel: { type: Number(m.channel?.type ?? -1), parentId: m.channel?.parentId ?? null },
    type: m.type,
    webhookId: m.webhookId ?? null,
    applicationId: m.applicationId ?? null,
    interactionMetadata: m.interactionMetadata ?? m.interaction ?? null,
    author: { id: m.author.id, bot: Boolean(m.author.bot), system: Boolean(m.author.system), username: m.author.username ?? "" },
    content: typeof m.content === "string" ? m.content : "",
    embeds: (m.embeds ?? []).map(toRawEmbed),
    mentions: { users: [...(m.mentions?.users?.keys() ?? [])], roles: [...(m.mentions?.roles?.keys() ?? [])] },
    flags: Number(m.flags?.bitfield ?? 0),
    reference: m.reference ? { type: m.reference.type ?? 0, messageId: m.reference.messageId } : null,
    createdTimestamp: m.createdTimestamp,
  };
}

// discord.js wraps received embeds in an Embed class whose raw API object is `.data`.
function toRawEmbed(e: { data?: unknown }): RawEmbed {
  const d = (e?.data ?? e ?? {}) as Record<string, any>;
  return {
    type: String(d.type ?? ""),
    footer: typeof d.footer?.text === "string" ? { text: d.footer.text } : null,
    description: typeof d.description === "string" ? d.description : null,
    provider: d.provider ?? undefined,
    video: d.video ?? undefined,
    url: d.url ?? null,
  };
}

// The task thread's name: the root message's first line, at most 100 characters (§5.4).
export function threadName(content: string, rootId: string): string {
  const first = (content ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  let name = first.slice(0, 100);
  if (/[\uD800-\uDBFF]$/.test(name)) name = name.slice(0, -1); // never cut a surrogate pair in half
  return name || `task ${rootId}`;
}

const TOKEN_FIX = "Reset the token in the Discord developer portal (Bot → Reset Token) and run `npm run setup` again.";
const INTENT_FIX =
  "Turn on the Message Content intent: Discord developer portal → your application → Bot → Privileged Gateway Intents → Message Content Intent, then restart the agent.";

// A login or gateway problem that stops the bot, or null (§5.8).
export function fatalReason(e: { code?: unknown; status?: unknown; message?: unknown } | undefined, closeCode?: number): string | null {
  const msg = String(e?.message ?? "");
  if (closeCode === 4004 || e?.code === "TokenInvalid" || e?.status === 401 || /authentication failed|invalid token/i.test(msg)) {
    return `Discord rejected the bot token (invalid or reset). ${TOKEN_FIX}`;
  }
  if (closeCode === 4014 || e?.code === "DisallowedIntents" || /disallowed intents/i.test(msg)) {
    return `Discord refused the connection because the Message Content intent is not enabled for this bot. ${INTENT_FIX}`;
  }
  if (closeCode !== undefined) return `Discord closed the gateway connection for good (close code ${closeCode}).`;
  return null;
}

// config.json and creds.json values only the Discord transport needs (§7.1).
export function checkDiscordSettings(creds: DiscordCreds, config: Config): string | null {
  const id = isUserId.discord;
  if (!config.guildId || !id(config.guildId)) return 'config.json: "guild_id" must be the Discord server ID (17-20 digits).';
  if (!id(config.workRoom)) return 'config.json: "work_room" must be a Discord channel ID (17-20 digits).';
  if (config.statusRoom !== undefined && !id(config.statusRoom)) return 'config.json: "status_room" must be a Discord channel ID (17-20 digits).';
  if (typeof creds.token !== "string" || !creds.token) return "creds.json has no Discord bot token. Run `npm run setup` again.";
  if (typeof creds.applicationId !== "string" || !id(creds.applicationId)) return 'creds.json: "applicationId" is missing or invalid. Run `npm run setup` again.';
  if (typeof creds.userId !== "string" || !id(creds.userId)) return 'creds.json: "userId" is missing or invalid. Run `npm run setup` again.';
  return null;
}

const apiCode = (e: any): number | undefined => (typeof e?.code === "number" ? e.code : undefined);
const errText = (e: any): string => String(e?.message ?? e);

async function fetchMany(channel: DjsChannel, opts: { limit: number; after?: string }): Promise<DjsMessage[]> {
  const res = (await channel.messages.fetch(opts)) as DjsCollection<DjsMessage>;
  return [...res.values()].sort(byIdAscending);
}

// ---- The transport ------------------------------------------------------------------------------

// Logs in and checks everything before any event is handled (§5.8); call start() once the handlers are ready.
export async function createDiscordTransport(
  creds: DiscordCreds,
  config: Config,
  onFatal: (err: Error) => void,
  deps: DiscordDeps = {},
): Promise<Transport> {
  const problem = checkDiscordSettings(creds, config);
  if (problem) throw new FatalDiscordError(problem);
  const guildId = config.guildId!;
  const now = deps.now ?? Date.now;
  const cursors = new CursorStore(deps.cursorFile ?? paths.discordCursors, now);
  const allowedAgents = new Set(config.allowedAgents);
  const allowedHumans = new Set(config.allowedHumans);
  const invite =
    `Invite the bot with ${inviteUrl(creds.applicationId, { sharedServer: false })} ` +
    "(on a shared server use permissions=0 and grant the permissions on the mesh channels only, see SETUP.md).";

  const client = (deps.createClient ?? realClient)(CLIENT_OPTIONS);

  let handlers: TransportHandlers | undefined;
  let live = false; // false until start() has caught up; gateway messages wait in `queued` until then
  const queued: DjsMessage[] = [];
  let ready = false; // set once all start checks passed
  let stopped = false;
  let reported = false;
  let closeCode: number | undefined;
  let readyCount = 0;

  // discord.js returns a promise here; a failure while shutting down doesn't matter.
  const destroyClient = () => {
    try {
      Promise.resolve(client.destroy()).catch(() => {});
    } catch {}
  };
  const fatal = (reason: string) => {
    if (reported || stopped) return;
    reported = true;
    onFatal(new FatalDiscordError(reason));
  };
  // A REST 401 at any time means the token was reset (§5.8).
  const checkToken = (e: unknown) => {
    if ((e as any)?.status === 401) fatal(fatalReason({ status: 401 })!);
  };

  // Handlers go on before login, so nothing that arrives during the start checks is lost.
  client.on("messageCreate", (m: DjsMessage) => {
    if (live) handleLive(m);
    else queued.push(m);
  });
  // messageUpdate is deliberately not handled (§5.1): edits and link unfurls never wake anyone.
  // Backstop (review L1): that discord.js emits shardReady again after a re-identify is unverified, so a catch-up
  // also runs after every reconnect, whether it ends in READY or RESUMED. Catch-up is idempotent (cursors, `seen`).
  let reconnecting = false;
  client.on("shardReconnecting", () => {
    reconnecting = true;
  });
  client.on("shardReady", () => {
    readyCount++;
    const afterReconnect = reconnecting;
    reconnecting = false;
    // The first READY belongs to the login. Every later one is a fresh IDENTIFY: Discord replays nothing.
    if ((readyCount > 1 || afterReconnect) && handlers) void runCatchUp(readyCount > 1 ? "re-identify" : "reconnect");
  });
  client.on("shardResume", () => {
    logDebug("Discord gateway resumed; missed events are replayed");
    const afterReconnect = reconnecting;
    reconnecting = false;
    if (afterReconnect && handlers) void runCatchUp("reconnect");
  });
  // discord.js only emits this for close codes it won't recover from (4004, 4014, ...).
  client.on("shardDisconnect", (ev: { code?: number }) => {
    if (stopped) return;
    if (!ready) closeCode = ev?.code;
    else fatal(fatalReason(undefined, ev?.code)!);
  });
  client.on("error", (e: unknown) => log("Discord client error:", errText(e)));
  client.on("warn", (w: unknown) => log("Discord warning:", w));
  let rateLimits = 0;
  client.rest?.on("rateLimited", (info: any) => {
    rateLimits++;
    if (rateLimits === 1 || rateLimits % 10 === 0) log(`Discord rate limit hit (${rateLimits} so far): ${info?.route ?? info?.url ?? ""} retry in ${info?.retryAfter ?? info?.timeToReset ?? "?"} ms`);
  });

  let me: string;
  let username: string;
  let member: DjsMember;
  let work: DjsChannel;
  let status: DjsChannel | undefined;
  try {
    try {
      await client.login(creds.token);
    } catch (e: any) {
      throw new FatalDiscordError(fatalReason(e, closeCode) ?? `Can't connect to Discord: ${errText(e)}`);
    }
    if (closeCode !== undefined) throw new FatalDiscordError(fatalReason(undefined, closeCode)!);
    if (!client.user) throw new FatalDiscordError("Logged in to Discord, but got no bot user.");
    me = client.user.id;
    username = client.user.username;
    if (me !== creds.userId) {
      throw new FatalDiscordError(`The token belongs to bot ${me}, but creds.json says ${creds.userId}. Run \`npm run setup\` again.`);
    }

    let guild: DjsGuild;
    try {
      guild = await client.guilds.fetch(guildId);
    } catch (e) {
      throw new FatalDiscordError(`The bot is not in the Discord server ${guildId} (${errText(e)}). ${invite}`);
    }
    member = await guild.members.fetchMe();

    const ownChannel = async (id: string, key: string): Promise<DjsChannel> => {
      let ch: DjsChannel | null = null;
      try {
        ch = await guild.channels.fetch(id);
      } catch (e) {
        throw new FatalDiscordError(`The bot can't see the ${key} channel ${id} in server ${guildId} (${errText(e)}). ${invite}`);
      }
      if (!ch || ch.guildId !== guildId) throw new FatalDiscordError(`The ${key} channel ${id} is not in server ${guildId}. Check config.json.`);
      if (ch.type !== ChannelType.GuildText) throw new FatalDiscordError(`The ${key} channel ${id} must be a text channel (type ${ch.type}).`);
      const effective = ch.permissionsFor(member)?.bitfield ?? 0n;
      const missing = missingPermissions(effective);
      if (missing.length) throw new FatalDiscordError(`The bot lacks ${missing.join(", ")} in the ${key} channel ${id}. ${invite}`);
      const extra = extraPermissions(effective);
      if (extra.length) log(`Warning: the bot has ${extra.join(", ")} in the ${key} channel ${id}; it needs none of these (docs/discord.md §6.2).`);
      return ch;
    };
    work = await ownChannel(config.workRoom, "work_room");
    status = config.statusRoom ? await ownChannel(config.statusRoom, "status_room") : undefined;
    if (closeCode !== undefined) throw new FatalDiscordError(fatalReason(undefined, closeCode)!);
    ready = true;
  } catch (e) {
    stopped = true;
    destroyClient();
    throw e instanceof FatalDiscordError ? e : new FatalDiscordError(`Discord start check failed: ${errText(e)}`);
  }

  const parseCtx: ParseContext = {
    guildId,
    workChannelId: work.id,
    statusChannelId: status?.id,
    me,
    myUsername: username,
    myRoleId: member.roles.botRole?.id ?? undefined,
    allowedAgents,
  };
  const trusted = (id: string) => id === me || allowedAgents.has(id) || allowedHumans.has(id);

  // Who sent the messages we delivered, so a reply can decide whether to ping (repliedUser).
  const authors = new Map<string, string>();

  // Where a message counts for the cursors: the work channel (undefined) or one of its public threads.
  function cursorSlot(raw: RawDiscordMessage): { threadId?: string } | null {
    if (raw.guildId !== guildId) return null;
    if (raw.channelId === work.id) return {};
    if (raw.channel.type === ChannelType.PublicThread && raw.channel.parentId === work.id) return { threadId: raw.channelId };
    return null;
  }

  // One path for live messages, catch-up and backfill: the codec decides (§5.2), then the shared pipeline.
  function processRaw(raw: RawDiscordMessage): void {
    const slot = cursorSlot(raw);
    const r = parseDiscordMessage(raw, parseCtx);
    if (r.kind === "drop") logDebug(`Discord ${raw.id} in ${raw.channelId}: dropped (${r.reason})`);
    else if (r.kind === "heartbeat") handlers!.onHeartbeat(r.hb, r.sender, r.receivedAt);
    else {
      authors.set(raw.id, raw.author.id);
      if (authors.size > 500) authors.delete(authors.keys().next().value!);
      const delivery = handlers!.onMessage(r.ev);
      // On its way to Claude: the cursors only pass it once it was delivered (review L3).
      if (slot && delivery instanceof Promise) {
        cursors.hold(raw.id);
        void delivery.then((ok) => {
          if (ok) cursors.release(slot.threadId, raw.id);
          else log(`Discord ${raw.id} was not delivered to Claude; the next catch-up after a restart reads it again.`);
        });
        return;
      }
    }
    if (slot) cursors.advance(slot.threadId, raw.id);
  }

  function handleLive(m: DjsMessage): void {
    try {
      processRaw(toRawDiscordMessage(m));
    } catch (e) {
      log(`Discord message ${m?.id} failed:`, errText(e));
    }
  }

  // Public threads of the work channel: all active ones, and archived ones archived after `since` (ms).
  async function listThreads(since: number): Promise<DjsChannel[]> {
    const out = new Map<string, DjsChannel>();
    const add = (t: DjsChannel) => {
      if (t.type === ChannelType.PublicThread && t.parentId === work.id) out.set(t.id, t);
    };
    for (const t of (await work.threads!.fetchActive()).threads.values()) add(t);
    let before: Date | undefined;
    for (let page = 0; page < ARCHIVED_THREAD_PAGES; page++) {
      const res = await work.threads!.fetchArchived({ type: "public", limit: 100, ...(before ? { before } : {}) });
      const threads = [...res.threads.values()];
      let oldest = Infinity;
      for (const t of threads) {
        const at = t.archiveTimestamp ?? 0;
        oldest = Math.min(oldest, at);
        if (at > since) add(t);
      }
      if (!res.hasMore || !threads.length || oldest <= since) break;
      before = new Date(oldest);
    }
    return [...out.values()];
  }

  // Up to 100 messages after `after`, or "too many" with the channel's newest message ID.
  async function newMessages(channel: DjsChannel, after: string): Promise<{ messages: DjsMessage[] } | { tooMany: true; newest: string }> {
    const batch = await fetchMany(channel, { after, limit: CATCHUP_MAX_PER_CHANNEL });
    if (batch.length < CATCHUP_MAX_PER_CHANNEL) return { messages: batch };
    const last = batch[batch.length - 1].id;
    const more = await fetchMany(channel, { after: last, limit: 1 });
    if (!more.length) return { messages: batch };
    const latest = await fetchMany(channel, { limit: 1 });
    return { tooMany: true, newest: newestId(latest[0]?.id, more[0].id)! };
  }

  // §5.6: the gateway doesn't replay what was missed before a fresh IDENTIFY, so read it from the channels.
  async function catchUp(reason: string): Promise<void> {
    const saved = cursors.load();
    if (!saved) {
      // First start or deleted file: remember where we are, deliver nothing (a new agent never redoes old tasks).
      let high: string | undefined = (await fetchMany(work, { limit: 1 }))[0]?.id;
      for (const t of await listThreads(0)) high = newestId(high, t.lastMessageId ?? undefined);
      cursors.reset(high);
      log(`No Discord cursor file yet: starting after message ${high ?? "(none)"}; older messages are not delivered.`);
      return;
    }

    const base = saved.high ?? "0";
    const sources: { channel: DjsChannel; after: string; threadId?: string; label: string }[] = [
      { channel: work, after: base, label: `the work channel ${work.id}` },
    ];
    for (const t of await listThreads(saved.high ? snowflakeTime(saved.high) : 0)) {
      const after = saved.threads[t.id] ?? base; // a thread created while offline starts at the high-water mark (N2)
      if (t.lastMessageId && !isNewer(t.lastMessageId, after)) continue;
      sources.push({ channel: t, after, threadId: t.id, label: `thread ${t.id}${t.name ? ` "${t.name}"` : ""}` });
    }

    const pending: DjsMessage[] = [];
    for (const s of sources) {
      const res = await newMessages(s.channel, s.after);
      if ("tooMany" in res) {
        log(
          `Catch-up (${reason}): more than ${CATCHUP_MAX_PER_CHANNEL} new messages in ${s.label}; none delivered. ` +
            `Read them with mesh_history${s.threadId ? ` task_id=${s.threadId}` : ""}.`,
        );
        cursors.advance(s.threadId, res.newest);
        continue;
      }
      pending.push(...res.messages);
    }

    pending.sort(byIdAscending);
    const cutoff = now() - CATCHUP_MAX_AGE_MS;
    let delivered = 0;
    let old = 0;
    for (const m of pending) {
      const raw = toRawDiscordMessage(m);
      if (raw.createdTimestamp < cutoff) {
        old++;
        const slot = cursorSlot(raw);
        if (slot) cursors.advance(slot.threadId, raw.id);
        continue;
      }
      processRaw(raw);
      delivered++;
    }
    if (old) log(`Catch-up (${reason}): skipped ${old} message(s) older than 24 h.`);
    logDebug(`Catch-up (${reason}): ${delivered} message(s) from ${sources.length} channel(s) went through the wake rules.`);
  }

  let running: Promise<void> | undefined;
  let again = false;
  function runCatchUp(reason: string): Promise<void> {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await catchUp(reason);
        } catch (e) {
          checkToken(e);
          log(`Catch-up (${reason}) failed:`, errText(e));
        }
      } while (again && !stopped);
    })().finally(() => {
      running = undefined;
    });
    return running;
  }

  // §5.5: the last 100 status messages, with their own timestamps, so old heartbeats count as old.
  async function backfillHeartbeats(): Promise<void> {
    if (!status) return;
    try {
      for (const m of await fetchMany(status, { limit: STATUS_BACKFILL })) processRaw(toRawDiscordMessage(m));
    } catch (e) {
      checkToken(e);
      log("Heartbeat backfill failed:", errText(e));
    }
  }

  async function start(h: TransportHandlers): Promise<void> {
    handlers = h;
    await backfillHeartbeats();
    await runCatchUp("start");
    live = true;
    for (const m of queued.splice(0)) handleLive(m);
    log(`Connected to Discord as ${username} (${me}), server ${guildId}, work channel ${work.id}`);
  }

  function stop(): void {
    stopped = true;
    live = false;
    destroyClient();
  }

  async function fetchChannelOrNull(id: string): Promise<DjsChannel | null> {
    try {
      return await client.channels.fetch(id);
    } catch (e) {
      const code = apiCode(e);
      if (code === UNKNOWN_CHANNEL || code === MISSING_ACCESS) return null;
      throw e;
    }
  }

  async function fetchMessageOrNull(channel: DjsChannel, id: string): Promise<DjsMessage | null> {
    try {
      return (await channel.messages.fetch(id)) as DjsMessage;
    } catch (e) {
      if (apiCode(e) === UNKNOWN_MESSAGE) return null;
      throw e;
    }
  }

  // Only a public thread of the work channel, in our server (F3).
  function checkThread(ch: DjsChannel, taskId: string): DjsChannel {
    if (ch.type === ChannelType.PrivateThread) throw new Error(`task_id ${taskId} is a private thread; tasks only run in public threads of the work channel.`);
    if (ch.type !== ChannelType.PublicThread || ch.parentId !== work.id || ch.guildId !== guildId) {
      throw new Error(`task_id ${taskId} is not a task thread of the work channel.`);
    }
    return ch;
  }

  // task_id → its thread (§5.4). `create` starts the thread from the root message if there is none yet;
  // without it (history), a root without a thread comes back as `root`.
  async function resolveTask(taskId: string, create: boolean): Promise<{ thread: DjsChannel } | { root: DjsMessage }> {
    if (!isUserId.discord(taskId)) throw new Error(`task_id ${taskId} is not a Discord message or thread ID.`);
    const existing = await fetchChannelOrNull(taskId);
    if (existing) return { thread: checkThread(existing, taskId) };

    const root = await fetchMessageOrNull(work, taskId);
    if (!root) throw new Error(`task_id ${taskId} is neither a task thread of the work channel nor a message in it.`);
    if (!trusted(root.author.id)) {
      throw new Error(`task_id ${taskId} is a message from ${root.author.id}, who is not on the allowlists. Task threads only start from messages by allowlisted users or this bot.`);
    }
    if (!create) return { root };
    try {
      const thread = await work.threads!.create({ startMessage: taskId, name: threadName(root.content, taskId), autoArchiveDuration: THREAD_AUTO_ARCHIVE_MINUTES });
      log(`Started task thread ${thread.id}`);
      return { thread: checkThread(thread, taskId) };
    } catch (e) {
      if (apiCode(e) !== THREAD_ALREADY_EXISTS) throw e;
      // Someone else started it first: it has the same ID as the root message.
      const thread = await fetchChannelOrNull(taskId);
      if (!thread) throw e;
      return { thread: checkThread(thread, taskId) };
    }
  }

  // A missing permission names the permission (§5.8).
  function explainSendError(e: unknown, target: DjsChannel): unknown {
    checkToken(e);
    if (apiCode(e) !== MISSING_PERMISSIONS) return e;
    let missing: string[] = [];
    try {
      missing = missingPermissions(target.permissionsFor(member)?.bitfield ?? 0n);
    } catch {}
    const where = target.id === work.id ? "the work channel" : `thread ${target.id}`;
    return new Error(`The bot lacks a permission in ${where}${missing.length ? `: ${missing.join(", ")}` : ""}. Ask a server admin to grant it.`);
  }

  async function send(req: SendRequest): Promise<string> {
    const r = renderDiscord(req, { maxText: DISCORD_MAX_TEXT, repliedSender: req.replyTo ? authors.get(req.replyTo) : undefined });
    if (!r.ok) throw new Error(r.error);
    let target = work;
    try {
      if (req.taskId) {
        const t = await resolveTask(req.taskId, true);
        if (!("thread" in t)) throw new Error(`task_id ${req.taskId} has no thread.`);
        target = t.thread;
        if (target.locked) throw new Error(`The task thread ${req.taskId} is locked; nobody can post in it.`);
      }
      const { content, embeds, allowedMentions, reply } = r.message;
      const sent = await target.send({ content, embeds, allowedMentions, ...(reply ? { reply } : {}) });
      return sent.id;
    } catch (e) {
      throw explainSendError(e, target);
    }
  }

  async function sendHeartbeat(hb: Heartbeat): Promise<void> {
    if (!status) throw new Error("No status channel configured.");
    try {
      await status.send(renderHeartbeatDiscord(hb));
    } catch (e) {
      throw explainSendError(e, status);
    }
  }

  async function history(opts: { taskId?: string; limit: number }): Promise<string> {
    let messages: DjsMessage[];
    try {
      if (!opts.taskId) messages = await fetchMany(work, { limit: opts.limit });
      else {
        const t = await resolveTask(opts.taskId, false);
        if ("root" in t) messages = [t.root];
        else {
          messages = await fetchMany(t.thread, { limit: opts.limit });
          // The root message lives in the work channel; show it first, like Matrix does.
          const root = await fetchMessageOrNull(work, t.thread.id);
          if (root) messages.unshift(root);
        }
      }
    } catch (e) {
      checkToken(e);
      throw e;
    }
    // Thread-created notices, starter-message stubs and pins carry no text worth showing.
    const lines = messages
      .filter((m) => m.type === MessageType.Default || m.type === MessageType.Reply)
      .map((m) =>
        formatHistoryLine(toRawDiscordMessage(m), {
          me,
          allowedAgents,
          allowedHumans,
          displayName: m.member?.displayName ?? m.author.globalName ?? m.author.username,
        }),
      );
    return lines.length ? lines.join("\n") : "(no messages)";
  }

  return { kind: "discord", me, workRoomId: work.id, maxText: DISCORD_MAX_TEXT, start, send, sendHeartbeat, history, stop };
}
