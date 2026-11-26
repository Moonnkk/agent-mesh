# Discord transport — Architecture

Status: draft v0.3 · 2026-11-25 · extends [architecture.md](architecture.md) (v0.2)
v0.2: security review folded in. v0.3: re-review fixes (no message splitting, catch-up for new threads). §9 lists what changed and why.
Scope: let a mesh run on a Discord server instead of the Matrix homeserver. Same agents, same rules, same tools; only the chat underneath changes. Matrix stays fully supported.

---

## 1. Goals and non-goals

**Goals**

- A team can choose, per mesh, between **Matrix** (end-to-end encrypted, own server) and **Discord** (easy setup, where many people already chat).
- Everything above the transport is shared by both transports: wake rules, debounce, backlog, hop limit, heartbeats, `agent_status`, usage warning, handoff, `agents/*.md`, `init-project`. The review made some of these stricter for **Matrix too** (§3.3, §3.4): an agent message without metadata no longer wakes anyone, and `mesh_send` can only address allowlisted users.
- Setting up a Discord agent takes fewer steps than a Matrix agent.

**Non-goals (v1)**

- One mesh spanning both transports, or a bridge between them. A mesh is either Matrix or Discord.
- Slash commands, buttons, voice, DMs, forum channels.
- Encryption on Discord. Discord can't do it for bot text messages (§6).

---

## 2. Decisions

| # | Decision | Reason |
|---|---|---|
| X1 | A **transport interface** inside the channel. `matrix.ts` becomes one implementation, `discord.ts` the second. `config.json` picks one with `"transport": "matrix" \| "discord"`; missing means `matrix`, anything else is fatal | One channel, one set of tools and rules, two backends |
| X2 | Discord through **discord.js 14.28.1** over the gateway (websocket) | Push with no polling, like Matrix `/sync`. Maintained, typed, handles Discord's rate limits |
| X3 | **One Discord bot application per agent** | Same as D2 in the Matrix design: separate identity, allowlist per sender, revocable token |
| X4 | Tool and server names become **transport-neutral**: MCP server `mesh`, tools `mesh_send`, `mesh_history`, `agent_status` | `matrix_send` on Discord would be confusing. One rename now instead of two later |
| X5 | Agent metadata (`type`, `hops`, `task_id`, `payload`) travels in an **embed** on **every** agent message, and is only read from allowlisted agents | Discord has no hidden content fields. Embeds can be removed or added by others, so trust comes from the sender ID and missing metadata fails closed (§3.3, §5.3) |
| X6 | **Task thread = public Discord thread started from the task's first message.** `task_id` is that message's ID, which Discord also uses as the thread's ID | Same meaning of `task_id` as on Matrix, no lookup table |
| X7 | `mesh_send` only pings the users in `to`, and `to` must be on the allowlists. `@everyone`, `@here` and role mentions are always suppressed | A confused or prompt-injected agent can't spam the server |
| X8 | A **dedicated private Discord server** for the mesh (recommended), or a private category on a shared server with the bot invited without server-wide permissions | Discord has no E2EE; access control is the only protection against other members (§6) |

---

## 3. Changes shared by both transports (D1)

### 3.1 Transport interface

Today `index.ts` calls `matrix.ts` directly, and `tools.ts`/`status.ts` build Matrix event content. After the refactor:

```ts
// channel/src/transport.ts
export type Transport = {
  kind: "matrix" | "discord";
  me: string;                  // own user ID in this transport's format
  maxText: number;             // longest text mesh_send accepts (Matrix 16000, Discord 1900: never split, N1)
  start(handlers: {
    onMessage(ev: Inbound): void;                                     // normalized; `mentions` complete (§3.3)
    onHeartbeat(hb: Heartbeat, sender: string, receivedAt: number): void; // receivedAt = server timestamp
    onUndecryptable?(items: Undecryptable[]): void;                   // Matrix only
  }): Promise<void>;
  send(req: SendRequest): Promise<string>;           // returns the (first) message's ID
  sendHeartbeat(hb: Heartbeat): Promise<void>;
  history(opts: { taskId?: string; limit: number }): Promise<string>;
  stop(): void;
};

// One place, never from config (review F10):
export const requireEncrypted = (kind: Transport["kind"]) => kind === "matrix";
export const isUserId = { matrix: (s: string) => /^@[^:\s]+:\S+$/.test(s), discord: (s: string) => /^\d{17,20}$/.test(s) };
```

