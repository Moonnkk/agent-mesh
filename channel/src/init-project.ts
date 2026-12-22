// Prepares a project folder for an agent:  npm run init-project -- <project folder> [--home <dir>] [--lead | --worker]
//                                           [--agent claude-code | antigravity]
//
// For an Antigravity agent (docs/antigravity.md §5) it writes only AGENTS.md (the rules, between markers), the
// runner's agent file .agents/agents/agent-mesh.md and a start script in the bot's state folder, and sets "agent" and "acp_command" in config.json. The rest of this
// comment is about Claude Code agents.
//
// Writes or merges, keeping what is already there:
//   .mcp.json                     the `mesh` channel server
//   .claude/settings.local.json   tool permissions, deny rules for the bot state folder, statusline, busy/idle hooks
//   CLAUDE.local.md               imports the agent rules (agents/agent.md, plus lead.md for the lead)
//   start-agent.cmd / .sh         starts Claude Code with the channel
//
// Also migrates a project from before the rename (`matrix` server and tools, discord.md §3.6).
//
// They hold paths of this machine, so in a git repository the ones created here are
// added to .git/info/exclude. Run `npm run setup` first: lead or worker comes from config.json.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  findClaude,
  mergeMcp,
  mergeRules,
  mergeSettings,
  oldPermissionsIn,
  START_ARGS,
  START_MARKER,
  startScript,
  startsOldServer,
  type ScaffoldOptions,
} from "./scaffold.ts";

// A problem the user can fix. Thrown instead of process.exit(), which crashes Node on Windows this early (libuv assertion).
class Problem extends Error {}

function readJsonFile(file: string): Record<string, any> | undefined {
  if (!fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Problem(`${file} exists but is not valid JSON. Fix or remove it, then run this again.`);
  }
}

