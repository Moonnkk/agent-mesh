// Agent status and usage (architecture §4.5, §5.2, §7): heartbeats in the status room,
// a cache of everyone's latest heartbeat, and the freshness/eligibility rules the lead uses.
// Transport-neutral: each transport renders and parses heartbeats itself.
// Pure logic, so it can be unit-tested without a chat server.

export type UsageWindow = { used_percentage: number; resets_at: number }; // resets_at: epoch seconds

// Written by statusline.ts from Claude Code's statusline JSON.
export type LocalUsage = {
  five_hour?: UsageWindow;
  seven_day?: UsageWindow;
  context_used_pct?: number;
  model?: string;
  ts: number; // ms
};

// Written by hook-state.ts (PreToolUse → busy, Stop → idle).
export type LocalState = { state: "busy" | "idle"; ts: number };

export type Heartbeat = {
  v: 1;
  type: "status.heartbeat";
  agent: string;
  account: string;
  role: string;
  is_lead: boolean;
  state: string;
  usage: { five_hour?: UsageWindow; seven_day?: UsageWindow };
  usage_ts?: number;
  current_task?: string;
  channel_version: string;
  sent_ts: number;
};

export const STALE_USAGE_MS = 30 * 60 * 1000;
const FIVE_HOUR_LIMIT = 80;
const SEVEN_DAY_LIMIT = 90;

export function buildHeartbeat(a: {
  me: string;
  account: string;
  role: string;
  isLead: boolean;
  version: string;
  usage?: LocalUsage;
  state?: LocalState;
  currentTask?: string;
  now?: number;
}): Heartbeat {
  const now = a.now ?? Date.now();
  // The local files are only as good as the last statusline run: leave out what the others would reject (validHeartbeat).
  const window = (w: unknown) => (validWindow(w, now) ? w : undefined);
  return {
    v: 1,
    type: "status.heartbeat",
    agent: a.me,
    account: a.account,
    role: a.role,
    is_lead: a.isLead,
    state: typeof a.state?.state === "string" ? a.state.state : "unknown",
    usage: { five_hour: window(a.usage?.five_hour), seven_day: window(a.usage?.seven_day) },
    usage_ts: finite(a.usage?.ts) ? a.usage.ts : undefined,
    current_task: a.currentTask,
    channel_version: a.version,
    sent_ts: now,
  };
}

const MAX_TEXT_FIELD = 100;
const MAX_ID_FIELD = 255; // agent and current_task are user/message IDs (Matrix allows 255)
const RESETS_WITHIN_S = 30 * 24 * 3600;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const CONTROL = new RegExp("[\x00-\x1f\x7f\x85" + String.fromCharCode(0x2028, 0x2029) + "]");
const shortText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max && !CONTROL.test(v);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// A usage window as agent_status can show it: a percentage and a reset time near now (epoch seconds).
export function validWindow(w: unknown, nowMs: number): w is UsageWindow {
  if (!isObject(w)) return false;
  const p = w.used_percentage;
  const r = w.resets_at;
  return finite(p) && p >= 0 && p <= 100 && finite(r) && Math.abs(r - nowMs / 1000) <= RESETS_WITHIN_S;
}

// The shape of a received heartbeat, checked once for every transport (review L2). A field that agent_status
// would choke on (a string resets_at, a year-275760 date, a multi-line state) rejects the whole heartbeat.
export function validHeartbeat(hb: unknown, nowMs: number = Date.now()): hb is Heartbeat {
  if (!isObject(hb) || !isObject(hb.usage)) return false;
  const u = hb.usage;
  return (
    hb.type === "status.heartbeat" &&
    shortText(hb.agent, MAX_ID_FIELD) &&
    hb.agent !== "" &&
    shortText(hb.account, MAX_TEXT_FIELD) &&
    shortText(hb.role, MAX_TEXT_FIELD) &&
    shortText(hb.state, MAX_TEXT_FIELD) &&
    shortText(hb.channel_version, MAX_TEXT_FIELD) &&
    typeof hb.is_lead === "boolean" &&
    finite(hb.sent_ts) &&
    (hb.usage_ts === undefined || finite(hb.usage_ts)) &&
    (hb.current_task === undefined || shortText(hb.current_task, MAX_ID_FIELD)) &&
    (u.five_hour === undefined || validWindow(u.five_hour, nowMs)) &&
    (u.seven_day === undefined || validWindow(u.seven_day, nowMs))
  );
}

