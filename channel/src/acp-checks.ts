// Checks before the ACP runner starts an agent (docs/antigravity.md §4, §6). Each returns the problems
// found, in words the owner can act on; any problem stops the runner. Pure apart from reading files.
import fs from "node:fs";
import path from "node:path";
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

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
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

// AG-H3: allow rules and extra MCP servers in Antigravity's own config would act in runner sessions without
// asking. Global files under ~/.gemini and project ones under .agents/ and .gemini/.
export function checkAgySettings(f: { geminiHome: string; project: string }): string[] {
  const problems: string[] = [];
  const settings = [
    path.join(f.geminiHome, "antigravity-cli", "settings.json"),
    path.join(f.project, ".agents", "settings.json"),
    path.join(f.project, ".gemini", "settings.json"),
  ];
  const mcp = [path.join(f.geminiHome, "config", "mcp_config.json"), path.join(f.project, ".agents", "mcp_config.json"), path.join(f.project, ".gemini", "mcp_config.json")];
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
  for (const file of mcp) {
    const r = readJsonFile(file);
    if (!r) continue;
    if (!r.ok) {
      problems.push(`${file} isn't valid JSON (${r.error}), so its MCP servers can't be checked.`);
      continue;
    }
    const servers = r.value?.mcpServers;
    const names = servers && typeof servers === "object" ? Object.keys(servers) : [];
    if (names.length) problems.push(`${file} configures MCP server(s) ${names.join(", ")}. Antigravity starts them in every session, also the runner's. Remove them for the runner.`);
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
  return out;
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
