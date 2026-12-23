// Per-machine bot state: ~/.agent-mesh by default (AGENT_MESH_HOME overrides).
// Keep it short: the crypto store adds a 64-char hash folder, and Windows
// SQLite fails above 260 chars (spike M0.5, finding 1).
// Imported by the statusline and hook commands too, so no heavy imports here.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { READ_ONLY_COMMANDS } from "./acp-policy.ts";
import { isTransportKind, isUserId, USER_ID_SHAPE, type TransportKind } from "./transport.ts";

const home = path.resolve(process.env.AGENT_MESH_HOME || path.join(os.homedir(), ".agent-mesh"));

export const paths = {
  home,
  config: path.join(home, "config.json"),
  creds: path.join(home, "creds.json"),
  syncStore: path.join(home, "sync.json"),
  crypto: path.join(home, "crypto"),
  lock: path.join(home, "channel.lock"),
  legacyLock: path.join(home, "crypto.lock"), // taken too for one release, so old and new processes exclude each other
  recoveryKey: path.join(home, "RECOVERY_KEY.txt"),
  usage: path.join(home, "usage.json"),
  state: path.join(home, "state.json"),
  discordCursors: path.join(home, "discord-cursors.json"), // catch-up cursors of the Discord transport
  acpSession: path.join(home, "acp-session.json"), // the ACP runner's session ID (docs/antigravity.md §3.6)
};

// Write via a temp file + rename, so a reader never sees half a file.
export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

export function readJsonOrUndefined<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export type MatrixCreds = {
  transport?: "matrix"; // missing means matrix
  homeserverUrl: string;
  userId: string;
  deviceId: string;
  accessToken: string;
};

// Written by the Discord setup (D4), read by discord.ts.
export type DiscordCreds = {
  transport: "discord";
  token: string;
  applicationId: string;
  userId: string;
};

export type Creds = MatrixCreds | DiscordCreds;

// The bot's own secret, for the token refusal (secrets.ts).
export const credsSecret = (c: Creds): string => (c.transport === "discord" ? c.token : c.accessToken);

