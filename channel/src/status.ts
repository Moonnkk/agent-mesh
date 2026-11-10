// Agent status and usage (architecture §4.5, §5.2, §7): heartbeats in the status room,
// a cache of everyone's latest heartbeat, and the freshness/eligibility rules the lead uses.
// Pure logic, so it can be unit-tested without Matrix.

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
  return {
    v: 1,
    type: "status.heartbeat",
    agent: a.me,
    account: a.account,
    role: a.role,
    is_lead: a.isLead,
    state: a.state?.state ?? "unknown",
    usage: { five_hour: a.usage?.five_hour, seven_day: a.usage?.seven_day },
    usage_ts: a.usage?.ts,
    current_task: a.currentTask,
    channel_version: a.version,
    sent_ts: a.now ?? Date.now(),
  };
}

const pct = (w: UsageWindow | undefined) => (w ? `${Math.round(w.used_percentage)}%` : "?");

// m.notice so it reads as a status line in Element; agents use io.github.moonnkk.agent_mesh.
export function heartbeatContent(hb: Heartbeat): Record<string, unknown> {
  const name = hb.agent.slice(1).split(":")[0];
  return {
    msgtype: "m.notice",
    body: `${name} (${hb.role}${hb.is_lead ? ", lead" : ""}, account ${hb.account || "?"}): ${hb.state} · 5h ${pct(hb.usage.five_hour)} · 7d ${pct(hb.usage.seven_day)}`,
    "m.mentions": {},
    "io.github.moonnkk.agent_mesh": hb,
  };
}

// Only accept a heartbeat for the agent that actually sent it (no spoofing someone else's status).
export function parseHeartbeat(meta: any, sender: string): Heartbeat | null {
  if (meta?.type !== "status.heartbeat" || meta.agent !== sender) return null;
  return meta as Heartbeat;
}

export class StatusCache {
  private readonly entries = new Map<string, { hb: Heartbeat; receivedAt: number }>();

  update(hb: Heartbeat, receivedAt = Date.now()): void {
    const prev = this.entries.get(hb.agent);
    if (prev && prev.hb.sent_ts > hb.sent_ts) return; // older heartbeat arriving late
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

export function view(e: { hb: Heartbeat; receivedAt: number }, nowMs: number, heartbeatIntervalMs: number): AgentView {
  const hb = e.hb;
  return {
    agent: hb.agent,
    account: hb.account,
    role: hb.role,
    isLead: hb.is_lead,
    state: hb.state,
    online: nowMs - e.receivedAt <= heartbeatIntervalMs * 2.5,
    fiveHour: effectivePct(hb.usage.five_hour, nowMs),
    sevenDay: effectivePct(hb.usage.seven_day, nowMs),
    resetsAt: hb.usage.five_hour?.resets_at,
    usageStale: !hb.usage_ts || nowMs - hb.usage_ts > STALE_USAGE_MS,
    lastSeenMin: Math.round((nowMs - e.receivedAt) / 60000),
    currentTask: hb.current_task,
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
  const views = entries.map((e) => view(e, nowMs, heartbeatIntervalMs)).sort((a, b) => a.agent.localeCompare(b.agent));
  const fmt = (x: number | undefined) => (x === undefined ? "?" : `${Math.round(x)}%`);
  const time = (s: number | undefined) => (s ? new Date(s * 1000).toISOString().slice(11, 16) + " UTC" : "?");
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

// Publish early when usage moved by ≥ 5 points, a window reset, or busy/idle changed.
export function changedEnough(prev: Heartbeat | undefined, next: Heartbeat): boolean {
  if (!prev) return true;
  if (prev.state !== next.state || prev.current_task !== next.current_task) return true;
  for (const k of ["five_hour", "seven_day"] as const) {
    const a = prev.usage[k];
    const b = next.usage[k];
    if (!a !== !b) return true;
    if (a && b && (Math.abs(a.used_percentage - b.used_percentage) >= 5 || a.resets_at !== b.resets_at)) return true;
  }
  return false;
}
