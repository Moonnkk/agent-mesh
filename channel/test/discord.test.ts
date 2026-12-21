// Discord transport (docs/discord.md §5) against a fake discord.js client: no network, no token.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { encodeMetaEmbed, REQUIRED_PERMISSIONS, renderHeartbeatDiscord } from "../src/discord-codec.ts";
import { snowflakeAt } from "../src/discord-cursors.ts";
import {
  CLIENT_OPTIONS,
  createDiscordTransport,
  FatalDiscordError,
  fatalReason,
  threadName,
  toRawDiscordMessage,
  type DiscordDeps,
  type DjsChannel,
  type DjsMessage,
} from "../src/discord.ts";
import type { Inbound } from "../src/filter.ts";
import { parseConfig, type DiscordCreds, type MatrixCreds } from "../src/state.ts";
import { buildHeartbeat, type Heartbeat } from "../src/status.ts";
import { openTransport, type Transport } from "../src/transport.ts";
import { tempDir } from "./temp-dir.ts";

const NOW = Date.UTC(2026, 10, 25, 12, 0, 0);
const HOUR = 3600_000;
const id = (msAgo: number, seq = 0) => snowflakeAt(NOW - msAgo, seq);

const GUILD = "100000000000000001";
const WORK = "200000000000000002";
const STATUS = "300000000000000003";
const OTHER = "400000000000000004";
const ME = "900000000000000009";
const APP = "910000000000000009";
const PEER = "901000000000000009";
const HUMAN = "800000000000000008";
const STRANGER = "777000000000000007";
const ROLE = "555000000000000005";

const creds: DiscordCreds = { transport: "discord", token: "fake-token-for-tests", applicationId: APP, userId: ME };
const config = parseConfig({
  transport: "discord",
  guild_id: GUILD,
  work_room: WORK,
  status_room: STATUS,
  allowed_agents: [PEER],
  allowed_humans: [HUMAN],
});

// ---- Fake discord.js ----------------------------------------------------------------------------

class ApiError extends Error {
  code: number;
  status: number;
  constructor(code: number, status = 404) {
    super(`api error ${code}`);
    this.code = code;
    this.status = status;
  }
}

let seq = 0;
const newId = () => snowflakeAt(NOW, 1000 + ++seq);

type MsgInit = Partial<Omit<DjsMessage, "author" | "embeds">> & { author?: string; embeds?: any[]; mentionUsers?: string[] };

function message(ch: FakeChannel, init: MsgInit): DjsMessage {
  const msgId = init.id ?? newId();
  const author = init.author ?? HUMAN;
  return {
    id: msgId,
    guildId: ch.guildId,
    channelId: ch.id,
    channel: { type: ch.type, parentId: ch.parentId ?? null },
    type: init.type ?? 0,
    webhookId: init.webhookId ?? null,
    applicationId: init.applicationId ?? null,
    author: { id: author, bot: author === ME || author === PEER, system: false, username: author === ME ? "claude-backend" : `user${author.slice(0, 3)}` },
    member: { displayName: `Name ${author.slice(0, 3)}` },
    content: init.content ?? "hello",
    embeds: (init.embeds ?? []).map((data) => ({ data })),
    mentions: { users: new Map((init.mentionUsers ?? []).map((u) => [u, {}])), roles: new Map() },
    flags: { bitfield: 0 },
    reference: null,
    createdTimestamp: init.createdTimestamp ?? Number((BigInt(msgId) >> 22n) + 1420070400000n),
  };
}

class FakeChannel implements DjsChannel {
  id: string;
  type: number;
  guildId: string;
  name?: string;
  parentId: string | null;
  locked = false;
  lastMessageId: string | null = null;
  archiveTimestamp: number | null = null;
  archived = false;
  perms: bigint = REQUIRED_PERMISSIONS;
  store = new Map<string, DjsMessage>();
  sent: Record<string, unknown>[] = [];
  fetches: any[] = [];
  client: FakeClient;

  constructor(client: FakeClient, init: { id: string; type?: number; parentId?: string | null; guildId?: string; name?: string }) {
    this.client = client;
    this.id = init.id;
    this.type = init.type ?? 0;
    this.parentId = init.parentId ?? null;
    this.guildId = init.guildId ?? GUILD;
    this.name = init.name;
    client.registry.set(this.id, this);
  }

  add(init: MsgInit): DjsMessage {
    const m = message(this, init);
    this.store.set(m.id, m);
    if (!this.lastMessageId || BigInt(m.id) > BigInt(this.lastMessageId)) this.lastMessageId = m.id;
    return m;
  }