// Only accept a heartbeat for the agent that actually sent it (no spoofing someone else's status),
// and only from this bot or an allowlisted agent (discord.md §3.1, review F4), and only if it is well-formed.
// Same rule on every transport.
export function acceptHeartbeat(hb: Heartbeat, sender: string, me: string, allowedAgents: ReadonlySet<string>, nowMs: number = Date.now()): boolean {
  return validHeartbeat(hb, nowMs) && hb.agent === sender && (sender === me || allowedAgents.has(sender));
}

// Keeps the newest heartbeat per agent, ordered by receivedAt (server time), never by the sender-controlled sent_ts.
export class StatusCache {
  private readonly entries = new Map<string, { hb: Heartbeat; receivedAt: number }>();

  update(hb: Heartbeat, receivedAt = Date.now()): void {
    const prev = this.entries.get(hb.agent);
    if (prev && prev.receivedAt > receivedAt) return; // older heartbeat arriving late
    this.entries.set(hb.agent, { hb, receivedAt });
  }

  all(): { hb: Heartbeat; receivedAt: number }[] {
    return [...this.entries.values()];
  }
}

// A window that has reset counts as 0 %. Unknown stays unknown.
export function effectivePct(w: UsageWindow | undefined, nowMs: number): number | undefined {
  if (!w) return undefined;
  return w.resets_at * 1000 <= nowMs ? 0 : w.used_percentage;
}

// The usage part of the readable status line, the same on every transport. The numbers are only as new as the
// last Claude Code refresh, so the line says when they were read.
export function usageText(hb: Heartbeat, formatTime: (ms: number) => string): string {
  const pct = (w: UsageWindow | undefined) => {
    const p = effectivePct(w, hb.sent_ts);
    return p === undefined ? "?" : `${Math.round(p)}%`;
  };
  const known = hb.usage.five_hour || hb.usage.seven_day;
  const asOf = known && hb.usage_ts !== undefined ? ` · usage as of ${formatTime(hb.usage_ts)}` : "";
  return `5h ${pct(hb.usage.five_hour)} · 7d ${pct(hb.usage.seven_day)}${asOf}`;
}

// Claude Code drops a window once its reset time has passed. Keep the saved one then: past its reset it counts
// as 0 %, while a missing window would read as unknown.
export function keepResetWindow(next: UsageWindow | undefined, saved: unknown, nowMs: number): UsageWindow | undefined {
  if (next) return next;
  return validWindow(saved, nowMs) && saved.resets_at * 1000 <= nowMs ? saved : undefined;
}

export type AgentView = {
  agent: string;
  account: string;
  role: string;
  isLead: boolean;
  state: string;
  online: boolean;
  fiveHour?: number;
  sevenDay?: number;
  resetsAt?: number;
  usageStale: boolean;
  lastSeenMin: number;
  currentTask?: string;
};

// Defensive: our own entry is built from local files, not checked by validHeartbeat (review L2).
export function view(e: { hb: Heartbeat; receivedAt: number }, nowMs: number, heartbeatIntervalMs: number): AgentView {
  const hb = e.hb;
  const usage = isObject(hb.usage) ? hb.usage : {};
  const five = isObject(usage.five_hour) ? (usage.five_hour as UsageWindow) : undefined;
  const seven = isObject(usage.seven_day) ? (usage.seven_day as UsageWindow) : undefined;
  const text = (v: unknown) => (typeof v === "string" ? v : v === undefined ? "" : String(v));
  return {
    agent: text(hb.agent),
    account: text(hb.account),
    role: text(hb.role),
    isLead: hb.is_lead === true,
    state: text(hb.state),
    online: nowMs - e.receivedAt <= heartbeatIntervalMs * 2.5,
    fiveHour: effectivePct(five, nowMs),
    sevenDay: effectivePct(seven, nowMs),
    resetsAt: five?.resets_at,
    usageStale: !finite(hb.usage_ts) || nowMs - hb.usage_ts > STALE_USAGE_MS,
    lastSeenMin: Math.round((nowMs - e.receivedAt) / 60000),
    currentTask: hb.current_task === undefined ? undefined : text(hb.current_task),
  };
}

// Agents on the same account share one limit pool (§7.1): the pool is as full as its fullest fresh report.
export type PoolView = { account: string; agents: string[]; fiveHour?: number; sevenDay?: number; eligible: boolean; reason: string };

