// Discord REST helpers for `npm run setup` (docs/discord.md §7.2): a small fetch client and the pure
// checks on its answers. No discord.js; `fetch` and `sleep` are injected so tests never touch the network.
import { DANGEROUS_PERMISSIONS, DISCORD_PERMISSIONS, extraPermissions, missingPermissions } from "./discord-codec.ts";
import { isUserId } from "./transport.ts";

export const API_BASE = "https://discord.com/api/v10";

// ---- REST client --------------------------------------------------------------------------------
export class DiscordApiError extends Error {
  status: number;
  endpoint: string;
  constructor(status: number, endpoint: string, detail: string, method = "GET") {
    super(`Discord answered ${status} for ${method} ${endpoint}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.endpoint = endpoint;
  }
}

export type RestOptions = {
  token: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

const MAX_RETRY_WAIT_MS = 60_000;

// Setup reads, with one write: PATCH /applications/@me to switch the Message Content intent on.
// One retry after a 429, waiting `retry_after`. Error messages carry the endpoint and Discord's own
// message, never the token.
export function createRest(opts: RestOptions): { get<T = any>(endpoint: string): Promise<T>; patch<T = any>(endpoint: string, body: unknown): Promise<T> } {
  const doFetch = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  async function call<T>(method: "GET" | "PATCH", endpoint: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bot ${opts.token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) };
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(API_BASE + endpoint, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const answer: any = await res.json().catch(() => undefined);
      if (res.status === 429 && attempt === 0) {
        const seconds = Number(answer?.retry_after ?? res.headers.get("retry-after") ?? 1);
        await sleep(Math.min(Math.max(seconds, 0) * 1000, MAX_RETRY_WAIT_MS));
        continue;
      }
      if (!res.ok) throw new DiscordApiError(res.status, endpoint, typeof answer?.message === "string" ? answer.message : "", method);
      return answer as T;
    }
  }
  return { get: (endpoint) => call("GET", endpoint), patch: (endpoint, body) => call("PATCH", endpoint, body) };
}

export type Rest = ReturnType<typeof createRest>;

// ---- Bot and application ------------------------------------------------------------------------
export const GATEWAY_MESSAGE_CONTENT = 1 << 18;
export const GATEWAY_MESSAGE_CONTENT_LIMITED = 1 << 19;

// Verified bots get the plain flag, unverified ones the "limited" flag; either lets message text through.
export const messageContentIntentEnabled = (flags: number): boolean => ((flags & (GATEWAY_MESSAGE_CONTENT | GATEWAY_MESSAGE_CONTENT_LIMITED)) !== 0);

export type Person = { id: string; username: string };
export type BotInfo = { userId: string; username: string; applicationId: string; flags: number; intentOk: boolean; isPublic: boolean; owner?: Person };

// The person to propose for the human allowlist: the application's owner, or for a team the team's owner.
export function applicationOwner(app: any): Person | undefined {
  if (app?.team) {
    const id = app.team.owner_user_id;
    const user = (app.team.members ?? []).map((m: any) => m?.user).find((u: any) => u && String(u.id) === String(id));
    return id && user ? { id: String(id), username: String(user.username) } : undefined;
  }
  return app?.owner?.id ? { id: String(app.owner.id), username: String(app.owner.username) } : undefined;
}

// A 401 on /users/@me means the token is wrong or was reset.
export async function checkBot(rest: Rest): Promise<BotInfo> {
  let me: any;
  try {
    me = await rest.get("/users/@me");
  } catch (e) {
    if (e instanceof DiscordApiError && e.status === 401) throw new Error("The bot token is invalid or was reset. Copy a new one: Developer Portal → your application → Bot → Reset Token.");
    throw e;
  }
  const app: any = await rest.get("/applications/@me");
  const flags = Number(app.flags ?? 0);
  const owner = applicationOwner(app);
  return {
    userId: String(me.id),
    username: String(me.username),
    applicationId: String(app.id),
    flags,
    intentOk: messageContentIntentEnabled(flags),
    isPublic: app.bot_public === true,
    ...(owner ? { owner } : {}),
  };
}

export const INTENT_HELP =
  "The Message Content intent is off for this bot, so it would never see message text. Switch it on: Developer Portal → your application → Bot → Privileged Gateway Intents → Message Content Intent. Then run `npm run setup` again.";

// Discord lets a bot set only the *_LIMITED intent flag on its own application. Returns whether the
// intent is on afterwards (confirmed by reading the application again); a refused PATCH is not an error.
export async function ensureMessageContentIntent(rest: Rest, flags: number): Promise<boolean> {
  if (messageContentIntentEnabled(flags)) return true;
  try {
    await rest.patch("/applications/@me", { flags: flags | GATEWAY_MESSAGE_CONTENT_LIMITED });
    const app: any = await rest.get("/applications/@me");
    return messageContentIntentEnabled(Number(app.flags ?? 0));
  } catch (e) {
    if (e instanceof DiscordApiError) return false;
    throw e;
  }
}

// ---- Picking the server and the channels --------------------------------------------------------
export type Guild = { id: string; name: string };
export type NamedChannel = { id: string; name: string };

export async function fetchGuilds(rest: Rest): Promise<Guild[]> {
  return (await rest.get<any[]>("/users/@me/guilds")).map((g) => ({ id: String(g.id), name: String(g.name) }));
}

// Waits until the bot is in at least one server. `again` asks the user to retry; false gives up.
export async function waitForGuilds(rest: Rest, again: () => Promise<boolean>): Promise<Guild[] | undefined> {
  for (;;) {
    const guilds = await fetchGuilds(rest);
    if (guilds.length) return guilds;
    if (!(await again())) return undefined;
  }
}

// Plain text channels (type 0), in the order of the server's channel list.
export function textChannels(channels: { id: string; type: number; name?: string; position?: number }[]): NamedChannel[] {
  return channels
    .filter((c) => c.type === 0)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((c) => ({ id: String(c.id), name: String(c.name ?? c.id) }));
}

// ---- Allowlist classification (§6.3) ------------------------------------------------------------
export type UserKind = { id: string; bot: boolean } | { id: string; missing: true };

// Problems with the allowlists: a bot in allowed_humans would skip the hop limit, a human in
// allowed_agents would never send agent metadata.
export function classifyProblems(agents: UserKind[], humans: UserKind[]): string[] {
  const out: string[] = [];
  for (const u of agents) {
    if ("missing" in u) out.push(`allowed_agents: ${u.id} is not a Discord user.`);
    else if (!u.bot) out.push(`allowed_agents: ${u.id} is a human account, not a bot.`);
  }
  for (const u of humans) {
    if ("missing" in u) out.push(`allowed_humans: ${u.id} is not a Discord user.`);
    else if (u.bot) out.push(`allowed_humans: ${u.id} is a bot. A bot there would skip the hop limit; put it in allowed_agents.`);
  }
  return out;
}

export async function fetchUserKind(rest: Rest, id: string): Promise<UserKind> {
  try {
    const u: any = await rest.get(`/users/${id}`);
    return { id, bot: u.bot === true };
  } catch (e) {
    if (e instanceof DiscordApiError && e.status === 404) return { id, missing: true };
    throw e;
  }
}

// ---- Effective permissions (Discord's documented algorithm) ---------------------------------------
export const ALL_PERMISSIONS = (1n << 51n) - 1n; // every defined bit; Administrator and owner get it
export const ADMINISTRATOR = DANGEROUS_PERMISSIONS.Administrator;
export const VIEW_CHANNEL = DISCORD_PERMISSIONS.ViewChannel;

export type Role = { id: string; permissions: string };
export type Overwrite = { id: string; type: number; allow: string; deny: string }; // type 0 role, 1 member

export type PermissionInput = {
  guildId: string; // the @everyone role has the guild's ID
  ownerId: string;
  userId: string;
  roles: Role[]; // all roles of the guild
  memberRoleIds: string[]; // the member's roles (without @everyone)
  overwrites: Overwrite[]; // of the channel; empty for the server-wide permissions
};

export function computeBasePermissions(i: PermissionInput): bigint {
  if (i.userId === i.ownerId) return ALL_PERMISSIONS;
  const byId = new Map(i.roles.map((r) => [r.id, BigInt(r.permissions)]));
  let perms = byId.get(i.guildId) ?? 0n;
  for (const id of i.memberRoleIds) perms |= byId.get(id) ?? 0n;
  return (perms & ADMINISTRATOR) === ADMINISTRATOR ? ALL_PERMISSIONS : perms;
}

// Order: base, then @everyone's overwrite, then all role overwrites together (deny, then allow), then the member's.
export function computeChannelPermissions(i: PermissionInput): bigint {
  const base = computeBasePermissions(i);
  if ((base & ADMINISTRATOR) === ADMINISTRATOR) return ALL_PERMISSIONS;
  const apply = (p: bigint, o: { allow: bigint; deny: bigint }) => (p & ~o.deny) | o.allow;
  const big = (o: Overwrite) => ({ allow: BigInt(o.allow), deny: BigInt(o.deny) });
  let perms = base;
  const everyone = i.overwrites.find((o) => o.type === 0 && o.id === i.guildId);
  if (everyone) perms = apply(perms, big(everyone));
  let allow = 0n;
  let deny = 0n;
  for (const o of i.overwrites) {
    if (o.type === 0 && i.memberRoleIds.includes(o.id)) {
      allow |= BigInt(o.allow);
      deny |= BigInt(o.deny);
    }
  }
  perms = apply(perms, { allow, deny });
  const member = i.overwrites.find((o) => o.type === 1 && o.id === i.userId);
  if (member) perms = apply(perms, big(member));
  return perms;
}

export type ChannelReport = { channelId: string; visible: boolean; missing: string[]; extra: string[] };

// Missing permissions are errors, dangerous extras warnings (§7.2 step 5).
export function reportChannel(channelId: string, effective: bigint): ChannelReport {
  return { channelId, visible: (effective & VIEW_CHANNEL) === VIEW_CHANNEL, missing: missingPermissions(effective), extra: extraPermissions(effective) };
}

export const TEXT_CHANNEL_TYPES = [0, 2, 5, 13, 15, 16]; // text, voice, announcement, stage, forum, media: all have text chat

// Text channels (other than the mesh channels) the bot can view: a leak on a shared server.
export function otherVisibleChannels(
  channels: { id: string; type: number; name?: string; permission_overwrites?: Overwrite[] }[],
  base: Omit<PermissionInput, "overwrites">,
  meshChannelIds: string[],
): string[] {
  return channels
    .filter((c) => TEXT_CHANNEL_TYPES.includes(c.type) && !meshChannelIds.includes(c.id))
    .filter((c) => (computeChannelPermissions({ ...base, overwrites: c.permission_overwrites ?? [] }) & VIEW_CHANNEL) === VIEW_CHANNEL)
    .map((c) => c.name ? `#${c.name}` : c.id);
}

// ---- Reading the server over REST ---------------------------------------------------------------
export type GuildContext = Omit<PermissionInput, "overwrites">;

export async function fetchGuildContext(rest: Rest, guildId: string, botId: string): Promise<GuildContext> {
  const [guild, roles, member] = await Promise.all([
    rest.get<any>(`/guilds/${guildId}`),
    rest.get<any[]>(`/guilds/${guildId}/roles`),
    rest.get<any>(`/guilds/${guildId}/members/${botId}`),
  ]);
  return { guildId, ownerId: String(guild.owner_id), userId: botId, roles, memberRoleIds: member.roles ?? [] };
}

// A channel the bot can't see answers 403 or 404 (Unknown Channel): reported as not visible.
export async function checkChannel(rest: Rest, ctx: GuildContext, channelId: string): Promise<ChannelReport & { problem?: string }> {
  let channel: any;
  try {
    channel = await rest.get(`/channels/${channelId}`);
  } catch (e) {
    if (e instanceof DiscordApiError && (e.status === 403 || e.status === 404)) {
      return { channelId, visible: false, missing: Object.keys(DISCORD_PERMISSIONS), extra: [], problem: "the bot can't see this channel, or it doesn't exist" };
    }
    throw e;
  }
  const report = reportChannel(channelId, computeChannelPermissions({ ...ctx, overwrites: channel.permission_overwrites ?? [] }));
  if (channel.guild_id !== ctx.guildId) return { ...report, problem: "this channel is in a different server than the server ID" };
  if (channel.type !== 0) return { ...report, problem: "this is not a normal text channel" };
  return report;
}

// ---- Defaults for a single agent ----------------------------------------------------------------
export function quickDefaults(owner?: Person): { role: string; isLead: boolean; account: string } {
  return { role: "worker", isLead: false, account: owner?.username ?? "" };
}

// ---- config.json (§7.1) -------------------------------------------------------------------------
export type DiscordConfigAnswers = {
  guildId: string;
  workChannel: string;
  statusChannel?: string;
  humans: string[];
  agents: string[];
  role: string;
  isLead: boolean;
  account: string;
  me: string;
};

// Same defaults as the Matrix config. The channel refuses malformed IDs at start, so catch typos here.
export function buildDiscordConfig(a: DiscordConfigAnswers): Record<string, unknown> {
  const single: [string, string][] = [["Server ID", a.guildId], ["Work channel ID", a.workChannel], ...(a.statusChannel ? [["Status channel ID", a.statusChannel] as [string, string]] : [])];
  for (const [what, id] of single) if (!isUserId.discord(id)) throw new Error(`${what} must be 17-20 digits (Discord: developer mode, right-click, Copy ID), not "${id}".`);
  const bad = [...a.humans, ...a.agents].filter((id) => !isUserId.discord(id));
  if (bad.length) throw new Error(`Not a Discord user ID (17-20 digits): ${bad.join(", ")}`);
  return {
    transport: "discord",
    guild_id: a.guildId,
    work_room: a.workChannel,
    ...(a.statusChannel ? { status_room: a.statusChannel } : {}),
    role: a.role,
    is_lead: a.isLead,
    account: a.account,
    allowed_agents: a.agents.filter((id) => id !== a.me),
    allowed_humans: a.humans,
    max_hops: 6,
    debounce_ms: 1500,
    max_backlog: 10,
    send_rate_per_min: 10,
    heartbeat_interval_s: 300,
    handoff_at_pct: 90,
  };
}