// Which agent runs behind this bot: Claude Code through the MCP channel, or an ACP agent through the runner.
export const AGENT_KINDS = ["claude-code", "antigravity"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export type Config = {
  transport: TransportKind;
  agent: AgentKind;
  acpCommand?: string; // antigravity: absolute path to agy
  acpModel?: string;
  acpWritable: string[]; // protected project paths the agent may write anyway (§3.5)
  acpCommands: string[]; // read-only git commands the agent may run (§3.5, READ_ONLY_COMMANDS); empty: no shell
  guildId?: string; // Discord only, required there (checked in discord.ts)
  workRoom: string;
  statusRoom?: string;
  role: string;
  isLead: boolean;
  account: string;
  allowedAgents: string[];
  allowedHumans: string[];
  maxHops: number;
  debounceMs: number;
  maxBacklog: number;
  sendRatePerMin: number;
  heartbeatIntervalS: number;
  handoffAtPct: number;
};

export function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

const warn = (...args: unknown[]) => console.error("[agent-mesh]", ...args);

// The current user's SID on Windows, from `whoami /user /fo csv /nh` ("domain\user","S-1-5-…").
export function parseWhoamiSid(output: string): string | undefined {
  return output.match(/"(S-1-[0-9-]+)"\s*$/m)?.[1];
}

// Only the current user may read or write the file (discord.md §3.5, review F13). `mode: 0o600`
// only applies when a file is created, and does nothing on Windows, so this runs after every write.
// Failing to restrict only warns: the file is still written.
// Windows tools by full path: a bare "whoami" can be Git's Unix whoami (no /user), and PATH can be hijacked.
export const windowsTool = (exe: string) => path.join(process.env.SystemRoot || "C:\\Windows", "System32", exe);

export function restrictToCurrentUser(file: string, platform: string = process.platform): boolean {
  try {
    if (platform !== "win32") {
      fs.chmodSync(file, 0o600);
      return true;
    }
    const who = spawnSync(windowsTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
    const sid = parseWhoamiSid(who.stdout ?? "");
    if (!sid) throw new Error(`whoami gave no SID${who.error ? ` (${who.error.message})` : ""}`);
    const r = spawnSync(windowsTool("icacls.exe"), [file, "/inheritance:r", "/grant:r", `*${sid}:F`], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error((r.stderr || r.stdout || r.error?.message || `icacls exited with ${r.status}`).trim());
    return true;
  } catch (e: any) {
    warn(`Warning: couldn't restrict ${file} to the current user: ${e?.message ?? e}. Check its permissions by hand.`);
    return false;
  }
}

export function writePrivateJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  restrictToCurrentUser(file);
}

// creds.json may say which transport it is for; missing means matrix. It must match config.json (§3.2).
export function checkCreds(raw: unknown, transport: TransportKind, file = paths.creds): Creds {
  if (!raw || typeof raw !== "object") throw new Error(`${file} is not a JSON object.`);
  const kind = (raw as Record<string, unknown>).transport ?? "matrix";
  if (!isTransportKind(kind)) throw new Error(`${file}: "transport" must be "matrix" or "discord", not ${JSON.stringify(kind)}.`);
  if (kind !== transport) throw new Error(`${file} is for ${kind}, but config.json says "transport": "${transport}". Run \`npm run setup\` again.`);
  return raw as Creds;
}

export function loadCreds(transport: TransportKind = "matrix"): Creds {
  if (!fs.existsSync(paths.creds)) throw new Error(`No ${paths.creds}. Run \`npm run setup\` first.`);
  return checkCreds(readJson<unknown>(paths.creds), transport);
}

// config.json uses snake_case like the architecture doc (§10.1). Anything malformed is fatal, not ignored (§3.2).
export function parseConfig(raw: Record<string, unknown>, file = paths.config): Config {
  const transport = raw.transport ?? "matrix";
  if (!isTransportKind(transport)) throw new Error(`${file}: "transport" must be "matrix" or "discord", not ${JSON.stringify(transport)}.`);
  const list = (key: string): string[] => {
    const v = raw[key] ?? [];
    if (!Array.isArray(v)) throw new Error(`${file}: "${key}" must be a list of user IDs.`);
    for (const id of v) {
      if (typeof id !== "string" || !isUserId[transport](id)) {
        throw new Error(`${file}: "${key}" contains ${JSON.stringify(id)}, which is not valid. Use ${USER_ID_SHAPE[transport]}.`);
      }
    }
    return v;
  };
  // A limit that isn't a sane whole number would switch itself off (NaN compares false), so it is fatal (review M2).
  const int = (key: string, def: number, min: number, max: number): number => {
    const v = raw[key];
    if (v === undefined) return def;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      throw new Error(`${file}: "${key}" must be a whole number from ${min} to ${max}, not ${JSON.stringify(v)}.`);
    }
    return v;
  };
  if (typeof raw.work_room !== "string" || !raw.work_room) throw new Error(`${file}: "work_room" is required.`);
  const agent = raw.agent ?? "claude-code";
  if (!(AGENT_KINDS as readonly unknown[]).includes(agent)) throw new Error(`${file}: "agent" must be ${AGENT_KINDS.map((k) => `"${k}"`).join(" or ")}, not ${JSON.stringify(agent)}.`);
  const optString = (key: string): string | undefined => {
    const v = raw[key];
    if (v === undefined || v === "") return undefined;
    if (typeof v !== "string") throw new Error(`${file}: "${key}" must be a string.`);
    return v;
  };
  const writable = raw.acp_writable ?? [];
  if (!Array.isArray(writable) || writable.some((w) => typeof w !== "string" || !w || path.isAbsolute(w) || w.split(/[\\/]/).includes(".."))) {
    throw new Error(`${file}: "acp_writable" must be a list of paths relative to the project, without "..".`);
  }
  const commands = raw.acp_commands ?? [];
  if (!Array.isArray(commands) || commands.some((c) => typeof c !== "string" || !(READ_ONLY_COMMANDS as readonly string[]).includes(c.trim()))) {
    throw new Error(`${file}: "acp_commands" may only list these read-only git commands: ${READ_ONLY_COMMANDS.map((c) => JSON.stringify(c)).join(", ")}. Tests and builds can't be allowed: they run code the agent can edit.`);
  }
  return {
    transport,
    agent: agent as AgentKind,
    acpCommand: optString("acp_command"),
    acpModel: optString("acp_model"),
    acpWritable: writable,
    acpCommands: [...new Set(commands.map((c: string) => c.trim()))],
    guildId: typeof raw.guild_id === "string" && raw.guild_id ? raw.guild_id : undefined,
    workRoom: raw.work_room,
    statusRoom: typeof raw.status_room === "string" && raw.status_room ? raw.status_room : undefined,
    role: String(raw.role ?? "worker"),
    isLead: raw.is_lead === true,
    account: String(raw.account ?? ""),
    allowedAgents: list("allowed_agents"),
    allowedHumans: list("allowed_humans"),
    maxHops: int("max_hops", 6, 1, 20),
    debounceMs: int("debounce_ms", 1500, 0, 60_000),
    maxBacklog: int("max_backlog", 10, 1, 1000),
    sendRatePerMin: int("send_rate_per_min", 10, 1, 120),
    heartbeatIntervalS: int("heartbeat_interval_s", 300, 30, 3600),
    handoffAtPct: int("handoff_at_pct", 90, 1, 1000), // above 100 turns the usage warning off
  };
}

export function loadConfig(): Config {
  if (!fs.existsSync(paths.config)) throw new Error(`No ${paths.config}. Run \`npm run setup\` first.`);
  const raw = readJson<unknown>(paths.config);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${paths.config} is not a JSON object.`);
  return parseConfig(raw as Record<string, unknown>);
}

// Takes one lock file, or throws if a live process holds it.
function takeLock(file: string): void {
  try {
    return fs.writeFileSync(file, String(process.pid), { flag: "wx" });
  } catch {}
  // Someone has it, or had it. Only one process at a time may decide that and replace a stale lock: otherwise two that
  // start together both find it stale, and the second one takes away the lock the first one just got.
  const guard = `${file}.takeover`;
  const busy = () => new Error(`Another process is just starting with ${path.dirname(file)}. Try again in a few seconds.`);
  if (ageMs(guard) > 10_000) fs.rmSync(guard, { force: true }); // left by a crash
  try {
    fs.writeFileSync(guard, "", { flag: "wx" });
  } catch {
    throw busy();
  }
  try {
    let text: string | undefined;
    try {
      text = fs.readFileSync(file, "utf8").trim();
    } catch {} // released in the meantime
    if (text === "" && ageMs(file) < 10_000) throw busy(); // created, its number not written yet
    const pid = Number(text);
    if (text && isAlive(pid)) throw new Error(`The bot state in ${path.dirname(file)} is in use by process ${pid}. Stop it first.`);
    fs.rmSync(file, { force: true });
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
    } catch {
      throw busy();
    }
  } finally {
    fs.rmSync(guard, { force: true });
  }
}

const ageMs = (file: string): number => {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM"; // it runs, but as another user
  }
}

// Only one process per bot (architecture §4.8, discord.md §3.2): it owns the crypto store, and two
// sessions would act on the same messages. Takes channel.lock and, for one release, the old crypto.lock.
export function acquireLock(files: string[] = [paths.lock, paths.legacyLock]): () => void {
  const taken: string[] = [];
  const release = () => {
    for (const f of taken) fs.rmSync(f, { force: true });
  };
  try {
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      takeLock(file);
      taken.push(file);
    }
  } catch (e) {
    release();
    throw e;
  }
  return release;
}
