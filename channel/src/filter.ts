// Wake rules (architecture §6): decide whether an inbound message reaches Claude.
// Pure functions, so they can be unit-tested without Matrix.

export type AgentMeta = {
  v?: number;
  type?: string;
  task_id?: string;
  hops?: number;
};

export type Inbound = {
  roomId: string;
  eventId: string;
  sender: string;
  body: string;
  ts: number;
  encrypted: boolean;
  mentions: string[];
  threadRoot?: string;
  agent?: AgentMeta;
};

export type FilterContext = {
  me: string;
  workRoomId: string;
  isLead: boolean;
  allowedAgents: ReadonlySet<string>;
  allowedHumans: ReadonlySet<string>;
  maxHops: number;
};

export type Decision = { wake: boolean; reason: string };

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Element sets m.mentions when a mention is picked from autocomplete. A typed
// "@claude-backend" without the pill only shows up in the body, so check that too.
export function isAddressedTo(ev: Pick<Inbound, "mentions" | "body">, me: string): boolean {
  if (ev.mentions.includes(me)) return true;
  const localpart = me.slice(1).split(":")[0];
  const pattern = new RegExp(`(^|[^\\w@-])(${escapeRegExp(me)}|@${escapeRegExp(localpart)})(?![\\w-])`, "i");
  return pattern.test(ev.body);
}

export function decide(ev: Inbound, ctx: FilterContext): Decision {
  if (!ev.encrypted) return { wake: false, reason: "not end-to-end encrypted" };
  if (ev.roomId !== ctx.workRoomId) return { wake: false, reason: "not the work room" };
  if (ev.sender === ctx.me) return { wake: false, reason: "own message" };

  const isHuman = ctx.allowedHumans.has(ev.sender);
  if (!isHuman && !ctx.allowedAgents.has(ev.sender)) return { wake: false, reason: "sender not on allowlist" };

  // The lead owns new tasks and reassigns handoffs, so it gets both even without a mention.
  const forLead = ctx.isLead && (ev.agent?.type === "task.create" || ev.agent?.type === "task.handoff");
  const addressed = isAddressedTo(ev, ctx.me) || forLead;
  if (!addressed) return { wake: false, reason: "not addressed to this agent" };

  if (!isHuman && (ev.agent?.hops ?? 0) >= ctx.maxHops) return { wake: false, reason: "hop limit reached" };

  return { wake: true, reason: isHuman ? "human mention" : "agent mention" };
}

// Matrix event content → Inbound. Returns null for anything that isn't a text message.
export function toInbound(roomId: string, event: any, encrypted: boolean): Inbound | null {
  const content = event?.content;
  if (event?.type !== "m.room.message" || typeof content?.body !== "string") return null;
  const relates = content["m.relates_to"];
  const agent = content["io.github.moonnkk.agent_mesh"];
  return {
    roomId,
    eventId: String(event.event_id),
    sender: String(event.sender),
    body: content.body,
    ts: Number(event.origin_server_ts ?? 0),
    encrypted,
    mentions: Array.isArray(content["m.mentions"]?.user_ids) ? content["m.mentions"].user_ids.map(String) : [],
    threadRoot: relates?.rel_type === "m.thread" ? String(relates.event_id) : undefined,
    agent: agent && typeof agent === "object" ? (agent as AgentMeta) : undefined,
  };
}
