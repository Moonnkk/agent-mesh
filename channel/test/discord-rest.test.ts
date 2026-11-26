import assert from "node:assert/strict";
import { test } from "node:test";
import { DANGEROUS_PERMISSIONS, DISCORD_PERMISSIONS, inviteUrl, REQUIRED_PERMISSIONS } from "../src/discord-codec.ts";
import {
  applicationOwner, buildDiscordConfig, checkBot, classifyProblems, ensureMessageContentIntent, quickDefaults, textChannels, waitForGuilds, computeBasePermissions, computeChannelPermissions, createRest, DiscordApiError,
  GATEWAY_MESSAGE_CONTENT, GATEWAY_MESSAGE_CONTENT_LIMITED, messageContentIntentEnabled, otherVisibleChannels, reportChannel,
} from "../src/discord-rest.ts";

const P = DISCORD_PERMISSIONS;
const D = DANGEROUS_PERMISSIONS;
const GUILD = "111111111111111111";
const OWNER = "999999999999999999";
const BOT = "444444444444444444";
const ROLE_A = "500000000000000001";
const ROLE_B = "500000000000000002";
const s = (n: bigint) => n.toString();

const base = {
  guildId: GUILD,
  ownerId: OWNER,
  userId: BOT,
  roles: [
    { id: GUILD, permissions: s(P.ViewChannel | P.ReadMessageHistory) }, // @everyone
    { id: ROLE_A, permissions: s(P.SendMessages) },
    { id: ROLE_B, permissions: s(0n) },
  ],
  memberRoleIds: [ROLE_A],
};

test("base permissions: @everyone plus the member's roles", () => {
  assert.equal(computeBasePermissions({ ...base, overwrites: [] }), P.ViewChannel | P.ReadMessageHistory | P.SendMessages);
});

test("the owner and Administrator get everything", () => {
  const all = computeBasePermissions({ ...base, userId: OWNER, overwrites: [] });
  assert.equal(missingMask(all), 0n);
  const admin = { ...base, roles: [...base.roles, { id: ROLE_B, permissions: s(D.Administrator) }], memberRoleIds: [ROLE_B] };
  // Administrator ignores overwrites that deny View Channel.
  const denied = [{ id: BOT, type: 1, allow: "0", deny: s(P.ViewChannel) }];
  assert.equal(computeChannelPermissions({ ...admin, overwrites: denied }) & P.ViewChannel, P.ViewChannel);
  assert.deepEqual(reportChannel("1", computeChannelPermissions({ ...admin, overwrites: [] })).missing, []);
});
const missingMask = (p: bigint) => REQUIRED_PERMISSIONS & ~p;

test("overwrite order: @everyone, then roles (deny then allow), then the member", () => {
  const ov = (id: string, type: number, allow: bigint, deny: bigint) => ({ id, type, allow: s(allow), deny: s(deny) });
  // @everyone denies Send, role A allows it back, member denies it again.
  assert.equal(computeChannelPermissions({ ...base, overwrites: [ov(GUILD, 0, 0n, P.SendMessages)] }) & P.SendMessages, 0n);
  assert.equal(computeChannelPermissions({ ...base, overwrites: [ov(GUILD, 0, 0n, P.SendMessages), ov(ROLE_A, 0, P.SendMessages, 0n)] }) & P.SendMessages, P.SendMessages);
  assert.equal(
    computeChannelPermissions({ ...base, overwrites: [ov(GUILD, 0, 0n, P.SendMessages), ov(ROLE_A, 0, P.SendMessages, 0n), ov(BOT, 1, 0n, P.SendMessages)] }) & P.SendMessages,
    0n,
  );
});

test("role overwrites combine: one role's allow beats another's deny", () => {
  const withB = { ...base, memberRoleIds: [ROLE_A, ROLE_B] };
  const ov = [
    { id: ROLE_A, type: 0, allow: "0", deny: s(P.EmbedLinks) },
    { id: ROLE_B, type: 0, allow: s(P.EmbedLinks), deny: "0" },
  ];
  assert.equal(computeChannelPermissions({ ...withB, overwrites: ov }) & P.EmbedLinks, P.EmbedLinks);
});

test("overwrites of roles the member doesn't have are ignored; the channel's own overwrites only", () => {
  const ov = [{ id: ROLE_B, type: 0, allow: "0", deny: s(P.ViewChannel) }];
  assert.equal(computeChannelPermissions({ ...base, overwrites: ov }) & P.ViewChannel, P.ViewChannel);
  // No parent lookup: a channel without overwrites gets the base permissions, even under a restrictive category.
  assert.equal(computeChannelPermissions({ ...base, overwrites: [] }), computeBasePermissions({ ...base, overwrites: [] }));
});

