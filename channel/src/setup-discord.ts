// The Discord path of `npm run setup` (docs/discord.md §7.2). Talks to Discord over REST only.
//
// 1. Asks for the bot token (hidden), checks it, reads the bot's IDs, switches the Message Content intent on if it can.
// 2. Prints the invite URL and waits until the bot is in a server.
// 3. Lets the user pick server and channels by name; proposes the application's owner as the allowed human.
// 4. Writes creds.json and config.json (§7.1), checks that allowed agents are bots and allowed humans are not.
// 5. Checks the bot's effective permissions in both channels, and on a shared server what else it can see.
// 6. Prepares the project the agent works in (runs init-project), default <repo>/sandbox/discord-test.
//
// Safe to run again: existing creds and config are kept.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inviteUrl } from "./discord-codec.ts";
import {
  buildDiscordConfig, checkBot, checkChannel, classifyProblems, createRest, DiscordApiError, ensureMessageContentIntent, fetchGuildContext,
  fetchUserKind, INTENT_HELP, otherVisibleChannels, quickDefaults, textChannels, waitForGuilds, type BotInfo, type Guild, type GuildContext, type Rest,
} from "./discord-rest.ts";
import { ask, choose, homeFlag, list, prepareProject } from "./prompt.ts";
import { acquireLock, parseConfig, paths, readJson, writePrivateJson, type Config, type DiscordCreds } from "./state.ts";

async function getBot(): Promise<{ creds: DiscordCreds; rest: Rest; bot: BotInfo }> {
  if (fs.existsSync(paths.creds)) {
    const raw = readJson<Record<string, unknown>>(paths.creds);
    if (raw.transport !== "discord") throw new Error(`${paths.creds} is for ${raw.transport ?? "matrix"}, not discord. Use a different state folder (AGENT_MESH_HOME) for a Discord bot.`);
    const creds = raw as unknown as DiscordCreds;
    const rest = createRest({ token: creds.token });
    try {
      const bot = await checkBot(rest);
      console.log(`Bot: ${bot.username} (${bot.userId}), already set up.`);
      return { creds, rest, bot };
    } catch (e: any) {
      if (!/invalid or was reset/.test(e?.message)) throw e;
      console.log(`${e.message}\n`);
    }
  }
  console.log("Paste the bot's token (Developer Portal → your application → Bot → Reset Token). It is stored only in creds.json.\n");
  const token = await ask("Bot token (not shown): ", { hidden: true });
  if (!token) throw new Error("A bot token is required.");
  const rest = createRest({ token });
  const bot = await checkBot(rest);
  const creds: DiscordCreds = { transport: "discord", token, applicationId: bot.applicationId, userId: bot.userId };
  writePrivateJson(paths.creds, creds);
  console.log(`Token works: bot ${bot.username} (${bot.userId}). Saved to ${paths.creds}.\n`);
  return { creds, rest, bot };
}

function portalReminder(): void {
  console.log(`
Check these once, per bot (details in SETUP.md):
  Developer Portal: Public Bot OFF, Requires OAuth2 Code Grant OFF, Installation → User Install OFF and
    Install Link "None", only the Message Content intent ON. Own the application through a Discord Team (2FA on).
  Server: the status channel read-only for humans, "Use External Apps" denied in the mesh channels,
    Manage Webhooks and Manage Messages only for admins.`);
}