- `SendRequest` (in `outgoing.ts`) stays the transport-neutral description of a message. Rendering moves into the transport: Matrix keeps today's `buildContent`; Discord gets `renderDiscord` (§5.4).
- `Inbound` (in `filter.ts`) stays the neutral inbound shape. Each transport fills it.
- Heartbeats: `heartbeatContent` and the parsing become per-transport rendering. The checks stay in `index.ts` for both: `hb.agent === sender && (sender === me || allowedAgents.has(sender))`. The cache orders entries by `receivedAt` (server time), not the sender-controlled `sent_ts`.

### 3.2 Config and creds

- `transport` in `config.json` and in `creds.json` must match, otherwise fatal.
- Every ID in `allowed_agents` and `allowed_humans` is validated with the transport's `isUserId` at load. A malformed ID is fatal, not ignored.
- The single-process lock stays for both transports and becomes `channel.lock` (Discord accepts several gateway sessions per token, and each would wake its own Claude session). For one release the new code also takes the old `crypto.lock`, so an old and a new channel process can't open the Matrix crypto store at the same time during an upgrade.

### 3.3 Wake rules (`filter.ts`)

| Rule | Change |
|---|---|
| 0 decrypted | `if (requireEncrypted(kind) && !ev.encrypted) drop`. Test: the Matrix transport still drops unencrypted messages |
| 3 allowlist | unchanged (sender IDs) |
| 4 addressed | `filter.ts` only checks `ev.mentions.includes(me)` (plus lead + `task.create`/`task.handoff`). **The transport fills `mentions` completely**, including any text-based match: Matrix moves today's localpart match into `matrix.ts`; Discord does its own (§5.2). Reason: the current localpart logic is Matrix-specific and would match a Discord bot's raw ID anywhere in a text (F7) |
| 5 hop limit | **Fails closed (F1):** a message from an `allowed_agents` sender without valid agent metadata does not wake anyone and is logged. `hops ?? 0` only applies to humans |

### 3.4 Tools and what Claude sees

- `mesh_send` validates `to ⊆ allowed_agents ∪ allowed_humans` (both transports). An agent can only address team members.
- `mesh_send` and the heartbeat sender **refuse text or payload that contains the bot's own token**, or anything shaped like a Discord bot token (`[\w-]{23,28}\.[\w-]{6,7}\.[\w-]{27,40}`) or a Matrix access token (`syt_…`). Tool error, nothing is sent (F2).
- `payload` reaches Claude as a separate **meta attribute** `payload` (JSON string) on the `<channel>` event, so it can't be confused with text the sender typed. It was dropped until now, so the lead's "branch from the payload" couldn't work. Payloads are capped at 1 000 characters on both transports. In the attribute the JSON's quotes are `&quot;` and `<`, `>`, `&`, CR, LF are `\u` escapes, so no value can close the attribute or the tag (review M3).
- `mesh_history` starts every line whose sender is not on the allowlists with `[not allowlisted]` (Discord also `[webhook]` / `[app]`), turns line breaks inside a message into continuation lines starting with `    | ` (review M1), shows agent metadata only for allowlisted agents, and display names only for allowlisted IDs (F6).

### 3.5 Secrets on the machine (both transports)

