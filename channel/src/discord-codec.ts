// Discord codec (docs/discord.md §5.2-§5.5, §5.7, §6.2): pure functions that turn Discord messages
// into the channel's neutral Inbound and render outgoing messages. No I/O, no discord.js.
import type { AgentMeta, Inbound } from "./filter.ts";
import { historyText } from "./format.ts";
import { MAX_PAYLOAD, MESSAGE_TYPES } from "./outgoing.ts";
import type { SendRequest } from "./outgoing.ts";
import { usageText, type Heartbeat } from "./status.ts";

// ---- Discord constants --------------------------------------------------------------------------
export const ChannelType = { GuildText: 0, AnnouncementThread: 10, PublicThread: 11, PrivateThread: 12 } as const;
export const MessageType = { Default: 0, Reply: 19 } as const;
export const MessageFlags = { IsCrosspost: 1 << 1 } as const;
export const ReferenceType = { Default: 0, Forward: 1 } as const;

export const META_PREFIX = "agent-mesh/1";
export const HEARTBEAT_TYPE = "status.heartbeat";
export const MAX_PAYLOAD_JSON = MAX_PAYLOAD; // one limit for every transport (outgoing.ts)
export const DISCORD_MAX_CONTENT = 2000;
export const DEFAULT_MAX_TEXT = 1900;

// ---- Raw message shape (mirrors discord.js Message) ---------------------------------------------
export type RawEmbed = {
  type: string;
  footer?: { text: string } | null;
  description?: string | null;
  provider?: unknown;
  video?: unknown;
  url?: string | null;
};

export type RawDiscordMessage = {
  id: string;
  guildId: string | null;
  channelId: string;
  channel: { type: number; parentId: string | null };
  type: number;
  webhookId: string | null;
  applicationId: string | null;
  interactionMetadata: unknown | null;
  author: { id: string; bot: boolean; system: boolean; username: string };
  content: string;
  embeds: RawEmbed[];
  mentions: { users: string[]; roles: string[] };
  flags: number;
  reference: { type: number; messageId?: string } | null;
  createdTimestamp: number;
};

// ---- Metadata embed (§5.3) ----------------------------------------------------------------------
export type MetaEmbed = { footer: { text: string }; description?: string };
export type ParsedMeta = AgentMeta & { payload?: Record<string, unknown> };

const SEP = " · ";
const CODE_BLOCK = /^```json\n([\s\S]*)\n```$/;