test("reportChannel names missing required permissions and dangerous extras", () => {
  const r = reportChannel("1", P.ViewChannel | P.SendMessages | D.ManageMessages | D.MentionEveryone);
  assert.equal(r.visible, true);
  assert.deepEqual(r.missing, ["EmbedLinks", "ReadMessageHistory", "CreatePublicThreads", "SendMessagesInThreads"]);
  assert.deepEqual(r.extra, ["ManageMessages", "MentionEveryone"]);
  assert.deepEqual(reportChannel("1", REQUIRED_PERMISSIONS), { channelId: "1", visible: true, missing: [], extra: [] });
});

test("otherVisibleChannels lists text channels the bot can view, except the mesh ones", () => {
  const hidden = [{ id: GUILD, type: 0, allow: "0", deny: s(P.ViewChannel) }];
  const channels = [
    { id: "2", type: 0, name: "work" },
    { id: "3", type: 0, name: "general" },
    { id: "4", type: 0, name: "secret", permission_overwrites: hidden },
    { id: "5", type: 2, name: "voice" }, // voice, stage and media channels have a text chat too (review L6)
    { id: "7", type: 13, name: "stage" },
    { id: "8", type: 16, name: "media" },
    { id: "9", type: 5, name: "news" },
    { id: "10", type: 15, name: "forum" },
    { id: "6", type: 4, name: "category" },
  ];
  assert.deepEqual(otherVisibleChannels(channels, base, ["2"]), ["#general", "#voice", "#stage", "#media", "#news", "#forum"]);
});

test("Message Content intent: either flag counts", () => {
  assert.equal(messageContentIntentEnabled(0), false);
  assert.equal(messageContentIntentEnabled(1 << 12), false); // presence intent only
  assert.equal(messageContentIntentEnabled(GATEWAY_MESSAGE_CONTENT), true);
  assert.equal(messageContentIntentEnabled(GATEWAY_MESSAGE_CONTENT_LIMITED | (1 << 12)), true);
});

test("classifyProblems: bots in humans and humans in agents are errors", () => {
  assert.deepEqual(classifyProblems([{ id: "a", bot: true }], [{ id: "b", bot: false }]), []);
  const out = classifyProblems([{ id: "a", bot: false }, { id: "x", missing: true }], [{ id: "b", bot: true }]);
  assert.equal(out.length, 3);
  assert.match(out[0], /allowed_agents: a is a human/);
  assert.match(out[2], /allowed_humans: b is a bot.*hop limit/);
});

test("config has the §7.1 shape and the Matrix defaults", () => {
  const cfg = buildDiscordConfig({
    guildId: GUILD, workChannel: "222222222222222222", statusChannel: "333333333333333333",
    humans: ["555555555555555555"], agents: [BOT, "666666666666666666"], role: "backend", isLead: false, account: "anna", me: BOT,
  });
  assert.deepEqual(cfg, {
    transport: "discord", guild_id: GUILD, work_room: "222222222222222222", status_room: "333333333333333333",
    role: "backend", is_lead: false, account: "anna", allowed_agents: ["666666666666666666"], allowed_humans: ["555555555555555555"],
    max_hops: 6, debounce_ms: 1500, max_backlog: 10, send_rate_per_min: 10, heartbeat_interval_s: 300, handoff_at_pct: 90,
  });
  const noStatus = buildDiscordConfig({ guildId: GUILD, workChannel: "222222222222222222", humans: [], agents: [], role: "worker", isLead: true, account: "", me: BOT });
  assert.equal("status_room" in noStatus, false);
  assert.throws(() => buildDiscordConfig({ guildId: GUILD, workChannel: "222222222222222222", humans: ["@anna:server"], agents: [], role: "w", isLead: false, account: "", me: BOT }), /Not a Discord user ID/);
  assert.throws(() => buildDiscordConfig({ guildId: "abc", workChannel: "1", humans: [], agents: [], role: "w", isLead: false, account: "", me: BOT }), /Server ID/);
});

test("invite URL: full permissions on a dedicated server, none on a shared one", () => {
  assert.match(inviteUrl("123", { sharedServer: false }), /permissions=309237730304$/);
  assert.match(inviteUrl("123", { sharedServer: true }), /permissions=0$/);
});