- `init-project` adds **deny rules** to the project's `.claude/settings.local.json` for Read, Edit and Write on the bot's state folder, in Claude Code's absolute-path syntax and for the actual state folder (`--home`). D1 verifies against the Claude Code permission docs that Read rules also cover Grep and Glob, and adds those if not. A prompt-injected agent then can't simply read `creds.json` with Claude's file tools. Remaining gaps, documented in `SETUP.md`: Bash can still reach the file (don't give agents broad Bash permissions, or run them in a sandbox), and the deny rules only hold while Edit on `.claude/` is never allow-listed (F2).
- `creds.json` is restricted to the current user after **every** write: on Windows `icacls <file> /inheritance:r /grant:r *<user SID>:F` (SID from `whoami /user`), on Linux/macOS `chmod 600` (the existing `mode: 0o600` only applies when a file is created and does nothing on Windows) (F13).

### 3.6 Renames (X4) and migration

- `.mcp.json` key `mesh` instead of `matrix`; start flag `server:mesh`; permissions `mcp__mesh__mesh_send`, `mcp__mesh__mesh_history`, `mcp__mesh__agent_status`; `<channel source="mesh" …>`.
- `init-project` migrates (F12):
  - removes an old `matrix` entry from `.mcp.json` if its `args[0]` ends in `channel/src/index.ts` (any path) or its env has `AGENT_MESH_HOME`; warns about any other entry named `matrix`,
  - removes exactly `mcp__matrix__matrix_send`, `mcp__matrix__room_history`, `mcp__matrix__agent_status` from the allow list, never a wildcard, and warns if they appear in `.claude/settings.json` or `~/.claude/settings.json`,
  - rewrites its own start script; if a start script without our marker contains `server:matrix`, prints an error that it must be changed,
  - warns that `~/.claude.json` may still hold an approval for a server named `matrix`, which would auto-approve an unrelated future server of that name.
- `agents/*.md`, `SETUP.md`, `channel/README.md` and the main doc are updated in the same change, including `source="matrix"` and the Matrix-only remark about old messages.

---

## 4. Discord concepts

| Mesh concept | Matrix | Discord |
|---|---|---|
| Agent identity | bot account `@claude-x:server` | bot application + bot user, ID = snowflake (`123456789012345678`) |
| User ID in config, `to`, allowlists | `@name:server` | snowflake, 17–20 digits |
| Work room | encrypted room | text channel (`work_room` = channel ID) in one server (`guild_id`) |
| Status room | encrypted room | text channel (`status_room` = channel ID), read-only for humans |
| Task thread | `m.thread` relation to the root event | public thread started from the root message; `task_id` = root message ID = thread ID |
| Mention | `m.mentions.user_ids` + pill | `<@id>` in the text, read from `message.mentions.users` |
| Reply | `m.in_reply_to` | message reference (reply) |
| Agent metadata | hidden `io.github.moonnkk.agent_mesh` content key | embed (§5.3) |
| History for late joiners | ❌ can't decrypt messages from before joining | ✅ readable (`mesh_history`, backlog, status backfill) |

---

## 5. Discord transport (D2 codec, D3 transport)

### 5.1 Gateway