  messages = {
    fetch: async (arg: any): Promise<any> => {
      this.fetches.push(arg);
      if (typeof arg === "string") {
        const m = this.store.get(arg);
        if (!m) throw new ApiError(10008);
        return m;
      }
      let all = [...this.store.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      if (arg.after) all = all.filter((m) => BigInt(m.id) > BigInt(arg.after)).slice(0, arg.limit);
      else all = all.slice(-arg.limit);
      return new Map(all.reverse().map((m) => [m.id, m]));
    },
  };

  send = async (options: Record<string, unknown>) => {
    if (this.client.sendError) throw this.client.sendError;
    this.sent.push(options);
    return { id: newId() };
  };

  permissionsFor = () => ({ bitfield: this.perms });

  threads = {
    create: async (options: { startMessage: string; name: string; autoArchiveDuration: number }) => {
      this.client.threadCreates.push(options);
      if (this.client.threadRace) {
        this.client.threadRace = false;
        new FakeChannel(this.client, { id: options.startMessage, type: 11, parentId: this.id, name: "raced" });
        throw new ApiError(160004, 400);
      }
      return new FakeChannel(this.client, { id: options.startMessage, type: 11, parentId: this.id, name: options.name });
    },
    fetchActive: async () => ({
      threads: new Map([...this.client.registry.values()].filter((c) => c.parentId === this.id && !c.archived).map((c) => [c.id, c])),
    }),
    fetchArchived: async (_opts: any) => ({
      threads: new Map([...this.client.registry.values()].filter((c) => c.parentId === this.id && c.archived).map((c) => [c.id, c])),
      hasMore: false,
    }),
  };
}

class FakeClient extends EventEmitter {
  options: any;
  user: { id: string; username: string } | null = null;
  registry = new Map<string, FakeChannel>();
  loginError?: unknown;
  closeOnLogin?: number;
  inGuild = true;
  sendError?: unknown;
  threadRace = false;
  threadCreates: any[] = [];
  destroyed = false;
  work: FakeChannel;
  status: FakeChannel;

  constructor(options: any) {
    super();
    this.options = options;
    this.work = new FakeChannel(this, { id: WORK });
    this.status = new FakeChannel(this, { id: STATUS });
  }

  async login(_token: string) {
    if (this.closeOnLogin) this.emit("shardDisconnect", { code: this.closeOnLogin }, 0);
    if (this.loginError) throw this.loginError;
    this.user = { id: ME, username: "claude-backend" };
    this.emit("shardReady", 0);
    return "ok";
  }

  destroy() {
    this.destroyed = true;
  }

  guilds = {
    fetch: async (gid: string) => {
      if (gid !== GUILD || !this.inGuild) throw new ApiError(10004);
      return {
        id: GUILD,
        members: { fetchMe: async () => ({ roles: { botRole: { id: ROLE } } }) },
        channels: {
          fetch: async (cid: string) => {
            const ch = this.registry.get(cid);
            if (!ch) throw new ApiError(50001, 403);
            return ch;
          },
        },
      };
    },
  };