// ---- REST with a fake fetch ---------------------------------------------------------------------
const TOKEN = "fake-token-never-real.AbCdEf.0123456789012345678901234567";
type Call = { url: string; auth: string | null; method: string; body?: any; contentType?: string };
function fakeFetch(answers: { status: number; body?: unknown }[]) {
  const calls: Call[] = [];
  const fn = async (url: any, init: any) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization ?? null, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined, contentType: init?.headers?.["Content-Type"] });
    const a = answers.shift() ?? { status: 500 };
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status, headers: { "content-type": "application/json" } });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}

test("checkBot reads the bot, the application and the intent flags", async () => {
  const f = fakeFetch([
    { status: 200, body: { id: BOT, username: "claude-backend" } },
    { status: 200, body: { id: "777777777777777777", flags: GATEWAY_MESSAGE_CONTENT_LIMITED, bot_public: true } },
  ]);
  const bot = await checkBot(createRest({ token: TOKEN, fetch: f.fn }));
  assert.deepEqual(bot, { userId: BOT, username: "claude-backend", applicationId: "777777777777777777", flags: GATEWAY_MESSAGE_CONTENT_LIMITED, intentOk: true, isPublic: true });
  assert.deepEqual(f.calls.map((c) => c.url), ["https://discord.com/api/v10/users/@me", "https://discord.com/api/v10/applications/@me"]);
  assert.equal(f.calls[0].auth, `Bot ${TOKEN}`);
});

test("401 says the token is invalid or reset", async () => {
  const f = fakeFetch([{ status: 401, body: { message: "401: Unauthorized" } }]);
  await assert.rejects(checkBot(createRest({ token: TOKEN, fetch: f.fn })), /invalid or was reset/);
});

test("429 waits retry_after once, then succeeds; a second 429 fails", async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  const ok = fakeFetch([{ status: 429, body: { retry_after: 1.5 } }, { status: 200, body: { id: "1" } }]);
  assert.deepEqual(await createRest({ token: TOKEN, fetch: ok.fn, sleep }).get("/users/@me"), { id: "1" });
  assert.deepEqual(waits, [1500]);
  const bad = fakeFetch([{ status: 429, body: { retry_after: 1 } }, { status: 429, body: { retry_after: 1 } }]);
  await assert.rejects(createRest({ token: TOKEN, fetch: bad.fn, sleep }).get("/guilds/1"), (e: any) => e instanceof DiscordApiError && e.status === 429);
});

test("errors name the endpoint and never contain the token", async () => {
  const f = fakeFetch([{ status: 403, body: { message: "Missing Access" } }]);
  const err: any = await createRest({ token: TOKEN, fetch: f.fn }).get("/guilds/123").catch((e) => e);
  assert.match(err.message, /403 for GET \/guilds\/123: Missing Access/);
  assert.equal(err.message.includes(TOKEN), false);
  assert.equal(String(err.stack).includes(TOKEN), false);
});

test("nothing is logged while talking to Discord", async () => {
  const seen: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...a: unknown[]) => void seen.push(a.join(" "));
  try {
    const f = fakeFetch([{ status: 200, body: { id: BOT, username: "b" } }, { status: 200, body: { id: "7", flags: GATEWAY_MESSAGE_CONTENT } }]);
    await checkBot(createRest({ token: TOKEN, fetch: f.fn }));
    await createRest({ token: TOKEN, fetch: fakeFetch([{ status: 500 }]).fn }).get("/x").catch(() => {});
  } finally {
    Object.assign(console, orig);
  }
  assert.equal(seen.some((l) => l.includes(TOKEN)), false);
});

// ---- Quick setup ---------------------------------------------------------------------------------
const APP = "https://discord.com/api/v10/applications/@me";

test("intent: PATCH sends the current flags plus the limited intent, then confirms by reading again", async () => {
  const f = fakeFetch([{ status: 200, body: {} }, { status: 200, body: { flags: (1 << 5) | GATEWAY_MESSAGE_CONTENT_LIMITED } }]);
  assert.equal(await ensureMessageContentIntent(createRest({ token: TOKEN, fetch: f.fn }), 1 << 5), true);
  assert.deepEqual(f.calls.map((c) => [c.method, c.url]), [["PATCH", APP], ["GET", APP]]);
  assert.deepEqual(f.calls[0].body, { flags: (1 << 5) | GATEWAY_MESSAGE_CONTENT_LIMITED });
  assert.equal(f.calls[0].contentType, "application/json");
  assert.equal(f.calls[0].auth, `Bot ${TOKEN}`);
});