export function pools(views: AgentView[]): PoolView[] {
  const byAccount = new Map<string, AgentView[]>();
  for (const v of views) byAccount.set(v.account || "?", [...(byAccount.get(v.account || "?") ?? []), v]);
  return [...byAccount.entries()].map(([account, vs]) => {
    const fresh = vs.filter((v) => !v.usageStale);
    const max = (k: "fiveHour" | "sevenDay") => {
      const xs = fresh.map((v) => v[k]).filter((x): x is number => x !== undefined);
      return xs.length ? Math.max(...xs) : undefined;
    };
    const fiveHour = max("fiveHour");
    const sevenDay = max("sevenDay");
    let reason = "ok";
    if (!fresh.length) reason = "no fresh usage data";
    else if (fiveHour === undefined || sevenDay === undefined) reason = "usage unknown";
    else if (fiveHour >= FIVE_HOUR_LIMIT) reason = `5h window at ${Math.round(fiveHour)}%`;
    else if (sevenDay >= SEVEN_DAY_LIMIT) reason = `weekly limit at ${Math.round(sevenDay)}%`;
    return { account, agents: vs.map((v) => v.agent), fiveHour, sevenDay, eligible: reason === "ok", reason };
  });
}

export function summarize(entries: { hb: Heartbeat; receivedAt: number }[], nowMs: number, heartbeatIntervalMs: number): string {
  if (!entries.length) return "No agent status yet (no heartbeats received).";
  const views: AgentView[] = [];
  for (const e of entries) {
    try {
      views.push(view(e, nowMs, heartbeatIntervalMs));
    } catch {} // one broken entry must not take agent_status down
  }
  views.sort((a, b) => a.agent.localeCompare(b.agent));
  const fmt = (x: number | undefined) => (finite(x) ? `${Math.round(x)}%` : "?");
  const time = (s: number | undefined) => {
    const d = new Date(finite(s) ? s * 1000 : NaN);
    return Number.isNaN(d.getTime()) ? "?" : d.toISOString().slice(11, 16) + " UTC";
  };
  const agentLines = views.map(
    (v) =>
      `- ${v.agent} [${v.role}${v.isLead ? ", lead" : ""}, account ${v.account || "?"}]: ${v.online ? v.state : "offline"}, ` +
      `last seen ${v.lastSeenMin} min ago, 5h ${fmt(v.fiveHour)} (resets ${time(v.resetsAt)}), 7d ${fmt(v.sevenDay)}` +
      `${v.usageStale ? ", usage stale" : ""}${v.currentTask ? `, task ${v.currentTask}` : ""}`,
  );
  const poolLines = pools(views.filter((v) => v.online)).map(
    (p) => `- ${p.account}: 5h ${fmt(p.fiveHour)}, 7d ${fmt(p.sevenDay)} → ${p.eligible ? "can take work" : `not eligible (${p.reason})`} [${p.agents.join(", ")}]`,
  );
  return [
    "Agents:",
    ...agentLines,
    "",
    "Account pools (online agents; agents on one account share its limits):",
    ...(poolLines.length ? poolLines : ["- none online"]),
    "",
    `Rules: usage older than ${STALE_USAGE_MS / 60000} min is stale; a window past its reset counts as 0%; eligible means 5h < ${FIVE_HOUR_LIMIT}% and 7d < ${SEVEN_DAY_LIMIT}%.`,
  ].join("\n");
}

// Handoff rule (§7.3): tells the agent itself, once per 5-hour window, that its usage reached the threshold.
export class HandoffWatch {
  private readonly thresholdPct: number;
  private quietUntil = 0; // epoch seconds: reset time of the window we already warned about

  constructor(thresholdPct: number) {
    this.thresholdPct = thresholdPct;
  }

  check(usage: LocalUsage | undefined, nowMs: number): UsageWindow | null {
    const w = usage?.five_hour;
    if (!w || w.resets_at * 1000 <= nowMs || w.used_percentage < this.thresholdPct) return null;
    if (nowMs < this.quietUntil * 1000) return null;
    this.quietUntil = w.resets_at;
    return w;
  }
}

// Publish early when a shown percentage changed, a window reset, or busy/idle changed.
export function changedEnough(prev: Heartbeat | undefined, next: Heartbeat): boolean {
  if (!prev) return true;
  if (prev.state !== next.state || prev.current_task !== next.current_task) return true;
  for (const k of ["five_hour", "seven_day"] as const) {
    const a = prev.usage[k];
    const b = next.usage[k];
    if (!a !== !b) return true;
    if (!a || !b) continue;
    // As shown at the time of each heartbeat: a reset that passed in between counts, even with the same data.
    const shown = (w: UsageWindow, hb: Heartbeat) => Math.round(effectivePct(w, hb.sent_ts) ?? 0);
    if (a.resets_at !== b.resets_at || shown(a, prev) !== shown(b, next)) return true;
  }
  return false;
}