// Server, channels and people are picked by name; role, lead and account label get defaults (edit config.json to change them).
async function writeConfig(rest: Rest, bot: BotInfo, guilds: Guild[]): Promise<void> {
  console.log("\nNo config.json yet. Pick the server and the channels:");
  let guild = guilds[0];
  if (guilds.length === 1) console.log(`\nThe bot is in one server: ${guild.name}. Using it.`);
  else guild = guilds[(await choose("Which server is the mesh in?", guilds.map((g) => g.name)))!];

  const channels = textChannels(await rest.get<any[]>(`/guilds/${guild.id}/channels`));
  if (!channels.length) throw new Error(`The bot sees no text channel in ${guild.name}. Create one, make sure the bot can view it, and run \`npm run setup\` again.`);
  const work = channels[(await choose("Which channel is the work channel?", channels.map((c) => `#${c.name}`), { confirmOnly: true }))!];
  const others = channels.filter((c) => c.id !== work.id);
  const statusIndex = others.length ? await choose("Status channel (heartbeats and usage; optional):", others.map((c) => `#${c.name}`), { skippable: true }) : undefined;
  const status = statusIndex === undefined ? undefined : others[statusIndex];

  const humans: string[] = [];
  if (bot.owner && !(await ask(`\nAllow ${bot.owner.username} (${bot.owner.id}) to wake this agent? [Y/n]: `)).toLowerCase().startsWith("n")) humans.push(bot.owner.id);
  humans.push(...list(await ask("Other people who may wake it (user IDs, comma-separated, Enter for none): ")));
  if (!humans.length) throw new Error("Nobody may wake this agent. Run `npm run setup` again and allow at least one person (Discord: Developer Mode, right-click a name, Copy User ID).");
  const agents = list(await ask("Other agents (bot user IDs, comma-separated, Enter for none): "));

  const defaults = quickDefaults(bot.owner);
  writePrivateJson(paths.config, buildDiscordConfig({ guildId: guild.id, workChannel: work.id, statusChannel: status?.id, humans, agents, ...defaults, me: bot.userId }));
  console.log(`Wrote ${paths.config}: #${work.name}${status ? ` and #${status.name}` : ""} in ${guild.name}, role ${defaults.role}, account "${defaults.account}". Edit it to change role, lead or account.`);
}

// <repo root>/sandbox/discord-test; sandbox/ is gitignored.
const defaultProjectFolder = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "sandbox", "discord-test");

// Opens the invite page and waits until the bot is in a server. No server ID needed.
async function waitForFirstGuild(rest: Rest, url: string): Promise<Guild[] | undefined> {
  console.log(`\nOpen this link, pick your server and confirm:\n\n  ${url}\n`);
  return waitForGuilds(rest, async () => {
    if (!process.stdin.isTTY) return false;
    console.log("\nThe bot is not in any server yet.");
    return (await ask("Press Enter when the bot has joined, or type 'later' to skip: ")).toLowerCase() !== "later";
  });
}

// Returns the problems found; an empty list means all good.
async function checkAllowlists(rest: Rest, config: Config): Promise<string[]> {
  const kinds = (ids: string[]) => Promise.all(ids.map((id) => fetchUserKind(rest, id)));
  return classifyProblems(await kinds(config.allowedAgents), await kinds(config.allowedHumans));
}

// Waits until the bot is in the server. Returns false if the user skipped or there is no terminal.
async function waitForInvite(rest: Rest, guildId: string, url: string): Promise<boolean> {
  for (;;) {
    try {
      await rest.get(`/guilds/${guildId}`);
      console.log("The bot is in the server.");
      return true;
    } catch (e) {
      if (!(e instanceof DiscordApiError) || ![403, 404].includes(e.status)) throw e;
    }
    if (!process.stdin.isTTY) return false;
    console.log(`\nThe bot is not in server ${guildId} yet. Open this link, pick the server and confirm:\n\n  ${url}\n`);
    const answer = await ask("Press Enter when the bot has joined, or type 'later' to skip: ");
    if (answer.toLowerCase() === "later") return false;
  }
}

// The question asks whether the server is dedicated, so only an explicit "no" means shared (Enter = dedicated).
export const isSharedAnswer = (answer: string): boolean => answer.trim().toLowerCase().startsWith("n");
const askShared = async () => isSharedAnswer(await ask("Is this server only for you and the bots? [Y/n]: "));