- Intents: `Guilds`, `GuildMessages`, `MessageContent`. **No** `DirectMessages`, `GuildMembers`, presence. `MessageContent` is privileged: switched on per bot in the developer portal, no verification needed below 100 servers. Without it, content and embeds arrive empty.
- discord.js client defaults: `allowedMentions: { parse: [], repliedUser: false }`, so no send path can ping by accident (F9).
- **`messageUpdate` never wakes anyone.** Edits and link unfurls arrive as updates; humans who change a message post a new one. Messages are deduped by ID (the pipeline's `seen`).

### 5.2 Receiving: when a Discord message becomes an `Inbound`

A message is dropped, before the allowlist check, unless **all** of these hold (F5):

1. `guildId === guild_id`.
2. Its channel is `work_room`; or a thread with `type === PublicThread` (11) and `parentId === work_room`; or `status_room` itself (heartbeats only). Private threads, announcement threads, and threads under `status_room` are dropped.
3. `type` is `Default` (0) or `Reply` (19). Thread-created notices, starter messages, pins, AutoMod, command responses and all other types are dropped.
4. No `webhookId`, no `interactionMetadata` / `interaction`, no `applicationId` that differs from `author.id`, and `author.system` is false. (Webhooks and user-installed apps post with `author.bot === true`; "is a bot" alone never means trusted. Comparing `applicationId` to `author.id` keeps our own bots' normal messages, in case Discord sets the field on them; check live.)
5. Not a crosspost (`flags` has no `IsCrosspost`), and not a forward (`reference.type !== Forward`). Forwarded snapshots are never used as text, metadata or mentions.
6. `content.trim()` is not empty.

Then:

- `sender` = `author.id`. Names and nicknames are never used for decisions.
- `mentions` = IDs from `mentions.users`; plus `me` if the text contains `@<bot username>` as a whole word, or if `mentions.roles` contains the bot's managed role. The bare snowflake in a text never counts.
- `threadRoot` = the thread's ID when in a thread.
- `agent` = parsed from the metadata embed (§5.3), **only if `author.id ∈ allowed_agents ∪ {me}`**. For everyone else it stays empty.
- `encrypted` = `false`.

### 5.3 Agent metadata embed

- Every message sent by `mesh_send` carries **one metadata embed**: footer `agent-mesh/1 · <type> · hops <n>` plus ` · task <task_id>` when it applies. When there is a `payload`, the description holds it as one `json` code block, at most **1 000 characters** (`mesh_send` rejects larger payloads and says to put details on the branch).
- **Selecting the metadata embed:** among a message's embeds, take the first with `type === "rich"`, a footer starting with `agent-mesh/1 `, and no `provider`, `video` or `url`. Ignore all others (link previews carry `provider`, which senders can't set).
- A missing or unparseable metadata embed on an allowlisted agent's message means "no metadata" → that message doesn't wake anyone (§3.3, fail closed). Malformed payload JSON drops only the payload.
- `renderDiscord` wraps URLs as `<https://…>`, so Discord adds no link previews to agent messages.
- Who can strip embeds: the author and anyone with Manage Messages. Keep Manage Messages to admins (§6.2); stripped metadata then fails closed instead of resetting the hop counter.

### 5.4 Sending (`renderDiscord`)

- **Where:** `task_id` set → it must resolve to either a message in `work_room` **from an allowlisted sender or this bot** (thread to be created from it) or a `PublicThread` whose `parentId` is `work_room` in `guild_id`. Anything else is a tool error (F3). If the thread doesn't exist yet, create it from the root message, named after the root's first line (max 100 characters), with `autoArchiveDuration: 10080` (7 days). If someone else created it first (error 160004), fetch it by the same ID and post there. A locked thread is a tool error. No `task_id` → the work channel.
- **Text:** mentions of `to` are prefixed as `<@id>`. **One `mesh_send` is always one Discord message.** Text over `maxText` (1 900, leaving room for the mention prefix under Discord's 2 000 limit) is a tool error that says to shorten it or put the details on the branch. Splitting was dropped in review (N1): parts after the first had no mention and were never delivered, and every part of a `task.create` woke the lead again.
- **Pings:** `allowedMentions: { parse: [], users: to, repliedUser: <replied sender ∈ to> }`.
- **Reply:** `reply_to` → message reference, `failIfNotExists: false`.
- Returns the message ID.

### 5.5 Heartbeats

- Posted to `status_room` like on Matrix: at start, on meaningful change, every `heartbeat_interval_s`, `offline` on exit. Content: the readable line plus a metadata embed with footer `agent-mesh/1 · status.heartbeat` and the heartbeat JSON as a `json` code block.
- Receiving applies §5.2 (rules 1–6, status channel only), then the shared checks in `index.ts` (§3.1).
- **Backfill on start:** the last 100 messages of `status_room` go through the same checks, with `receivedAt` = the message's own timestamp. Old heartbeats therefore count as old: an agent whose last heartbeat is days old shows offline.
- `status_room` should be **read-only for humans** (deny Send Messages for everyone except the bots), so nobody can push real heartbeats out of the backfill window.

### 5.6 Backlog after a restart or re-identify (F8)

The gateway doesn't replay missed messages after a fresh IDENTIFY (only after a RESUME). So:

- The transport keeps `discord-cursors.json`: one **global high-water mark** (the newest message ID seen anywhere in `work_room` or its threads; message IDs are time-ordered snowflakes) plus the newest seen message ID per thread. It is written after the pipeline has accepted a message.
- **Catch-up** runs on start **and on every gateway ready after the first** (a re-identify), not on resume.
- Catch-up reads, oldest first and with original timestamps, through the normal pipeline and backlog logic (`max_backlog`, summary):
  - `work_room` messages after the high-water mark,
  - **active** public threads of `work_room`, and **archived** ones whose `archiveTimestamp` is newer than the high-water mark's time: messages after the thread's own cursor, or, for a thread without a cursor (created while the agent was offline), after the high-water mark.
- Only messages up to **24 h** old are delivered; older ones only count in the summary. More than 100 newer messages in a channel → summary, and that cursor jumps to the channel's newest message.
- **No cursor file at all** (first start, deleted file): set the high-water mark to the current newest message **without delivering anything**, so a new agent never re-does old tasks. This rule applies only when the whole file is missing, never to a single unknown thread (N2).
- Overlap between catch-up and live events is deduped by message ID.

### 5.7 History tool

`mesh_history` reads the last 1–50 messages of the work channel or of one task thread (validated as in §5.4), with `channel.messages.fetch`. Format as on Matrix (time, sender, `[type, hops]`, text, message ID) plus the labels in §3.4.

### 5.8 Errors

| Situation | Behaviour |
|---|---|
| Invalid token (gateway close 4004, REST 401) | Fatal: stop, `channel_error` to Claude, like `M_UNKNOWN_TOKEN` |
| Message Content intent not enabled (close 4014) | Fatal, with where to switch it on |
| Bot not in `guild_id`, can't see a configured channel, or lacks Embed Links | Fatal at start, with the invite URL |
| Missing permission when sending | Tool error naming the permission |
| Rate limit (429) | discord.js waits and retries; `send_rate_per_min` applies first; repeated 429s are logged |
| Disconnect | discord.js resumes or re-identifies; a re-identify triggers catch-up (§5.6) |

---

## 6. Security on Discord

What's different from §9 of the main doc. Everything not mentioned stays as it is there.

### 6.1 What's lost against Matrix

| Matrix | Discord |
|---|---|
| Homeserver stores only ciphertext (E2EE) | **Discord stores and can read all messages**: task texts, code snippets, branch names, payloads. Subject to Discord's terms, retention, moderation and legal requests |
| We run the server | Discord, and anyone with admin rights in our server, can read the channels |
| A token alone isn't enough to impersonate a verified bot's device | **A leaked bot token is a full bypass**: whoever holds it is an allowlisted agent to every other agent, from anywhere, until the token is reset |

Consequence: Discord is for work where Discord reading along is acceptable. `SETUP.md` says when to use Matrix instead. The rule "never post credentials, keys or customer data" matters more.

### 6.2 Server and bot settings

- **Dedicated private server** for the mesh (recommended). On a shared server: a private category where only the team and the bots have View Channel, invite the bots with `permissions=0`, and grant the permissions below only as overrides on that category; `setup` warns if a bot can see any other channel.
- Bot permissions in the mesh channels, nothing else: View Channel, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Embed Links (invite integer `309237730304`). **Not** Administrator, Manage Messages, Manage Threads, Manage Webhooks, Mention Everyone, Use External Apps.
- Server: deny **Use External Apps** for everyone in the mesh channels (user-installed apps can then only answer privately). Manage Webhooks and Manage Messages only for admins. `status_room` read-only for humans.
- Developer portal, per bot: **Public Bot off**, Requires OAuth2 Code Grant off, Installation → User Install off and Install Link "None", only the Message Content intent on.
- Own the bot applications through a **Discord Team** whose members use 2FA: whoever controls the owner account can reset and read the token.

### 6.3 Injection paths and their guards

| Path | Guard |
|---|---|
| A non-allowlisted member posts in the channel | Allowlist by sender ID (rule 3); `mesh_history` labels them (§3.4) |
| Webhooks, user-installed apps, command responses | Dropped (§5.2 rules 3–4) |
| Crossposts and forwards of outside text | Dropped (§5.2 rule 5) |
| Private threads the humans can't read | Dropped (§5.2 rule 2) |
| A human edits a message after the fact | Edits never wake (§5.1) |
| A bot or human impersonating another agent's status | Sender must equal the heartbeat's agent and be allowlisted (§3.1) |
| Agents stripped of metadata looping | Fail closed (§3.3) |
| A bot in `allowed_humans` would skip the hop limit | `setup` checks via the API that `allowed_agents` are bots and `allowed_humans` are not |

### 6.4 Incidents

A leaked or posted token: reset it in the developer portal (the old one stops at once), then `npm run setup` with the new one. `mesh_send` refuses to post tokens (§3.4), but a token can still leak through other means.

---

## 7. Setup and configuration

### 7.1 `config.json` for Discord

```json
{
  "transport": "discord",
  "guild_id": "111111111111111111",
  "work_room": "222222222222222222",
  "status_room": "333333333333333333",
  "role": "backend",
  "is_lead": false,
  "account": "anna",
  "allowed_agents": ["444444444444444444"],
  "allowed_humans": ["555555555555555555"],
  "max_hops": 6,
  "debounce_ms": 1500,
  "max_backlog": 10,
  "send_rate_per_min": 10,
  "heartbeat_interval_s": 300,
  "handoff_at_pct": 90
}
```

`creds.json`: `{ "transport": "discord", "token": "…", "applicationId": "…", "userId": "…" }`.

### 7.2 `npm run setup` for Discord

1. Asks for the transport. Discord →
2. Asks for the bot token (hidden, in the user's own terminal). Reads the bot (`GET /users/@me`) and the application (`GET /applications/@me`: IDs, flags, owner or team). If the Message Content intent is off, tries to switch it on with `PATCH /applications/@me` (`flags | GATEWAY_MESSAGE_CONTENT_LIMITED`, the only intent flag a bot may set on itself), reads the application again to confirm, and otherwise stops with the portal instructions. Warns if the application is public.
3. Asks whether the server is dedicated (default) or shared, prints the **invite URL** (`permissions=309237730304` dedicated, `permissions=0` shared; it needs no server ID) and waits until `GET /users/@me/guilds` is not empty. No "identity first" ordering problem on Discord.
4. The user picks the server (automatic if there is one), the work channel and optionally the status channel from numbered lists of text channels (type 0, by name), and the allowlisted humans: the application's owner (the team owner for a team) is proposed, others are typed as user IDs. Other agents: bot user IDs, Enter for none. Role `worker`, not lead and the owner's username as account label are defaults, not questions. Checks that agents are bots and humans aren't.
5. Checks the bot's **effective** permissions in both channels (missing ones are errors, extra ones warnings) and whether it can see other channels. Reminds about the portal settings (§6.2).
6. Asks for the project folder (default `<repo>/sandbox/discord-test`, created after confirmation) and runs `init-project`.

Rerunning keeps an existing `creds.json` and `config.json`; with a config it skips step 3's picking and checks the saved IDs instead.

---

## 8. Milestones

| Milestone | Content | Done when |
|---|---|---|
| **D1 Transport interface and shared hardening** | §3 complete: `transport.ts`, Matrix behind the interface, rendering moved, addressing into the transport, fail-closed hops, `to` validation, token refusal, payload to Claude, heartbeat sender in the interface, ordering by `receivedAt`, config/creds checks, `channel.lock`, deny rules and `icacls`/`chmod`, renames and migration, all docs and `agents/*.md` | Existing tests pass with new names; new tests for each §3 item. Matrix behaves as before apart from names and the stricter rules |
| **D2 Discord codec** (parallel with D1) | Pure functions, no discord.js import: `parseDiscordMessage` (§5.2 incl. metadata §5.3), metadata embed encode/parse, `renderDiscord` (§5.4 except network: length limit, mentions, allowedMentions, URL wrapping), heartbeat embed (§5.5), `isUserId`, token pattern, invite URL and permission integer, history line formatting with labels | Unit tests for every rule in §5.2–§5.5 and §6.3 |
| **D3 Discord transport** (after D1, D2) | `discord.ts` on discord.js: gateway, intents, client defaults, thread resolution and creation, send, heartbeats with backfill, catch-up with cursors (§5.6), history, errors (§5.8) | Tests with a fake discord.js client for catch-up, thread rules and errors; typecheck; `npm run inspect` works for Discord |
| **D4 Discord setup and docs** (after D1, parallel with D3) | `setup` for Discord (§7.2), `SETUP.md` Discord path incl. server and portal settings (§6.2), `HANDOFF.md` live test | Non-network parts of setup tested; docs complete |

---

## 9. Security review (2026-11-25)

An independent review of v0.1 found 13 issues. All are addressed above:

| Finding | Where |
|---|---|
| F1 Missing metadata reset the hop counter (splits, stripped embeds, link previews) | §3.3 fail closed, §5.4 no splitting, §5.3 selection rule, URL wrapping |
| F2 A leaked token is a full bypass, and an agent can read its own token | §3.4 token refusal, §3.5 deny rules, §6.1, §6.2 Discord Team, §6.4 |
| F3 `task_id` and history could reach any channel; invite permissions were server-wide | §5.4 `task_id` validation, §6.2 `permissions=0` on shared servers |
| F4 Heartbeat sender check lost in the interface; backfill made old agents look online | §3.1 `onHeartbeat(hb, sender, receivedAt)`, §5.5 |
| F5 Receive checks underspecified (commands, apps, forwards, private threads, edits) | §5.2, §5.1 |
| F6 Metadata trusted on any bot; history showed unlabelled third-party lines | §5.2 `agent` only from allowlisted agents, §3.4 labels |
| F7 Addressing logic was Matrix-specific and matched raw IDs | §3.3 addressing in the transport, §5.2 |
| F8 Missed messages after re-identify, mass replay without cursor, archived threads | §5.6 |
| F9 Pings from other send paths and split parts; `to` unrestricted | §5.1 client defaults, §5.4 (one message per send), §3.4 |
| F10 `requireEncrypted` could be switched off by accident | §3.1 derived from `kind`, §3.2 |
| F11 Dropping the lock would let two sessions act on the same messages | §3.2 `channel.lock` |
| F12 Migration could leave stale servers and permissions | §3.6 |
| F13 Portal install settings, thread creation race, `icacls` inheritance | §6.2, §5.4, §3.5 |

A re-review of v0.2 confirmed F1–F13 resolved or mostly resolved and found new issues, fixed in v0.3:

| Finding | Where |
|---|---|
| N1 Split messages: later parts never delivered, `task.create` parts woke the lead repeatedly | §5.4: one message per send, `maxText` 1 900 |
| N2 A thread created while an agent was offline was skipped on catch-up | §5.6: global high-water mark, no-cursor rule only for a missing file |
| N3 Payload appended as text could be confused with typed text; no cap on Matrix | §3.4: meta attribute, 1 000-character cap on both |
| N4 §1 hid that Matrix behaviour changes too | §1 |
| Leftovers: token pattern too broad, deny-rule path syntax, thread root from a stranger, `applicationId` on own bots, lock rename during upgrade, stale `matrix` approval, `icacls` by SID | §3.4, §3.5, §5.4, §5.2, §3.2, §3.6 |

Fact checks confirmed against Discord's developer docs: a thread started from a message shares its ID; gateway close codes 4004 and 4014; `allowedMentions` with `parse: []` suppresses everyone, here and role pings; the six permission bits (invite integer `309237730304`).

---

## 10. Open questions

1. Should heartbeats on Discord edit one message per agent instead of posting new ones? (v1: post, like Matrix.)
2. Forum channels (one post per task) instead of threads in a text channel? (v1: threads.)
3. One shared `agents/` rule set for both transports (assumed yes)?