test("intent: a refused PATCH, or a flag that did not stick, gives false", async () => {
  const refused = fakeFetch([{ status: 400, body: { message: "Invalid Form Body" } }]);
  assert.equal(await ensureMessageContentIntent(createRest({ token: TOKEN, fetch: refused.fn }), 0), false);
  const ignored = fakeFetch([{ status: 200, body: {} }, { status: 200, body: { flags: 0 } }]);
  assert.equal(await ensureMessageContentIntent(createRest({ token: TOKEN, fetch: ignored.fn }), 0), false);
});

test("intent: already enabled means no request at all", async () => {
  const f = fakeFetch([]);
  assert.equal(await ensureMessageContentIntent(createRest({ token: TOKEN, fetch: f.fn }), GATEWAY_MESSAGE_CONTENT), true);
  assert.equal(f.calls.length, 0);
});

test("a PATCH error names the method and endpoint and never contains the token", async () => {
  const f = fakeFetch([{ status: 403, body: { message: "Missing Access" } }]);
  const err: any = await createRest({ token: TOKEN, fetch: f.fn }).patch("/applications/@me", { flags: 1 }).catch((e) => e);
  assert.match(err.message, /403 for PATCH \/applications\/@me: Missing Access/);
  assert.equal(err.message.includes(TOKEN), false);
  assert.equal(String(err.stack).includes(TOKEN), false);
});

test("a PATCH waits once on 429 and resends the same body", async () => {
  const waits: number[] = [];
  const f = fakeFetch([{ status: 429, body: { retry_after: 2 } }, { status: 200, body: { ok: true } }]);
  const rest = createRest({ token: TOKEN, fetch: f.fn, sleep: async (ms) => void waits.push(ms) });
  assert.deepEqual(await rest.patch("/applications/@me", { flags: 7 }), { ok: true });
  assert.deepEqual(waits, [2000]);
  assert.deepEqual(f.calls.map((c) => c.body), [{ flags: 7 }, { flags: 7 }]);
});

test("owner: user-owned and team-owned applications", () => {
  assert.deepEqual(applicationOwner({ owner: { id: "11", username: "anna" } }), { id: "11", username: "anna" });
  const team = { owner: { id: "99", username: "team-bot" }, team: { owner_user_id: "22", members: [{ user: { id: "33", username: "ben" } }, { user: { id: "22", username: "carla" } }] } };
  assert.deepEqual(applicationOwner(team), { id: "22", username: "carla" });
  assert.equal(applicationOwner({ team: { owner_user_id: "5", members: [] } }), undefined);
  assert.equal(applicationOwner({}), undefined);
});

test("checkBot carries the owner", async () => {
  const f = fakeFetch([
    { status: 200, body: { id: BOT, username: "b" } },
    { status: 200, body: { id: "7", flags: 0, owner: { id: "11", username: "anna" } } },
  ]);
  const bot = await checkBot(createRest({ token: TOKEN, fetch: f.fn }));
  assert.deepEqual(bot.owner, { id: "11", username: "anna" });
  assert.equal(bot.intentOk, false);
});

test("defaults: worker, not lead, account is the owner's username", () => {
  assert.deepEqual(quickDefaults({ id: "11", username: "anna" }), { role: "worker", isLead: false, account: "anna" });
  assert.deepEqual(quickDefaults(), { role: "worker", isLead: false, account: "" });
});

test("only plain text channels are offered, in server order", () => {
  const channels = [
    { id: "1", type: 4, name: "Category", position: 0 },
    { id: "2", type: 0, name: "work", position: 3 },
    { id: "3", type: 2, name: "voice", position: 1 },
    { id: "4", type: 0, name: "status", position: 2 },
    { id: "5", type: 15, name: "forum", position: 4 },
  ];
  assert.deepEqual(textChannels(channels), [{ id: "4", name: "status" }, { id: "2", name: "work" }]);
});

test("waiting for the bot's first server: asks again until /users/@me/guilds is not empty", async () => {
  const f = fakeFetch([{ status: 200, body: [] }, { status: 200, body: [] }, { status: 200, body: [{ id: GUILD, name: "Mesh", icon: null }] }]);
  let asked = 0;
  const guilds = await waitForGuilds(createRest({ token: TOKEN, fetch: f.fn }), async () => (asked++, true));
  assert.deepEqual(guilds, [{ id: GUILD, name: "Mesh" }]);
  assert.equal(asked, 2);
  assert.equal(f.calls[0].url, "https://discord.com/api/v10/users/@me/guilds");
});

test("waiting for the bot's first server: giving up returns undefined", async () => {
  const f = fakeFetch([{ status: 200, body: [] }]);
  assert.equal(await waitForGuilds(createRest({ token: TOKEN, fetch: f.fn }), async () => false), undefined);
});
