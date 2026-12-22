// Checks before the ACP runner starts an agent (docs/antigravity.md §4, §6). Each returns the problems
// found, in words the owner can act on; any problem stops the runner. Pure apart from reading files.
import fs from "node:fs";
import path from "node:path";
import { SAFE_GIT_ENV, SAFE_LOOKUP_ENV } from "./acp-policy.ts";
import { PROFILE_REL } from "./acp-profile.ts";
import type { Config } from "./state.ts";

// §4 / §6.1: one owner, nobody else can wake it, Discord only in v1, agy by absolute path (AG-H2).
export function checkRunnerConfig(config: Config, platform: NodeJS.Platform = process.platform): string[] {
  const problems: string[] = [];
  if (config.agent !== "antigravity") problems.push(`config.json says "agent": "${config.agent}". The runner only drives "antigravity" agents; Claude Code bots start as a channel.`);
  if (config.transport !== "discord") problems.push(`Antigravity agents work on Discord only for now; config.json says "transport": "${config.transport}".`);
  if (config.allowedHumans.length !== 1) problems.push(`"allowed_humans" must have exactly one entry, you (personal use on your own plan); it has ${config.allowedHumans.length}.`);
  if (config.allowedAgents.length) problems.push(`"allowed_agents" must be empty for an Antigravity agent (no agent-to-agent traffic yet).`);
  const cmd = config.acpCommand;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  if (!cmd) problems.push(`"acp_command" is missing: the absolute path to agy. \`npm run setup\` finds it.`);
  else if (!pathMod.isAbsolute(cmd)) problems.push(`"acp_command" must be an absolute path, not ${JSON.stringify(cmd)}: a relative one could pick up a program from the project.`);
  else if (platform === "win32" && pathMod.extname(cmd).toLowerCase() !== ".exe") problems.push(`"acp_command" must point at agy.exe itself, not ${pathMod.basename(cmd)}: .cmd and .bat shims need a shell.`);
  else if (!isFile(cmd)) problems.push(`"acp_command" ${cmd} doesn't exist. Install the Antigravity CLI or run \`npm run setup\` again.`);
  return problems;
}

const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

// The real path, also for 8.3 short names. What doesn't exist yet is added to its deepest existing folder, so that
// a missing file in a folder with a short name still compares correctly.
function real(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(real(parent), path.basename(abs));
  }
}

// a is b or below b.
export function isWithin(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = (s: string) => (platform === "win32" ? s.toLowerCase() : s);
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const rel = pathMod.relative(fold(b), fold(a));
  return rel === "" || (!rel.startsWith("..") && !pathMod.isAbsolute(rel));
}

// AG-H2: the agent can write its project, so nothing the runner executes or keeps secret may be in it,
// and the project may not contain the runner (e.g. the agent-mesh repo itself as the project).
export function checkFolders(f: { project: string; command?: string; installDir: string; stateDir: string }): string[] {
  const project = real(f.project);
  const problems: string[] = [];
  const named: [string, string | undefined][] = [
    ["agy (acp_command)", f.command],
    ["the agent-mesh install folder", f.installDir],
    ["the bot's state folder", f.stateDir],
  ];
  for (const [what, p] of named) {
    if (!p) continue;
    const r = real(p);
    if (isWithin(r, project)) problems.push(`${what} (${p}) is inside the project. The agent can write there, so pick another project folder or move it.`);
    else if (isWithin(project, r)) problems.push(`The project is inside ${what} (${p}). Pick a project folder outside it.`);
  }
  return problems;
}

// git status and git diff show the whole repository. If that starts above the project, they would show the agent
// files outside it.
export function checkGitCommands(f: { project: string; commands: readonly string[] }): string[] {
  if (!f.commands.length || fs.existsSync(path.join(f.project, ".git"))) return [];
  return [`"acp_commands" allows git commands, but ${f.project} is not the top folder of a git repository. In a folder further down, git would show the agent files outside the project. Use the repository's top folder as the project, or remove "acp_commands".`];
}

function readJsonFile(file: string): { ok: true; value: any } | { ok: false; error: string } | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined; // missing: nothing configured
  }
  if (!text.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

// The folders agy reads customizations from: the global ~/.gemini/config, and in the project (and every folder
// above it up to the repository root) .agents/, .agent/, _agents/ and _agent/, plus .gemini/.
export const CUSTOMIZATION_DIRS = [".agents", ".agent", "_agents", "_agent"] as const;

function projectRoots(project: string): string[] {
  const roots: string[] = [];
  let dir = project;
  for (let i = 0; i < 40; i++) {
    roots.push(dir);
    if (fs.existsSync(path.join(dir, ".git"))) return roots;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return [project]; // not in a repository: agy only looks at the project folder itself
}

const listDir = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).filter((n) => n !== ".DS_Store");
  } catch {
    return [];
  }
};