// For files we only read and warn about: never fail on them.
function readJsonQuietly(file: string): Record<string, any> | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string) => args.includes(name);
  const homeIndex = args.indexOf("--home");
  const homeArg = homeIndex >= 0 ? args[homeIndex + 1] : undefined;
  const agentIndex = args.indexOf("--agent");
  const agentArg = agentIndex >= 0 ? args[agentIndex + 1] : undefined;
  const valueAt = (i: number) => (homeIndex >= 0 && i === homeIndex + 1) || (agentIndex >= 0 && i === agentIndex + 1);
  const project = args.find((a, i) => !a.startsWith("--") && !valueAt(i));

  if (!project) throw new Problem("Usage: npm run init-project -- <project folder> [--home <bot state dir>] [--lead | --worker] [--agent claude-code | antigravity]");
  if (homeIndex >= 0 && !homeArg) throw new Problem("--home needs a folder.");
  if (agentIndex >= 0 && agentArg !== "claude-code" && agentArg !== "antigravity") throw new Problem("--agent must be claude-code or antigravity.");
  const projectDir = path.resolve(project);
  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) throw new Problem(`${projectDir} is not a folder. Create it first.`);

  // --home overrides AGENT_MESH_HOME for reading config.json, the same way statusline.ts does it.
  if (homeArg) process.env.AGENT_MESH_HOME = path.resolve(homeArg);
  const customHome = process.env.AGENT_MESH_HOME ? path.resolve(process.env.AGENT_MESH_HOME) : undefined;
  const { paths, readJsonOrUndefined } = await import("./state.ts");

  const config = readJsonOrUndefined<Record<string, unknown>>(paths.config);
  if ((agentArg ?? config?.agent) === "antigravity") return initAntigravity(projectDir, paths, config);
  if (config?.agent === "antigravity" && agentArg === "claude-code") {
    throw new Problem(`${paths.config} is set up for an Antigravity agent ("agent": "antigravity"). Use another bot state folder (--home) for a Claude Code agent.`);
  }
  const lead = flag("--lead") || (!flag("--worker") && config?.is_lead === true);

  const channelDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const options: ScaffoldOptions = { channelDir, agentsDir: path.resolve(channelDir, "../agents"), home: customHome, stateDir: paths.home, lead };

  // Read and merge everything before writing anything, so a broken file stops us with nothing half-done.
  const { mcp, removedOld, foreignOld } = mergeMcp(readJsonFile(path.join(projectDir, ".mcp.json")), options);
  const { settings, replacedStatusLine, removedPermissions, droppedApproval } = mergeSettings(
    readJsonFile(path.join(projectDir, ".claude/settings.local.json")),
    options,
    { dropOldApproval: !foreignOld },
  );
  const rulesFile = path.join(projectDir, "CLAUDE.local.md");
  const rules = mergeRules(fs.existsSync(rulesFile) ? fs.readFileSync(rulesFile, "utf8") : undefined, options);

  const claude = findClaude({
    platform: process.platform,
    pathVar: process.env.PATH ?? "",
    home: os.homedir(),
    localAppData: process.env.LOCALAPPDATA,
    exists: (file) => fs.existsSync(file),
  });
  const start = startScript(process.platform, claude.command);
  const startFile = path.join(projectDir, start.name);
  const existingStart = fs.existsSync(startFile) ? fs.readFileSync(startFile, "utf8") : undefined;
  const startIsOurs = existingStart === undefined || existingStart.includes(START_MARKER);

  const created: string[] = [];
  const write = (relative: string, content: string): void => {
    const file = path.join(projectDir, relative);
    const isNew = !fs.existsSync(file);
    if (isNew) created.push(relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    console.log(`  ${isNew ? "created" : "updated"} ${relative}`);
  };
  const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

  console.log(`Preparing ${projectDir} for a ${lead ? "lead" : "worker"} agent (bot state: ${paths.home}):\n`);
  write(".mcp.json", json(mcp));
  write(".claude/settings.local.json", json(settings));
  write("CLAUDE.local.md", rules);
  if (startIsOurs) {
    write(start.name, start.content);
    if (process.platform !== "win32") fs.chmodSync(startFile, 0o755);
  } else {
    console.log(`  kept ${start.name} (not written by this command)`);
  }

  // Keep the machine-specific files we created out of git, without touching the shared .gitignore.
  const exclude = path.join(projectDir, ".git/info/exclude");
  const inGit = fs.existsSync(path.join(projectDir, ".git/info"));
  if (inGit) {
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
    const lines = current.split(/\r?\n/);
    const missing = created.map((f) => `/${f}`).filter((l) => !lines.includes(l));
    if (missing.length) {
      fs.writeFileSync(exclude, current + (current && !current.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
      console.log(`  added to .git/info/exclude: ${missing.join(", ")}`);
    }
  }

  console.log("");
  // Migration from the `matrix` names (discord.md §3.6).
  if (removedOld) console.log("Migrated: removed the old `matrix` server from .mcp.json; the channel is now the `mesh` server.\n");
  if (foreignOld) console.log("Warning: .mcp.json has a server named `matrix` that isn't this channel. It was left alone; check that you still want it.\n");
  if (removedPermissions.length) console.log(`Migrated: removed the old permissions ${removedPermissions.join(", ")} from .claude/settings.local.json.\n`);
  if (droppedApproval) console.log("Migrated: removed the approval for the old `matrix` server from .claude/settings.local.json.\n");
  const elsewhere = [
    [path.join(projectDir, ".claude/settings.json"), ".claude/settings.json"],
    [path.join(os.homedir(), ".claude/settings.json"), "~/.claude/settings.json"],
  ] as const;
  for (const [file, label] of elsewhere) {
    const old = oldPermissionsIn(readJsonQuietly(file));
    if (old.length) console.log(`Warning: ${label} still allows ${old.join(", ")}. Remove them there by hand (this command doesn't change that file).\n`);
  }
  if (removedOld || removedPermissions.length || droppedApproval) {
    console.log(
      "Note: ~/.claude.json may still hold an approval for a server named `matrix` in this project. It would auto-approve an " +
        "unrelated future server of that name; remove it there, or run `claude mcp reset-project-choices` in this folder.\n",
    );
  }
  if (!startIsOurs && startsOldServer(existingStart!)) {
    console.error(`Error: ${start.name} wasn't written by this command and still starts \`server:matrix\`. Change it to \`${START_ARGS}\`, or delete it and run this again.\n`);
    process.exitCode = 1;
  }

  if (replacedStatusLine) console.log(`Note: replaced the previous statusline command (${replacedStatusLine}). The channel needs its own to read usage.\n`);
  if (inGit && !created.includes(".mcp.json")) console.log("Note: .mcp.json existed already and now holds a path of this machine. Don't commit that change if the file is shared.\n");
  if (!config) console.log(`Note: no ${paths.config} yet. Run \`npm run setup\` before starting the agent.\n`);
  if (!claude.found) console.log("Note: couldn't find the `claude` command. Install Claude Code, or put the full path to it into the start script.\n");
  const startCommand = process.platform === "win32" ? `.\\${start.name}` : `./${start.name}`;
  console.log(`Start the agent in that folder with:\n\n   ${startIsOurs ? startCommand : `claude ${START_ARGS}`}\n`);
  console.log("On the first start, Claude Code asks you to confirm the development channel, the `mesh` MCP server and the imported rule files.");
}

// docs/antigravity.md §5: AGENTS.md rules, config keys, start script in the state folder, start checks.
async function initAntigravity(projectDir: string, paths: { home: string; config: string }, config: Record<string, unknown> | undefined): Promise<void> {
  const { checkAgySettings, checkFolders, checkGitCommands, checkRunnerConfig } = await import("./acp-checks.ts");
  const { PROFILE_REL, profilePath, writeAgentProfile } = await import("./acp-profile.ts");
  const { parseConfig, writeJsonAtomic } = await import("./state.ts");
  const { acpStartScript, findAgy, mergeAgentsRules } = await import("./scaffold-acp.ts");
  if (!config) throw new Problem(`No ${paths.config} yet. Run \`npm run setup\` first (Discord, your own bot), then this again.`);
  if (config.transport !== "discord") throw new Problem("Antigravity agents work on Discord only for now. Set the bot up for Discord with `npm run setup`.");

  const channelDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const project = fs.realpathSync(projectDir);
  const agy =
    typeof config.acp_command === "string" && path.isAbsolute(config.acp_command) && fs.existsSync(config.acp_command)
      ? config.acp_command
      : findAgy({
          platform: process.platform,
          pathVar: process.env.PATH ?? "",
          home: os.homedir(),
          localAppData: process.env.LOCALAPPDATA,
          exists: (f) => fs.existsSync(f),
          realpath: (f) => fs.realpathSync(f),
          readdir: (d) => fs.readdirSync(d),
        });

  // Read and merge everything before writing anything.
  const rulesFile = path.join(project, "AGENTS.md");
  const rules = fs.readFileSync(path.resolve(channelDir, "../agents/antigravity.md"), "utf8");
  const agentsMd = mergeAgentsRules(fs.existsSync(rulesFile) ? fs.readFileSync(rulesFile, "utf8") : undefined, rules);
  const newConfig = { ...config, agent: "antigravity", ...(agy ? { acp_command: agy } : {}) };
  let parsed: ReturnType<typeof parseConfig>;
  try {
    parsed = parseConfig(newConfig, paths.config);
  } catch (e: any) {
    throw new Problem(e?.message ?? String(e));
  }
  const start = acpStartScript(process.platform, { node: process.execPath, runner: path.join(channelDir, "src", "acp-runner.ts"), project, stateDir: paths.home });
  const startFile = path.join(paths.home, start.name);

  console.log(`Preparing ${project} for an Antigravity agent (bot state: ${paths.home}):\n`);
  const createdRules = !fs.existsSync(rulesFile);
  fs.writeFileSync(rulesFile, agentsMd);
  console.log(`  ${createdRules ? "created" : "updated"} AGENTS.md (the agent-mesh rules, between markers)`);
  writeJsonAtomic(paths.config, newConfig);
  console.log(`  updated ${paths.config}: "agent": "antigravity"${agy ? `, "acp_command": ${agy}` : ""}`);
  const createdProfile = !fs.existsSync(profilePath(project));
  writeAgentProfile(project, { commands: parsed.acpCommands });
  const shell = parsed.acpCommands.length ? `the file tools and ${parsed.acpCommands.length} shell command(s) from acp_commands` : "only the file tools";
  console.log(`  ${createdProfile ? "wrote" : "checked"} ${PROFILE_REL.join("/")} (the runner's agent: ${shell})`);
  fs.writeFileSync(startFile, start.content);
  if (process.platform !== "win32") fs.chmodSync(startFile, 0o755);
  console.log(`  wrote ${startFile}`);
  const exclude = path.join(project, ".git/info/exclude");
  const toExclude = [...(createdRules ? ["/AGENTS.md"] : []), ...(createdProfile ? ["/" + PROFILE_REL.join("/")] : [])];
  if (toExclude.length && fs.existsSync(path.dirname(exclude))) {
    const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
    const missing = toExclude.filter((e) => !current.split(/\r?\n/).includes(e));
    if (missing.length) {
      fs.writeFileSync(exclude, current + (current && !current.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
      console.log(`  added to .git/info/exclude: ${missing.map((e) => e.slice(1)).join(", ")}`);
    }
  }
  console.log("");

  const problems = [
    ...checkRunnerConfig(parsed),
    ...checkFolders({ project, command: parsed.acpCommand, installDir: path.resolve(channelDir, ".."), stateDir: paths.home }),
    ...checkGitCommands({ project, commands: parsed.acpCommands }),
    ...checkAgySettings({ geminiHome: path.join(os.homedir(), ".gemini"), project }),
  ];
  if (!agy) problems.unshift("Couldn't find agy.exe. Install the Antigravity CLI (winget install Google.AntigravityCLI), then run this again.");
  if (problems.length) {
    console.log("The runner would refuse to start:\n- " + problems.join("\n- ") + "\n");
    process.exitCode = 1;
  }
  console.log("If you haven't used Antigravity on this machine yet, run `agy` once in a terminal and sign in with your Google account.\n");
  const cmd = process.platform === "win32" ? `"${startFile}"` : `'${startFile}'`;
  console.log(`Start the agent with:\n\n   ${cmd}\n\nIt runs in that terminal until you close it or press Ctrl+C. Mention the bot in the work channel to wake it.`);
}

main().catch((e) => {
  if (!(e instanceof Problem)) throw e;
  console.error(e.message);
  process.exitCode = 1;
});