// JSON on one line; backticks become ` so the payload can never close the code block.
const jsonBlock = (value: unknown): string => "```json\n" + JSON.stringify(value).replace(/`/g, "\\u0060") + "\n```";

export function encodeMetaEmbed(a: { type: string; hops: number; taskId?: string; payload?: Record<string, unknown> }): MetaEmbed {
  const embed: MetaEmbed = { footer: { text: [META_PREFIX, a.type, `hops ${a.hops}`, ...(a.taskId ? [`task ${a.taskId}`] : [])].join(SEP) } };
  if (a.payload !== undefined) {
    const json = JSON.stringify(a.payload);
    if (json.length > MAX_PAYLOAD_JSON) {
      throw new Error(`payload is ${json.length} characters as JSON, the limit is ${MAX_PAYLOAD_JSON}; put the details on the branch`);
    }
    embed.description = jsonBlock(a.payload);
  }
  return embed;
}

// First embed that can be ours: rich, footer starts with "agent-mesh/1 ", no provider/video/url
// (link previews carry a provider, which senders can't set).
function selectMetaEmbed(embeds: readonly RawEmbed[]): RawEmbed | undefined {
  return embeds.find(
    (e) => e?.type === "rich" && typeof e.footer?.text === "string" && e.footer.text.startsWith(META_PREFIX + " ") && !e.provider && !e.video && !e.url,
  );
}

function parseJsonDescription(description: string | null | undefined): { ok: boolean; value?: unknown } {
  if (description === undefined || description === null || description === "") return { ok: true };
  const m = CODE_BLOCK.exec(description);
  if (!m) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(m[1]) };
  } catch {
    return { ok: false };
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseMetaEmbed(embeds: readonly RawEmbed[]): ParsedMeta | null {
  const e = selectMetaEmbed(embeds ?? []);
  if (!e) return null;
  const parts = e.footer!.text.split(SEP);
  if (parts.length < 3 || parts.length > 4 || parts[0] !== META_PREFIX) return null;
  const type = parts[1];
  if (!(MESSAGE_TYPES as readonly string[]).includes(type)) return null;
  const hopsM = /^hops (\d+)$/.exec(parts[2]);
  if (!hopsM) return null;
  const hops = Number(hopsM[1]);
  if (!Number.isSafeInteger(hops)) return null;
  const meta: ParsedMeta = { v: 1, type, hops };
  if (parts.length === 4) {
    const t = /^task (\d{17,20})$/.exec(parts[3]);
    if (!t) return null;
    meta.task_id = t[1];
  }
  const d = parseJsonDescription(e.description);
  if (d.ok && isPlainObject(d.value)) meta.payload = d.value; // bad payload drops only the payload
  return meta;
}

// ---- Heartbeat embed (§5.5) ---------------------------------------------------------------------
export type HeartbeatMessage = { content: string; embeds: [MetaEmbed]; allowedMentions: { parse: [] } };

// Discord shows this as "3 minutes ago" and keeps it current in the reader's client.
const relativeTime = (ms: number) => `<t:${Math.floor(ms / 1000)}:R>`;

export function renderHeartbeatDiscord(hb: Heartbeat): HeartbeatMessage {
  return {
    content: `<@${hb.agent}> (${hb.role}${hb.is_lead ? ", lead" : ""}, account ${hb.account || "?"}): ${hb.state} · ${usageText(hb, relativeTime)}`,
    embeds: [{ footer: { text: `${META_PREFIX}${SEP}${HEARTBEAT_TYPE}` }, description: jsonBlock(hb) }],
    allowedMentions: { parse: [] },
  };
}

export function parseHeartbeatEmbed(embeds: readonly RawEmbed[]): Heartbeat | null {
  const e = selectMetaEmbed(embeds ?? []);
  if (!e || e.footer!.text !== `${META_PREFIX}${SEP}${HEARTBEAT_TYPE}`) return null;
  const d = parseJsonDescription(e.description);
  if (!d.ok || !isPlainObject(d.value)) return null;
  const v = d.value;
  if (v.type !== HEARTBEAT_TYPE || typeof v.agent !== "string" || !v.agent) return null;
  if (typeof v.account !== "string" || typeof v.role !== "string" || typeof v.state !== "string") return null;
  if (typeof v.is_lead !== "boolean" || typeof v.sent_ts !== "number" || !isPlainObject(v.usage)) return null;
  return v as unknown as Heartbeat;
}

// ---- Receiving (§5.2) ---------------------------------------------------------------------------
export type ParseContext = {
  guildId: string;
  workChannelId: string;
  statusChannelId?: string;
  me: string;
  myUsername: string;
  myRoleId?: string;
  allowedAgents: ReadonlySet<string>;
};

export type ParseResult =
  | { kind: "message"; ev: Inbound }
  | { kind: "heartbeat"; hb: Heartbeat; sender: string; receivedAt: number }
  | { kind: "drop"; reason: string };

const drop = (reason: string): ParseResult => ({ kind: "drop", reason });
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// "@username" as a whole word, case-insensitive. The bare snowflake never counts. A dot followed by more
// name ("@claude.backend") is another user; a dot that ends the sentence ("thanks @claude.") is not.
export function mentionsUsername(content: string, username: string): boolean {
  if (!username) return false;
  return new RegExp(`(^|[^\\w@])@${escapeRegExp(username)}(?![\\w-]|\\.[\\w-])`, "i").test(content);
}

export function parseDiscordMessage(msg: RawDiscordMessage, ctx: ParseContext): ParseResult {
  if (msg.guildId !== ctx.guildId) return drop("other guild");

  let inStatus = false;
  let threadRoot: string | undefined;
  if (msg.channelId === ctx.workChannelId) {
    // work channel itself
  } else if (ctx.statusChannelId !== undefined && msg.channelId === ctx.statusChannelId) {
    inStatus = true;
  } else if (msg.channel.type === ChannelType.PrivateThread) {
    return drop("private thread");
  } else if (msg.channel.type === ChannelType.AnnouncementThread) {
    return drop("announcement thread");
  } else if (msg.channel.type === ChannelType.PublicThread) {
    if (ctx.statusChannelId !== undefined && msg.channel.parentId === ctx.statusChannelId) return drop("thread under the status channel");
    if (msg.channel.parentId !== ctx.workChannelId) return drop("thread under another channel");
    threadRoot = msg.channelId;
  } else {
    return drop("other channel");
  }

  if (msg.type !== MessageType.Default && msg.type !== MessageType.Reply) return drop(`message type ${msg.type}`);
  if (msg.webhookId) return drop("webhook message");
  if (msg.interactionMetadata) return drop("interaction response");
  if (msg.applicationId && msg.applicationId !== msg.author.id) return drop("message from a foreign application");
  if (msg.author.system) return drop("system author");
  if (msg.flags & MessageFlags.IsCrosspost) return drop("crosspost");
  if (msg.reference?.type === ReferenceType.Forward) return drop("forward");
  if (typeof msg.content !== "string" || !msg.content.trim()) return drop("empty content");

  const trusted = ctx.allowedAgents.has(msg.author.id) || msg.author.id === ctx.me;

  if (inStatus) {
    if (!trusted) return drop("status message from a sender that is not an allowlisted agent");
    const hb = parseHeartbeatEmbed(msg.embeds);
    if (!hb) return drop("status channel message without a valid heartbeat");
    return { kind: "heartbeat", hb, sender: msg.author.id, receivedAt: msg.createdTimestamp };
  }

  const mentions = [...msg.mentions.users];
  const byRole = ctx.myRoleId !== undefined && msg.mentions.roles.includes(ctx.myRoleId);
  if (!mentions.includes(ctx.me) && (byRole || mentionsUsername(msg.content, ctx.myUsername))) mentions.push(ctx.me);

  const ev: Inbound = {
    roomId: ctx.workChannelId,
    eventId: msg.id,
    sender: msg.author.id,
    body: msg.content,
    ts: msg.createdTimestamp,
    encrypted: false,
    mentions,
  };
  if (threadRoot) ev.threadRoot = threadRoot;
  if (trusted) {
    const meta = parseMetaEmbed(msg.embeds);
    if (meta) ev.agent = meta;
  }
  return { kind: "message", ev };
}

// ---- Sending (§5.4) -----------------------------------------------------------------------------
export type RenderedMessage = {
  content: string;
  embeds: [MetaEmbed];
  allowedMentions: { parse: []; users: string[]; repliedUser: boolean };
  reply?: { messageReference: string; failIfNotExists: false };
};

export type RenderResult = { ok: true; message: RenderedMessage; target: { taskId?: string } } | { ok: false; error: string };

// Wrap bare URLs as <https://...> so Discord adds no link preview. Code (fenced and inline) is left alone.
export function wrapUrls(text: string): string {
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((seg, i) => (i % 2 === 1 ? seg : seg.replace(/(?<![<\w])https?:\/\/[^\s<>]+/g, wrapOne)))
    .join("");
}

function wrapOne(url: string): string {
  let core = url;
  let tail = "";
  for (;;) {
    const last = core[core.length - 1];
    if (last && /[.,;:!?'"]/.test(last)) {
      tail = last + tail;
      core = core.slice(0, -1);
    } else if (last === ")" && !core.includes("(")) {
      tail = last + tail;
      core = core.slice(0, -1);
    } else break;
  }
  return `<${core}>${tail}`;
}

export function renderDiscord(req: SendRequest, opts: { maxText?: number; repliedSender?: string } = {}): RenderResult {
  const maxText = opts.maxText ?? DEFAULT_MAX_TEXT;
  if (!req.text.trim()) return { ok: false, error: "text is required" };
  if (req.text.length > maxText) {
    return {
      ok: false,
      error: `text is ${req.text.length} characters, the limit is ${maxText}. Shorten it or put the details on the branch; one mesh_send is always one Discord message.`,
    };
  }

  const prefix = req.to.map((id) => `<@${id}>`).join(" ");
  const content = (prefix ? prefix + " " : "") + wrapUrls(req.text);
  if (content.length > DISCORD_MAX_CONTENT) {
    return {
      ok: false,
      error: `message is ${content.length} characters with mentions and link wrapping, Discord allows ${DISCORD_MAX_CONTENT}. Shorten it or put the details on the branch.`,
    };
  }

  let meta: MetaEmbed;
  try {
    meta = encodeMetaEmbed({ type: req.type, hops: req.hops, taskId: req.taskId, payload: req.payload });
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }

  const message: RenderedMessage = {
    content,
    embeds: [meta],
    allowedMentions: { parse: [], users: [...req.to], repliedUser: opts.repliedSender !== undefined && req.to.includes(opts.repliedSender) },
  };
  if (req.replyTo) message.reply = { messageReference: req.replyTo, failIfNotExists: false };
  return { ok: true, message, target: req.taskId ? { taskId: req.taskId } : {} };
}

// ---- Permissions (§6.2) -------------------------------------------------------------------------
export const DISCORD_PERMISSIONS = {
  ViewChannel: 1n << 10n,
  SendMessages: 1n << 11n,
  EmbedLinks: 1n << 14n,
  ReadMessageHistory: 1n << 16n,
  CreatePublicThreads: 1n << 35n,
  SendMessagesInThreads: 1n << 38n,
} as const;

export const DANGEROUS_PERMISSIONS = {
  Administrator: 1n << 3n,
  ManageMessages: 1n << 13n,
  ManageThreads: 1n << 34n,
  ManageWebhooks: 1n << 29n,
  MentionEveryone: 1n << 17n,
  UseExternalApps: 1n << 50n,
} as const;

export const REQUIRED_PERMISSIONS: bigint = Object.values(DISCORD_PERMISSIONS).reduce((a, b) => a | b, 0n);

export function inviteUrl(applicationId: string, opts: { sharedServer: boolean }): string {
  const permissions = opts.sharedServer ? 0n : REQUIRED_PERMISSIONS;
  return `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(applicationId)}&scope=bot&permissions=${permissions}`;
}

export function missingPermissions(effective: bigint): string[] {
  return Object.entries(DISCORD_PERMISSIONS).filter(([, bit]) => (effective & bit) !== bit).map(([name]) => name);
}

export function extraPermissions(effective: bigint): string[] {
  return Object.entries(DANGEROUS_PERMISSIONS).filter(([, bit]) => (effective & bit) === bit).map(([name]) => name);
}

// ---- History line (§5.7, §3.4) ------------------------------------------------------------------
export type HistoryContext = {
  me: string;
  allowedAgents: ReadonlySet<string>;
  allowedHumans: ReadonlySet<string>;
  displayName?: string;
};

export function formatHistoryLine(msg: RawDiscordMessage, ctx: HistoryContext): string {
  const id = msg.author.id;
  const isAgent = ctx.allowedAgents.has(id) || id === ctx.me;
  const known = isAgent || ctx.allowedHumans.has(id);
  const time = new Date(msg.createdTimestamp).toISOString().slice(0, 16).replace("T", " ");
  const name = known && ctx.displayName ? ` (${ctx.displayName})` : "";

  // The label leads the line, so text can't push it out of sight (review M1).
  let label = "";
  let tag = "";
  let payload = "";
  if (msg.webhookId) label = "[webhook] ";
  else if (msg.interactionMetadata || (msg.applicationId && msg.applicationId !== id)) label = "[app] ";
  else if (!known) label = "[not allowlisted] ";
  else if (isAgent) {
    const meta = parseMetaEmbed(msg.embeds);
    if (meta) {
      tag = ` [${meta.type}, hops ${meta.hops}]`;
      if (meta.payload) payload = ` payload: ${JSON.stringify(meta.payload)}`;
    }
  }
  return historyText(`${label}${time} ${id}${name}${tag}: ${msg.content}${payload} [${msg.id}]`);
}