// AG-H3: Antigravity's own config must not act in runner sessions without asking. Refused: allow rules, extra MCP
// servers, hooks (they run commands), plugins (they bundle MCP servers and hooks), and agent files other than the
// runner's own (one could replace it, see acp-profile.ts).
export function checkAgySettings(f: { geminiHome: string; project: string }): string[] {
  const problems: string[] = [];
  const global = path.join(f.geminiHome, "config");
  const local = projectRoots(f.project).flatMap((root) => [...CUSTOMIZATION_DIRS, ".gemini"].map((d) => path.join(root, d)));
  const ownProfile = path.join(f.project, ...PROFILE_REL);

  const settings = [path.join(f.geminiHome, "antigravity-cli", "settings.json"), ...local.map((d) => path.join(d, "settings.json"))];
  for (const file of settings) {
    const r = readJsonFile(file);
    if (!r) continue;
    if (!r.ok) {
      problems.push(`${file} isn't valid JSON (${r.error}), so its permission rules can't be checked.`);
      continue;
    }
    const allow = r.value?.permissions?.allow;
    if (Array.isArray(allow) && allow.length) {
      problems.push(`${file} has ${allow.length} "permissions.allow" rule(s). They would let the agent act without asking the runner. Remove them, or use another Antigravity profile for your own sessions.`);
    }
  }
  for (const dir of [global, path.join(f.geminiHome, "antigravity-cli"), ...local]) {
    const mcp = readJsonFile(path.join(dir, "mcp_config.json"));
    if (mcp && !mcp.ok) problems.push(`${path.join(dir, "mcp_config.json")} isn't valid JSON (${mcp.error}), so its MCP servers can't be checked.`);
    const servers = mcp?.ok ? mcp.value?.mcpServers : undefined;
    const names = servers && typeof servers === "object" ? Object.keys(servers) : [];
    if (names.length) problems.push(`${path.join(dir, "mcp_config.json")} configures MCP server(s) ${names.join(", ")}. Antigravity starts them in every session, also the runner's. Remove them for the runner.`);

    const hooks = readJsonFile(path.join(dir, "hooks.json"));
    if (hooks && (!hooks.ok || (hooks.value && typeof hooks.value === "object" && Object.keys(hooks.value).length))) {
      problems.push(`${path.join(dir, "hooks.json")} defines Antigravity hooks. They run commands in every session, also the runner's, without asking it. Remove them for the runner.`);
    }
    const plugins = listDir(path.join(dir, "plugins"));
    if (plugins.length) problems.push(`${path.join(dir, "plugins")} has Antigravity plugins (${plugins.join(", ")}). They can bring MCP servers and hooks into the runner's sessions. Remove them for the runner.`);
    if (fs.existsSync(path.join(dir, "plugins.json"))) problems.push(`${path.join(dir, "plugins.json")} declares Antigravity plugins. They can bring MCP servers and hooks into the runner's sessions. Remove it for the runner.`);

    const agents = listDir(path.join(dir, "agents")).map((n) => path.join(dir, "agents", n)).filter((p) => p !== ownProfile);
    if (agents.length) problems.push(`Antigravity agent file(s) ${agents.join(", ")}. One could replace the runner's restricted agent. Remove them for the runner.`);
  }
  return problems;
}

// §6.1, AG-M3: the owner of the bot application, who must be the one allowed human. Team apps are refused.
export function ownerFromApplication(app: any): { ownerId?: string; problem?: string } {
  if (app?.team) return { problem: "The bot application belongs to a Discord team. For personal use on your own plan, use an application you own yourself." };
  const id = app?.owner?.id;
  return typeof id === "string" && id ? { ownerId: id } : { problem: "Discord didn't say who owns the bot application." };
}

// §6.2: the agent gets a small, explicit environment: no tokens, no AGENT_MESH_* settings.
const KEEP = new Set(
  [
    "PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "OS", "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
    "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "USERNAME",
    "USERDOMAIN", "COMPUTERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "HOME", "USER", "LOGNAME", "SHELL", "LANG",
    "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  ].map((k) => k.toUpperCase()),
);
const NEVER = /TOKEN|SECRET|PASSW|API_?KEY|CREDENTIAL|AGENT_MESH|DISCORD/i;

export function agentEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && KEEP.has(k.toUpperCase()) && !NEVER.test(k)) out[k] = v;
  return { ...out, ...SAFE_GIT_ENV, ...SAFE_LOOKUP_ENV };
}

// AG-M3: can everyone on the server see the work channel? (@everyone's base permissions and its overwrite.)
const VIEW_CHANNEL = 1n << 10n;
const ADMINISTRATOR = 1n << 3n;
export function everyoneCanView(guildId: string, roles: { id: string; permissions: string }[], overwrites: { id: string; type: number; allow: string; deny: string }[]): boolean {
  const everyone = roles.find((r) => r.id === guildId);
  let perms = BigInt(everyone?.permissions ?? "0");
  if ((perms & ADMINISTRATOR) === ADMINISTRATOR) return true;
  const o = overwrites.find((x) => x.type === 0 && x.id === guildId);
  if (o) perms = (perms & ~BigInt(o.deny)) | BigInt(o.allow);
  return (perms & VIEW_CHANNEL) === VIEW_CHANNEL;
}

// AG-M3: for Antigravity agents, mesh_history leaves out what untrusted senders wrote. History lines of
// those start with a label (review M1), and a message's further lines with "    | ".
export function onlyTrustedHistory(history: string): string {
  const out: string[] = [];
  let dropping = false;
  let left = 0;
  for (const line of history.split("\n")) {
    if (line.startsWith("    | ")) {
      if (!dropping) out.push(line);
      continue;
    }
    dropping = /^\[(not allowlisted|webhook|app)\] /.test(line);
    if (dropping) left++;
    else out.push(line);
  }
  if (left) out.push(`(${left} message${left === 1 ? "" : "s"} from people or apps not on the allowlist left out)`);
  return out.length ? out.join("\n") : "(no messages)";
}