  channels = {
    fetch: async (cid: string) => {
      const ch = this.registry.get(cid);
      if (!ch) throw new ApiError(10003);
      return ch;
    },
  };
}

type Setup = {
  client: FakeClient;
  transport: Transport;
  messages: Inbound[];
  heartbeats: { hb: Heartbeat; sender: string; receivedAt: number }[];
  fatals: Error[];
  cursorFile: string;
};

function tempCursorFile(content?: unknown): string {
  const dir = tempDir("mesh-discord-");
  const file = path.join(dir, "discord-cursors.json");
  if (content !== undefined) fs.writeFileSync(file, JSON.stringify(content));
  return file;
}

async function setup(
  opts: {
    prepare?: (c: FakeClient) => void;
    cursors?: unknown;
    noCursorFile?: boolean;
    start?: boolean;
    delivery?: (ev: Inbound) => Promise<boolean> | undefined; // what the pipeline would return
  } = {},
): Promise<Setup> {
  let client!: FakeClient;
  const cursorFile = tempCursorFile(opts.noCursorFile ? undefined : (opts.cursors ?? { v: 1, high: id(10 * HOUR), threads: {} }));
  const deps: DiscordDeps = {
    createClient: (options) => {
      client = new FakeClient(options);
      opts.prepare?.(client);
      return client as any;
    },
    cursorFile,
    now: () => NOW,
  };
  const fatals: Error[] = [];
  const transport = await createDiscordTransport(creds, config, (e) => fatals.push(e), deps);
  const messages: Inbound[] = [];
  const heartbeats: Setup["heartbeats"] = [];
  if (opts.start !== false) {
    await transport.start({
      onMessage: (ev) => {
        messages.push(ev);
        return opts.delivery?.(ev);
      },
      onHeartbeat: (hb, sender, receivedAt) => heartbeats.push({ hb, sender, receivedAt }),
    });
  }
  return { client, transport, messages, heartbeats, fatals, cursorFile };
}

const readCursors = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const settle = async () => {
  for (let i = 0; i < 20; i++) await tick();
};
const agentEmbed = (type: string, hops: number) => ({ type: "rich", ...encodeMetaEmbed({ type, hops }) });

// ---- Mapping ------------------------------------------------------------------------------------

test("maps a discord.js-shaped message onto the codec's raw shape", () => {
  const raw = toRawDiscordMessage({
    id: "1",
    guildId: GUILD,
    channelId: "5",
    channel: { type: 11, parentId: WORK },
    type: 19,
    webhookId: undefined,
    applicationId: undefined,
    interaction: { id: "x" },
    author: { id: PEER, bot: true, system: null, username: "peer" },
    content: "hi",
    embeds: [{ data: { type: "rich", footer: { text: "agent-mesh/1 · chat · hops 1", icon_url: "x" }, description: "d", provider: { name: "p" } } }],
    mentions: { users: new Map([[ME, {}]]), roles: new Map([[ROLE, {}]]) },
    flags: { bitfield: 2 },
    reference: { type: 1, messageId: "9" },
    createdTimestamp: 42,
  });
  assert.deepEqual(raw, {
    id: "1",
    guildId: GUILD,
    channelId: "5",
    channel: { type: 11, parentId: WORK },
    type: 19,
    webhookId: null,
    applicationId: null,
    interactionMetadata: { id: "x" },
    author: { id: PEER, bot: true, system: false, username: "peer" },
    content: "hi",
    embeds: [{ type: "rich", footer: { text: "agent-mesh/1 · chat · hops 1" }, description: "d", provider: { name: "p" }, video: undefined, url: null }],
    mentions: { users: [ME], roles: [ROLE] },
    flags: 2,
    reference: { type: 1, messageId: "9" },
    createdTimestamp: 42,
  });
  // Missing optional parts become safe defaults.
  const bare = toRawDiscordMessage({ id: "2", guildId: null, channelId: "5", type: 0, author: { id: HUMAN }, content: "x", createdTimestamp: 1 });
  assert.deepEqual([bare.channel, bare.embeds, bare.mentions, bare.flags, bare.reference, bare.interactionMetadata], [{ type: -1, parentId: null }, [], { users: [], roles: [] }, 0, null, null]);
});

test("threadName: first non-empty line, at most 100 characters", () => {
  assert.equal(threadName("\n  Fix the login bug  \nmore", "1"), "Fix the login bug");
  assert.equal(threadName("x".repeat(150), "1").length, 100);
  assert.equal(threadName("x".repeat(99) + "😀", "1"), "x".repeat(99));
  assert.equal(threadName("   ", "123"), "task 123");
});

// ---- Client, start checks, fatal errors ----------------------------------------------------------

test("client options: three intents, no default pings", async () => {
  const s = await setup();
  assert.deepEqual(s.client.options.intents, [1, 512, 32768]);
  assert.deepEqual(s.client.options.allowedMentions, { parse: [], repliedUser: false });
  assert.equal(CLIENT_OPTIONS.intents.length, 3);
  assert.deepEqual([s.transport.kind, s.transport.me, s.transport.workRoomId, s.transport.maxText], ["discord", ME, WORK, 1900]);
});

test("invalid token and missing Message Content intent are fatal with where to fix it", async () => {
  await assert.rejects(
    setup({ prepare: (c) => (c.loginError = Object.assign(new Error("An invalid token was provided."), { code: "TokenInvalid" })) }),
    (e: Error) => e instanceof FatalDiscordError && /rejected the bot token/.test(e.message) && /Reset Token/.test(e.message),
  );
  await assert.rejects(
    setup({ prepare: (c) => ((c.closeOnLogin = 4004), (c.loginError = new Error("Authentication failed"))) }),
    /rejected the bot token/,
  );
  await assert.rejects(
    setup({ prepare: (c) => ((c.closeOnLogin = 4014), (c.loginError = new Error("Used disallowed intents"))) }),
    (e: Error) => e instanceof FatalDiscordError && /Message Content intent/.test(e.message) && /Privileged Gateway Intents/.test(e.message),
  );
  assert.match(fatalReason({ status: 401 })!, /token/);
  assert.equal(fatalReason({ message: "network down" }), null);
});

test("a gateway close during the start checks is fatal too", async () => {
  await assert.rejects(
    setup({
      prepare: (c) => {
        const fetchGuild = c.guilds.fetch;
        c.guilds.fetch = async (g: string) => {
          c.emit("shardDisconnect", { code: 4014 }, 0);
          return fetchGuild(g);
        };
      },
    }),
    (e: Error) => e instanceof FatalDiscordError && /Message Content intent/.test(e.message),
  );
});

test("a gateway close after start (token reset) stops the bot once", async () => {
  const s = await setup();
  s.client.emit("shardDisconnect", { code: 4004 }, 0);
  s.client.emit("shardDisconnect", { code: 4004 }, 0);
  assert.equal(s.fatals.length, 1);
  assert.ok(s.fatals[0] instanceof FatalDiscordError);
  assert.match(s.fatals[0].message, /rejected the bot token/);
});

test("a REST 401 while sending stops the bot", async () => {
  const s = await setup();
  s.client.sendError = new ApiError(0, 401);
  await assert.rejects(s.transport.send({ text: "hi", to: [], type: "chat", hops: 1 }));
  assert.match(s.fatals[0]?.message ?? "", /rejected the bot token/);
});

test("bot not in the server, invisible channel, missing permissions: fatal with the invite URL", async () => {
  const invite = new RegExp(`client_id=${APP}&scope=bot&permissions=309237730304`);
  await assert.rejects(setup({ prepare: (c) => (c.inGuild = false) }), (e: Error) => /not in the Discord server/.test(e.message) && invite.test(e.message));
  await assert.rejects(
    setup({ prepare: (c) => c.registry.delete(STATUS) }),
    (e: Error) => /can't see the status_room channel/.test(e.message) && invite.test(e.message),
  );
  let client!: FakeClient;
  await assert.rejects(
    setup({ prepare: (c) => ((client = c), (c.work.perms = REQUIRED_PERMISSIONS & ~(1n << 14n))) }),
    (e: Error) => /lacks EmbedLinks in the work_room channel/.test(e.message) && invite.test(e.message),
  );
  assert.equal(client.destroyed, true);
  await assert.rejects(setup({ prepare: (c) => void (c.work.type = 2) }), /must be a text channel/);
});

test("config without guild_id or with a malformed ID is fatal before connecting", async () => {
  let created = false;
  const deps: DiscordDeps = { createClient: () => ((created = true), new FakeClient({}) as any), cursorFile: tempCursorFile() };
  await assert.rejects(createDiscordTransport(creds, { ...config, guildId: undefined }, () => {}, deps), /guild_id/);
  await assert.rejects(createDiscordTransport({ ...creds, userId: "bob" }, config, () => {}, deps), /userId/);
  assert.equal(created, false);
});

// ---- Receiving ----------------------------------------------------------------------------------

test("messageCreate goes through the codec; messageUpdate never delivers", async () => {
  const s = await setup();
  const m = s.client.work.add({ author: HUMAN, content: "@claude-backend please look", id: id(1000) });
  s.client.emit("messageCreate", m);
  s.client.emit("messageUpdate", m, { ...m, content: "edited <@900000000000000009>" });
  const edit = s.client.work.add({ author: HUMAN, content: "new" });
  s.client.emit("messageUpdate", edit, edit);
  assert.equal(s.messages.length, 1);
  assert.deepEqual(s.messages[0].mentions, [ME]); // "@username" in the text counts (§5.2)
  assert.equal(s.messages[0].roomId, WORK);
  assert.equal(s.messages[0].encrypted, false);
  // Cursor written after the message was accepted.
  assert.equal(readCursors(s.cursorFile).high, m.id);
});

test("messages that arrive during the start checks wait for start() and are not lost", async () => {
  let early!: DjsMessage;
  const s = await setup({
    start: false,
    prepare: (c) => {
      const login = c.login.bind(c);
      c.login = async (t: string) => {
        const r = await login(t);
        early = message(c.work, { author: HUMAN, content: "early" });
        c.emit("messageCreate", early);
        return r;
      };
    },
  });
  const got: Inbound[] = [];
  await s.transport.start({ onMessage: (ev) => void got.push(ev), onHeartbeat: () => {} });
  assert.deepEqual(got.map((e) => e.eventId), [early.id]);
});

test("thread messages get threadRoot; a private thread is dropped", async () => {
  const s = await setup();
  const pub = new FakeChannel(s.client, { id: "600000000000000006", type: 11, parentId: WORK });
  const priv = new FakeChannel(s.client, { id: "610000000000000006", type: 12, parentId: WORK });
  s.client.emit("messageCreate", pub.add({ content: "in thread" }));
  s.client.emit("messageCreate", priv.add({ content: "hidden" }));
  assert.deepEqual(s.messages.map((m) => [m.body, m.threadRoot]), [["in thread", pub.id]]);
  assert.equal(readCursors(s.cursorFile).threads[pub.id] !== undefined, true);
  assert.equal(readCursors(s.cursorFile).threads[priv.id], undefined);
});

// ---- Sending ------------------------------------------------------------------------------------

test("send without task_id: work channel, exact allowedMentions, reply reference", async () => {
  const s = await setup();
  const asked = s.client.work.add({ author: PEER, content: "question", embeds: [agentEmbed("task.question", 1)] });
  s.client.emit("messageCreate", asked);
  const msgId = await s.transport.send({ text: "see https://x.example/a", to: [PEER], type: "chat", hops: 2, replyTo: asked.id });
  assert.match(msgId, /^\d+$/);
  assert.equal(s.client.work.sent.length, 1);
  const sent = s.client.work.sent[0] as any;
  assert.equal(sent.content, `<@${PEER}> see <https://x.example/a>`);
  assert.deepEqual(sent.allowedMentions, { parse: [], users: [PEER], repliedUser: true });
  assert.deepEqual(sent.reply, { messageReference: asked.id, failIfNotExists: false });
  assert.equal(sent.embeds[0].footer.text, "agent-mesh/1 · chat · hops 2");

  await s.transport.send({ text: "nobody", to: [], type: "chat", hops: 1, replyTo: asked.id });
  assert.deepEqual((s.client.work.sent[1] as any).allowedMentions, { parse: [], users: [], repliedUser: false });
  await assert.rejects(s.transport.send({ text: "x".repeat(1901), to: [], type: "chat", hops: 1 }), /limit is 1900/);
});

test("task_id: a root from a stranger is rejected, no thread is created", async () => {
  const s = await setup();
  const root = s.client.work.add({ author: STRANGER, content: "do my bidding" });
  await assert.rejects(s.transport.send({ text: "ok", to: [], type: "chat", hops: 1, taskId: root.id }), /not on the allowlists/);
  assert.equal(s.client.threadCreates.length, 0);
  await assert.rejects(s.transport.send({ text: "ok", to: [], type: "chat", hops: 1, taskId: "123456789012345678" }), /neither a task thread/);
  await assert.rejects(s.transport.send({ text: "ok", to: [], type: "chat", hops: 1, taskId: "$matrix" }), /not a Discord message or thread ID/);
});

test("task_id: threads under another channel, private threads and locked threads are rejected", async () => {
  const s = await setup();
  const elsewhere = new FakeChannel(s.client, { id: "620000000000000006", type: 11, parentId: OTHER });
  const priv = new FakeChannel(s.client, { id: "630000000000000006", type: 12, parentId: WORK });
  const locked = new FakeChannel(s.client, { id: "640000000000000006", type: 11, parentId: WORK });
  locked.locked = true;
  const textChannel = new FakeChannel(s.client, { id: OTHER, type: 0 });
  const req = (taskId: string) => s.transport.send({ text: "ok", to: [], type: "chat", hops: 1, taskId });
  await assert.rejects(req(elsewhere.id), /not a task thread of the work channel/);
  await assert.rejects(req(priv.id), /private thread/);
  await assert.rejects(req(locked.id), /locked/);
  await assert.rejects(req(textChannel.id), /not a task thread of the work channel/);
  assert.equal(elsewhere.sent.length + priv.sent.length + locked.sent.length + textChannel.sent.length, 0);
});

test("task_id: own or allowlisted root starts a public thread named after its first line", async () => {
  const s = await setup();
  const root = s.client.work.add({ author: HUMAN, content: "Build the login page\nwith details" });
  await s.transport.send({ text: "on it", to: [HUMAN], type: "task.claim", hops: 1, taskId: root.id });
  assert.deepEqual(s.client.threadCreates, [{ startMessage: root.id, name: "Build the login page", autoArchiveDuration: 10080 }]);
  const thread = s.client.registry.get(root.id)!;
  assert.equal(thread.sent.length, 1);
  assert.equal(s.client.work.sent.length, 0);

  // The thread exists now: the next send goes straight there.
  await s.transport.send({ text: "done", to: [], type: "task.result", hops: 1, taskId: root.id });
  assert.equal(s.client.threadCreates.length, 1);
  assert.equal(thread.sent.length, 2);

  const own = s.client.work.add({ author: ME, content: "x".repeat(120) });
  await s.transport.send({ text: "assigning", to: [PEER], type: "task.assign", hops: 1, taskId: own.id });
  assert.equal(s.client.threadCreates[1].name.length, 100);
});

test("task_id: thread already exists (160004) → post in that thread", async () => {
  const s = await setup();
  const root = s.client.work.add({ author: PEER, content: "Task" });
  s.client.threadRace = true;
  await s.transport.send({ text: "joining", to: [], type: "chat", hops: 1, taskId: root.id });
  const thread = s.client.registry.get(root.id)!;
  assert.equal(thread.name, "raced");
  assert.equal(thread.sent.length, 1);
});

test("a missing permission when sending names it", async () => {
  const s = await setup();
  s.client.sendError = new ApiError(50013, 403);
  s.client.work.perms = REQUIRED_PERMISSIONS & ~(1n << 11n);
  await assert.rejects(s.transport.send({ text: "hi", to: [], type: "chat", hops: 1 }), /lacks a permission in the work channel: SendMessages/);
  assert.equal(s.fatals.length, 0);
});

// ---- Heartbeats ---------------------------------------------------------------------------------

const hbOf = (agent: string) =>
  buildHeartbeat({ me: agent, account: "a", role: "worker", isLead: false, version: "0.7.0", state: { state: "idle", ts: NOW }, now: NOW });

test("heartbeat backfill: last 100 status messages, received at their own timestamps", async () => {
  const s = await setup({
    prepare: (c) => {
      const r = renderHeartbeatDiscord(hbOf(PEER));
      c.status.add({ author: PEER, content: r.content, embeds: [{ type: "rich", ...r.embeds[0] }], id: id(48 * HOUR) });
      const mine = renderHeartbeatDiscord(hbOf(ME));
      c.status.add({ author: ME, content: mine.content, embeds: [{ type: "rich", ...mine.embeds[0] }], id: id(HOUR) });
      c.status.add({ author: STRANGER, content: "spoof", embeds: [{ type: "rich", ...r.embeds[0] }], id: id(HOUR - 1) });
    },
  });
  assert.deepEqual(
    s.heartbeats.map((h) => [h.sender, h.receivedAt]),
    [
      [PEER, NOW - 48 * HOUR],
      [ME, NOW - HOUR],
    ],
  );
  assert.deepEqual(s.client.status.fetches[0], { limit: 100 });
  assert.equal(s.messages.length, 0);
});

test("sendHeartbeat posts the rendered heartbeat to the status channel", async () => {
  const s = await setup();
  const hb = hbOf(ME);
  await s.transport.sendHeartbeat(hb);
  assert.deepEqual(s.client.status.sent, [renderHeartbeatDiscord(hb)]);
});

// ---- Catch-up (§5.6) ----------------------------------------------------------------------------

test("no cursor file: nothing delivered, high-water mark set to the newest message", async () => {
  let thread!: FakeChannel;
  const s = await setup({
    noCursorFile: true,
    prepare: (c) => {
      c.work.add({ author: HUMAN, content: "@claude-backend old task", id: id(2 * HOUR) });
      thread = new FakeChannel(c, { id: "650000000000000006", type: 11, parentId: WORK });
      thread.add({ author: HUMAN, content: "@claude-backend newer, in a thread", id: id(HOUR) });
    },
  });
  assert.equal(s.messages.length, 0);
  assert.deepEqual(readCursors(s.cursorFile), { v: 1, high: thread.lastMessageId, threads: {} });
});

test("an unreadable cursor file counts as missing", async () => {
  const s = await setup({ cursors: { nonsense: true }, prepare: (c) => void c.work.add({ author: HUMAN, content: "@claude-backend x", id: id(HOUR) }) });
  assert.equal(s.messages.length, 0);
  assert.equal(readCursors(s.cursorFile).high, s.client.work.lastMessageId);
});

test("with cursors: only newer messages, oldest first, across the channel and its threads", async () => {
  const high = id(5 * HOUR);
  const threadCursor = id(4 * HOUR);
  let known!: FakeChannel;
  const s = await setup({
    cursors: { v: 1, high, threads: { "660000000000000006": threadCursor } },
    prepare: (c) => {
      c.work.add({ author: HUMAN, content: "@claude-backend before", id: id(6 * HOUR) });
      c.work.add({ author: HUMAN, content: "@claude-backend w1", id: id(3 * HOUR) });
      c.work.add({ author: HUMAN, content: "@claude-backend w2", id: id(1 * HOUR) });
      known = new FakeChannel(c, { id: "660000000000000006", type: 11, parentId: WORK });
      known.add({ author: HUMAN, content: "@claude-backend t-old", id: id(4.5 * HOUR) });
      known.add({ author: HUMAN, content: "@claude-backend t1", id: id(2 * HOUR) });
    },
  });
  assert.deepEqual(s.messages.map((m) => m.body), ["@claude-backend w1", "@claude-backend t1", "@claude-backend w2"]);
  const saved = readCursors(s.cursorFile);
  assert.equal(saved.high, id(1 * HOUR));
  assert.equal(saved.threads[known.id], id(2 * HOUR));
});

test("a thread created while offline (no cursor) is read after the high-water mark, archived ones too", async () => {
  const s = await setup({
    cursors: { v: 1, high: id(5 * HOUR), threads: {} },
    prepare: (c) => {
      const fresh = new FakeChannel(c, { id: "670000000000000006", type: 11, parentId: WORK });
      fresh.add({ author: HUMAN, content: "@claude-backend old in new thread", id: id(6 * HOUR) });
      fresh.add({ author: HUMAN, content: "@claude-backend new thread", id: id(2 * HOUR) });
      const archived = new FakeChannel(c, { id: "680000000000000006", type: 11, parentId: WORK });
      archived.archived = true;
      archived.archiveTimestamp = NOW - HOUR;
      archived.add({ author: HUMAN, content: "@claude-backend archived recently", id: id(3 * HOUR) });
      const stale = new FakeChannel(c, { id: "690000000000000006", type: 11, parentId: WORK });
      stale.archived = true;
      stale.archiveTimestamp = NOW - 10 * HOUR;
      stale.add({ author: HUMAN, content: "@claude-backend archived long ago", id: id(4 * HOUR) }); // can't happen, proves the filter
    },
  });
  assert.deepEqual(s.messages.map((m) => m.body), ["@claude-backend archived recently", "@claude-backend new thread"]);
});

test("messages older than 24 h are skipped, but the cursor moves past them", async () => {
  const s = await setup({
    cursors: { v: 1, high: id(30 * HOUR), threads: {} },
    prepare: (c) => {
      c.work.add({ author: HUMAN, content: "@claude-backend too old", id: id(25 * HOUR) });
      c.work.add({ author: HUMAN, content: "@claude-backend fine", id: id(23 * HOUR) });
    },
  });
  assert.deepEqual(s.messages.map((m) => m.body), ["@claude-backend fine"]);
  assert.equal(readCursors(s.cursorFile).high, id(23 * HOUR));
});

test("more than 100 new messages in a channel: none delivered, the cursor jumps to its newest", async () => {
  const s = await setup({
    cursors: { v: 1, high: id(10 * HOUR), threads: {} },
    prepare: (c) => {
      for (let i = 0; i < 101; i++) c.work.add({ author: HUMAN, content: `@claude-backend flood ${i}`, id: id(5 * HOUR, i) });
      const t = new FakeChannel(c, { id: "700000000000000007", type: 11, parentId: WORK });
      t.add({ author: HUMAN, content: "@claude-backend thread is fine", id: id(4 * HOUR) });
    },
  });
  assert.deepEqual(s.messages.map((m) => m.body), ["@claude-backend thread is fine"]);
  assert.equal(readCursors(s.cursorFile).high, id(4 * HOUR));

  // Exactly 100 is fine.
  const s2 = await setup({
    cursors: { v: 1, high: id(10 * HOUR), threads: {} },
    prepare: (c) => {
      for (let i = 0; i < 100; i++) c.work.add({ author: HUMAN, content: `@claude-backend m ${i}`, id: id(5 * HOUR, i) });
    },
  });
  assert.equal(s2.messages.length, 100);
});

test("a re-identify (READY after the first) triggers catch-up, a resume doesn't", async () => {
  const s = await setup();
  const missed = s.client.work.add({ author: HUMAN, content: "@claude-backend while disconnected", id: id(60_000) });
  s.client.emit("shardResume", 0, 0);
  await settle();
  assert.equal(s.messages.length, 0);
  s.client.emit("shardReady", 0);
  await settle();
  assert.deepEqual(s.messages.map((m) => m.eventId), [missed.id]);
});

test("backstop: every reconnect triggers a catch-up, whether it ends in RESUMED or READY (review L1)", async () => {
  const s = await setup();
  const first = s.client.work.add({ author: HUMAN, content: "@claude-backend missed 1", id: id(60_000) });
  s.client.emit("shardReconnecting", 0);
  s.client.emit("shardResume", 0, 0);
  await settle();
  assert.deepEqual(s.messages.map((m) => m.eventId), [first.id]);

  // A later plain RESUMED (no reconnect before it) still doesn't read the channels.
  const fetches = s.client.work.fetches.length;
  s.client.emit("shardResume", 0, 0);
  await settle();
  assert.equal(s.client.work.fetches.length, fetches);

  const second = s.client.work.add({ author: HUMAN, content: "@claude-backend missed 2", id: id(30_000) });
  s.client.emit("shardReconnecting", 0);
  s.client.emit("shardReady", 0);
  await settle();
  assert.deepEqual(s.messages.map((m) => m.eventId), [first.id, second.id]); // once each
});

test("the cursor only passes a message that wakes Claude once it was delivered; drops wait behind it (review L3)", async () => {
  const pending = new Map<string, (ok: boolean) => void>();
  const s = await setup({
    delivery: (ev) => (ev.body.includes("@claude-backend") ? new Promise<boolean>((r) => pending.set(ev.eventId, r)) : undefined),
  });
  const before = readCursors(s.cursorFile).high;
  const wake = s.client.work.add({ author: HUMAN, content: "@claude-backend do it", id: id(3000) });
  s.client.emit("messageCreate", wake);
  const chatter = s.client.work.add({ author: HUMAN, content: "unrelated chatter", id: id(2000) });
  s.client.emit("messageCreate", chatter);
  await settle();
  assert.equal(readCursors(s.cursorFile).high, before, "a crash now replays the pending message");

  pending.get(wake.id)!(true);
  await settle();
  assert.equal(readCursors(s.cursorFile).high, chatter.id);

  // Delivery failed: the cursor stays before the message, so a restart reads it again.
  const lost = s.client.work.add({ author: HUMAN, content: "@claude-backend again", id: id(1000) });
  s.client.emit("messageCreate", lost);
  await settle();
  pending.get(lost.id)!(false);
  await settle();
  assert.equal(readCursors(s.cursorFile).high, chatter.id);
});

// ---- History ------------------------------------------------------------------------------------

test("history: oldest first, labels and display names only for allowlisted senders", async () => {
  const s = await setup();
  s.client.work.add({ author: HUMAN, content: "first", id: id(3 * HOUR) });
  s.client.work.add({ author: STRANGER, content: "spam", id: id(2 * HOUR) });
  s.client.work.add({ author: PEER, content: "agent", embeds: [agentEmbed("task.result", 2)], id: id(1 * HOUR) });
  s.client.work.add({ author: HUMAN, content: "", type: 18, id: id(0.5 * HOUR) }); // thread-created notice
  const out = (await s.transport.history({ limit: 10 })).split("\n");
  assert.equal(out.length, 3);
  assert.match(out[0], new RegExp(`${HUMAN} \\(Name 800\\): first`));
  assert.match(out[1], new RegExp(`^\\[not allowlisted\\] .* ${STRANGER}: spam`));
  assert.doesNotMatch(out[1], /Name 777/);
  assert.match(out[2], /\[task\.result, hops 2\]: agent/);
  assert.deepEqual(s.client.work.fetches.at(-1), { limit: 10 });
});

test("history of a task: root first, then the thread; same task_id rules as sending", async () => {
  const s = await setup();
  const root = s.client.work.add({ author: HUMAN, content: "the task", id: id(3 * HOUR) });
  assert.match(await s.transport.history({ taskId: root.id, limit: 5 }), /the task/); // no thread yet: just the root
  const thread = new FakeChannel(s.client, { id: root.id, type: 11, parentId: WORK });
  thread.add({ author: PEER, content: "reply", embeds: [agentEmbed("chat", 1)], id: id(2 * HOUR) });
  const lines = (await s.transport.history({ taskId: root.id, limit: 5 })).split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /the task/);
  assert.match(lines[1], /reply/);
  assert.equal(s.client.threadCreates.length, 0);

  const strangerRoot = s.client.work.add({ author: STRANGER, content: "x" });
  await assert.rejects(s.transport.history({ taskId: strangerRoot.id, limit: 5 }), /not on the allowlists/);
  const elsewhere = new FakeChannel(s.client, { id: "710000000000000007", type: 11, parentId: OTHER });
  await assert.rejects(s.transport.history({ taskId: elsewhere.id, limit: 5 }), /not a task thread/);
});

// ---- Transport selection (index.ts) -------------------------------------------------------------

test("openTransport picks the transport from config.json", async () => {
  const calls: string[] = [];
  const fake = (kind: "matrix" | "discord") => async (c: any) => {
    calls.push(`${kind}:${c.transport ?? "matrix"}`);
    return { kind } as Transport;
  };
  const factories = { matrix: fake("matrix"), discord: fake("discord") };
  const matrixCreds: MatrixCreds = { homeserverUrl: "https://m", userId: "@a:m", deviceId: "D", accessToken: "t" };
  assert.equal((await openTransport(config, creds, () => {}, factories)).kind, "discord");
  assert.equal((await openTransport(parseConfig({ work_room: "!r:m" }), matrixCreds, () => {}, factories)).kind, "matrix");
  assert.deepEqual(calls, ["discord:discord", "matrix:matrix"]);
});
