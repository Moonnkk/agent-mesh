// Per-machine bot state: ~/.agent-mesh by default (AGENT_MESH_HOME overrides).
// Keep it short: the crypto store adds a 64-char hash folder, and Windows
// SQLite fails above 260 chars (spike M0.5, finding 1).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = path.resolve(process.env.AGENT_MESH_HOME || path.join(os.homedir(), ".agent-mesh"));

export const paths = {
  home,
  config: path.join(home, "config.json"),
  creds: path.join(home, "creds.json"),
  syncStore: path.join(home, "sync.json"),
  crypto: path.join(home, "crypto"),
  lock: path.join(home, "crypto.lock"),
  recoveryKey: path.join(home, "RECOVERY_KEY.txt"),
  usage: path.join(home, "usage.json"),
  state: path.join(home, "state.json"),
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

export type Creds = {
  homeserverUrl: string;
  userId: string;
  deviceId: string;
  accessToken: string;
};

export type Config = {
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

export function writePrivateJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}

export function loadCreds(): Creds {
  if (!fs.existsSync(paths.creds)) throw new Error(`No ${paths.creds}. Run \`npm run setup\` first.`);
  return readJson<Creds>(paths.creds);
}

// config.json uses snake_case like the architecture doc (§10.1).
export function loadConfig(): Config {
  if (!fs.existsSync(paths.config)) throw new Error(`No ${paths.config}. Run \`npm run setup\` first.`);
  const raw = readJson<Record<string, unknown>>(paths.config);
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  if (typeof raw.work_room !== "string" || !raw.work_room) throw new Error(`${paths.config}: "work_room" is required.`);
  return {
    workRoom: raw.work_room,
    statusRoom: typeof raw.status_room === "string" && raw.status_room ? raw.status_room : undefined,
    role: String(raw.role ?? "worker"),
    isLead: raw.is_lead === true,
    account: String(raw.account ?? ""),
    allowedAgents: list(raw.allowed_agents),
    allowedHumans: list(raw.allowed_humans),
    maxHops: Number(raw.max_hops ?? 6),
    debounceMs: Number(raw.debounce_ms ?? 1500),
    maxBacklog: Number(raw.max_backlog ?? 10),
    sendRatePerMin: Number(raw.send_rate_per_min ?? 10),
    heartbeatIntervalS: Number(raw.heartbeat_interval_s ?? 300),
    handoffAtPct: Number(raw.handoff_at_pct ?? 90),
  };
}

// Only one process may open the crypto store (architecture §4.8).
export function acquireLock(): () => void {
  fs.mkdirSync(paths.home, { recursive: true });
  try {
    fs.writeFileSync(paths.lock, String(process.pid), { flag: "wx" });
  } catch {
    const pid = Number(fs.readFileSync(paths.lock, "utf8"));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {}
    if (alive) throw new Error(`Crypto store ${paths.crypto} is in use by process ${pid}. Stop it first.`);
    fs.writeFileSync(paths.lock, String(process.pid));
  }
  return () => fs.rmSync(paths.lock, { force: true });
}