// Checks config.json against Discord. Returns true if there is an error (details go into `todo`).
async function checkSetup(rest: Rest, creds: DiscordCreds, bot: BotInfo, shared: boolean | undefined, todo: string[]): Promise<boolean> {
  let failed = false;
  const raw = readJson<Record<string, unknown>>(paths.config);
  if ((raw.transport ?? "matrix") !== "discord") throw new Error(`${paths.config} is for ${raw.transport ?? "matrix"}, not discord.`);
  const config = parseConfig(raw);
  if (!config.guildId) throw new Error(`${paths.config}: "guild_id" is required for Discord.`);

  const problems = await checkAllowlists(rest, config);
  if (problems.length) throw new Error(`Fix ${paths.config}:\n- ${problems.join("\n- ")}`);
  console.log("Allowlists: agents are bots, humans are not.");

  shared ??= process.stdin.isTTY ? await askShared() : false;
  const url = inviteUrl(creds.applicationId, { sharedServer: shared });
  const joined = await waitForInvite(rest, config.guildId, url);
  if (!joined) {
    todo.push(`Invite the bot: ${url}\n   On a shared server, then give it the permissions on the mesh category (SETUP.md). Then run \`npm run setup\` again to check.`);
    return failed;
  }
  const channelIds = [config.workRoom, config.statusRoom].filter(Boolean) as string[];
  const ctx: GuildContext = await fetchGuildContext(rest, config.guildId, bot.userId);
  for (const id of channelIds) {
    const r = await checkChannel(rest, ctx, id);
    if (r.problem) { console.log(`✗ Channel ${id}: ${r.problem}.`); failed = true; todo.push(`Fix channel ${id}: ${r.problem}.`); }
    if (r.missing.length && !(r.problem && !r.visible)) { console.log(`✗ Channel ${id}: the bot lacks ${r.missing.join(", ")}.`); failed = true; todo.push(`Give the bot ${r.missing.join(", ")} in channel ${id}.`); }
    if (r.extra.length) console.log(`⚠ Channel ${id}: the bot has ${r.extra.join(", ")}. Remove it: the agent doesn't need it.`);
    if (!r.problem && !r.missing.length) console.log(`Channel ${id}: permissions OK${r.extra.length ? ", with the warning above" : ""}.`);
  }
  if (shared) {
    const channels = await rest.get<any[]>(`/guilds/${config.guildId}/channels`);
    const others = otherVisibleChannels(channels, ctx, channelIds);
    if (others.length) console.log(`⚠ The bot can also see: ${others.join(", ")}. On a shared server it should see only the mesh channels: deny View Channel for it elsewhere.`);
    else console.log("The bot can see no other text channel.");
  }
  return failed;
}

export async function setupDiscord(): Promise<void> {
  const release = acquireLock();
  const todo: string[] = [];
  let failed = false;
  try {
    const { creds, rest, bot } = await getBot();
    if (!bot.intentOk) {
      if (!(await ensureMessageContentIntent(rest, bot.flags))) throw new Error(INTENT_HELP);
      console.log("Message Content intent: switched on.");
    }
    if (bot.isPublic) console.log("⚠ This application is a Public Bot: anyone can add it to their servers. Turn Public Bot off (Developer Portal → Bot).");

    let shared: boolean | undefined;
    if (!fs.existsSync(paths.config)) {
      shared = process.stdin.isTTY ? await askShared() : false;
      const url = inviteUrl(creds.applicationId, { sharedServer: shared });
      const guilds = await waitForFirstGuild(rest, url);
      if (guilds) await writeConfig(rest, bot, guilds);
      else todo.push(`Invite the bot: ${url}\n   On a shared server, then give it the permissions on the mesh category (SETUP.md). Then run \`npm run setup\` again.`);
    }
    if (fs.existsSync(paths.config)) failed = await checkSetup(rest, creds, bot, shared, todo);

    portalReminder();
    const projectReady = await prepareProject(defaultProjectFolder());
    if (!projectReady) todo.push(`Prepare the agent's project: npm run init-project -- <project folder>${homeFlag()}`);

    console.log(todo.length ? "\nSetup done, except for:\n" : "\nSetup done. Start the agent with the command shown above.");
    todo.forEach((t, i) => console.log(`${i + 1}. ${t}`));
    console.log("");
  } finally {
    release();
  }
  process.exit(failed ? 1 : 0);
}

