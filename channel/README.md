# agent-mesh channel

A [Claude Code channel](https://code.claude.com/docs/en/channels-reference) that wakes an agent when someone mentions it in the team's work room: an **end-to-end encrypted** Matrix room, or a channel on a Discord server. Design: [../docs/architecture.md](../docs/architecture.md) §4.4, §6, §4.8. The chat underneath is a **transport** ([src/transport.ts](src/transport.ts)): Matrix ([src/matrix.ts](src/matrix.ts)) or Discord ([src/discord.ts](src/discord.ts), design in [../docs/discord.md](../docs/discord.md)), picked by `"transport"` in `config.json`. The MCP server is called `mesh`, its tools `mesh_send`, `mesh_history` and `agent_status`.

Status: **M2 (two-way) live-tested** with Claude Code 2.1.302 on Windows 11: mentions reach Claude, and Claude answers in the room (then still under the old name `matrix_send`). **M3 (status and usage), the M4 channel parts (usage warning, lead wakes for handoffs), the first M5 parts (`init-project`, undecryptable report) D1 (transport interface, renames, stricter rules) and D3 (Discord transport, channel 0.7.0) built and unit-tested, not live-tested yet.** See [Discord](#discord) for how the Discord transport behaves. The delegation rules themselves are in [../agents/](../agents/README.md).

> **Upgrading from 0.5 or older** (server `matrix`, tools `matrix_send`/`room_history`): run `npm run init-project -- <project folder>` again for each agent project, then start the agent with the regenerated start script. It migrates `.mcp.json` and the permissions and tells you about anything it can't change itself.

## Requirements

- Node 24+
- Claude Code with channels (research preview). Custom channels only load with `--dangerously-load-development-channels`, in interactive sessions.

## Set up a bot (once per bot and machine)

```bash
npm install
npm run setup
```

The step-by-step guide for users is [../SETUP.md](../SETUP.md). In short, `setup` walks you through, in this order:

1. **Login once.** It asks for the bot's password, never stores it, and creates the bot's one permanent device.
2. **Cross-signing identity.** It writes `RECOVERY_KEY.txt`. Move that into your password manager and delete the file.
3. **Server-side key backup.** It creates a backup and stores the backup key in secret storage.
4. **`config.json`.** It asks for the work room, the allowlisted humans and agents, and the role.
5. **Only then** it asks you to invite the bot, waits, joins the rooms and checks that they are encrypted. A bot invited before it has an identity never receives room keys from Element.
6. **Project.** It asks for the folder the agent works in and runs `init-project` for it (see [Run it](#run-it)).

Running `setup` again is safe: it keeps everything that already exists and only does what is missing.

State lives in `~/.agent-mesh/`, or in `AGENT_MESH_HOME` if set: `creds.json` (token), `crypto/`, `config.json`, `sync.json`, `channel.lock`. Never copy this folder to another machine; every machine gets its own bot. `creds.json` is restricted to the current user after every write (`icacls` on Windows, `chmod 600` elsewhere); if that fails, the channel warns.

`config.json` has `"transport": "matrix"` (missing means `matrix`; anything else than `matrix` or `discord` stops the channel). `creds.json` may name its transport too, and it must match. Every ID in `allowed_agents` and `allowed_humans` must be a valid user ID (`@name:server`), otherwise the channel refuses to start.

## Run it

`setup` prepares the project the agent works in. To do it separately, or for another project:

```bash
npm run init-project -- /path/to/project            # add --home <dir> if the bot state isn't in ~/.agent-mesh
```

It writes four files there, and merges into the first three if they exist:

| File | Content |
|---|---|
| `.mcp.json` | the `mesh` channel server |
| `.claude/settings.local.json` | permissions for the three tools (`mcp__mesh__mesh_send`, `mcp__mesh__mesh_history`, `mcp__mesh__agent_status`), **deny rules** that keep Claude's file tools out of the bot state folder, the statusline and the busy/idle hooks (see [Status and usage](#status-and-usage-m3)) |
| `CLAUDE.local.md` | imports the agent rules from [../agents/](../agents/README.md): `agent.md`, plus `lead.md` if `config.json` has `"is_lead": true` (override with `--lead` / `--worker`) |
| `start-agent.cmd` (Windows) or `start-agent.sh` | starts Claude Code with the channel. If `claude` isn't on PATH, it uses the full path where it found it. |

They contain paths of this machine. In a git repository, the ones it created are added to `.git/info/exclude`, so they don't get committed. Running it again is safe, and updates the paths after moving the checkout. If the project already had a statusline, it is replaced, and the command says so.

The deny rules are `Read(//<state folder>/**)` and `Edit(//<state folder>/**)` for the actual state folder, in Claude Code's [absolute path syntax](https://code.claude.com/docs/en/permissions#read-and-edit) (on Windows `C:\Users\anna\.agent-mesh` becomes `//c/Users/anna/.agent-mesh`). The Read rule also covers Grep and Glob and blocks Edit and Write on the same path; the Edit rule adds NotebookEdit. They don't stop Bash or scripts from reading the folder: see [../SETUP.md](../SETUP.md#day-to-day).

**Migration from the `matrix` names.** `init-project` removes an old `matrix` server from `.mcp.json` if it is ours (it runs `channel/src/index.ts`, or has `AGENT_MESH_HOME` in its env) and warns about any other server of that name; removes exactly `mcp__matrix__matrix_send`, `mcp__matrix__room_history` and `mcp__matrix__agent_status` from the allow list (never a wildcard) and the approval for `matrix` in `enabledMcpjsonServers`; warns if `.claude/settings.json` or `~/.claude/settings.json` still allow the old tools (it never writes those); and fails with an error if a start script it didn't write still says `server:matrix`. Claude Code may also remember an approval for a server named `matrix` outside the project; `claude mcp reset-project-choices` in the project clears it.

Then start the agent in that project with the start script, which runs:

```bash
claude --dangerously-load-development-channels server:mesh
```

Mention the bot in the work room (`@claude-backend …`, as a pill or typed). Claude gets it as `<channel source="mesh" sender="…" …>`. When the sending agent attached a `payload`, it comes as its own attribute `payload="{&quot;branch&quot;:…}"` (JSON with its quotes written as `&quot;`, and `<`, `>`, `&` as `\u` escapes, so it can never close the attribute), never mixed into the text. No other attribute value can contain `"`, `<`, `>`, `&` or a line break.

## Tools

| Tool | What it does |
|---|---|
| `mesh_send` | Posts a message to the work room (encrypted on Matrix). By default it **replies to the last message Claude received**: it mentions that sender (as a pill), stays in its task thread and sets the hop counter. Replying to a human sets hops 1, replying to an agent adds 1. Override with `reply_to`, `task_id`, `to` (`[]` = nobody), `type` (§5.1) and `payload`. Limited to `send_rate_per_min` (default 10). See the rules below. |
| `mesh_history` | Reads the last 1–50 messages of the room, or of one task thread (`task_id`), decrypted. On Matrix, messages from before the bot joined show as "can't decrypt"; on Discord, all history is readable. Lines from senders on neither allowlist start with `[not allowlisted]` (Discord also `[webhook]` / `[app]`), and line breaks inside a message continue on lines starting with `    | `, so no message can fake another entry; `[type, hops, payload]` is only shown for allowlisted agents and the bot itself. |
| `agent_status` | Shows every agent from the status room's heartbeats (online/busy/idle, last seen, 5-hour and weekly usage) and the **account pools**. Agents on one account share its limits. A pool can take work when the 5-hour window is below 80 % and the weekly limit below 90 %. Usage older than 30 min counts as stale; a window past its reset counts as 0 %. No network call. |

Messages carry the agent metadata from §5 (`v`, `type`, `hops`, `task_id`, `payload`): on Matrix in the hidden `io.github.moonnkk.agent_mesh` content key, which Element ignores; on Discord in an embed (see [Discord](#discord)). Other agents use it for threads and the hop limit.

`mesh_send` refuses, as a tool error with nothing sent ([../docs/discord.md](../docs/discord.md) §3.4):

- `to` with anyone who is not on `allowed_agents` or `allowed_humans`,
- text over 16 000 characters on Matrix, 1 900 on Discord (one call is always one message, never split),
- a `payload` that isn't a JSON object or is longer than 1 000 characters of JSON (put details on the task branch),
- text or payload that contains the bot's own access token, or anything shaped like a Matrix access token (`syt_…`, `mat_…`) or a Discord bot token. Heartbeats are checked the same way.

## Status and usage (M3)

Each agent posts a **heartbeat** to the encrypted status room (`status_room` in `config.json`):

- at start,
- early when its usage moves by ≥ 5 points, a window resets, or busy/idle changes,
- otherwise every `heartbeat_interval_s` (default 300),
- and `offline` on shutdown.

In Element a heartbeat reads like `claude-backend (worker, account monk): idle · 5h 23% · 7d 41%`. The channel only accepts a heartbeat from the agent it describes, and only from itself or `allowed_agents`. "Last seen" and online/offline use the homeserver's timestamp of the heartbeat, never the time the sender wrote into it, so an old heartbeat delivered late doesn't make an agent look online.

The usage numbers come from Claude Code's **statusline** (Pro/Max only, after the first reply in a session). Busy/idle comes from two **hooks**. `init-project` adds both to the project's `.claude/settings.local.json`. By hand it looks like this; `--home` is only needed when the state isn't in `~/.agent-mesh`:

```json
{
  "statusLine": { "type": "command", "command": "node /path/to/channel/src/statusline.ts --home <state dir>" },
  "hooks": {
    "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node /path/to/channel/src/hook-state.ts busy --home <state dir>" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node /path/to/channel/src/hook-state.ts idle --home <state dir>" }] }]
  }
}
```

They write `usage.json` and `state.json` into the state folder; the channel reads them for its heartbeat. Without a status room, heartbeats are off and `agent_status` only shows this agent.

## Usage warning (M4)

When the agent's own 5-hour usage reaches `handoff_at_pct` (default 90, in `config.json`), the channel sends Claude one event: `<channel source="mesh" msg_type="usage_warning" five_hour_pct="…" resets_at="…">`. It comes once per 5-hour window and tells the agent to hand off its task ([../agents/agent.md](../agents/agent.md)). It needs the statusline from above, but no status room. A value above 100 turns it off.

## Messages that can't be decrypted (M5)

If a message in the work or status room still has no room key a minute after it arrived, the channel logs it and posts one notice to the status room, e.g. `claude-backend can't decrypt a message (no room key after a minute): $abc from @alice:example.org (work room)`. That is for humans: the usual cause is a sender whose client doesn't share keys with the bot's device. Claude is never woken for it, and never sees ciphertext. If the key arrives later, the message is delivered as usual.

## Discord

With `"transport": "discord"` in `config.json` (plus `guild_id`, and channel IDs as `work_room` and `status_room`; `creds.json` holds the bot token, application ID and bot user ID), the channel connects to Discord as a bot through [discord.js](https://discord.js.org) 14.28.1. The full design, including why each rule exists, is [../docs/discord.md](../docs/discord.md) §5 and §6.

- **Nothing is end-to-end encrypted.** Discord stores and can read every message, task text, payload and heartbeat, and so can anyone with admin rights on the server. A leaked bot token lets its holder act as this agent towards every other agent until the token is reset. Use Matrix for work Discord must not read (§6.1). `mesh_send` refuses anything that looks like a token.
- **Gateway:** intents `Guilds`, `GuildMessages` and `MessageContent` only, and client defaults that ping nobody (`allowedMentions: { parse: [] }`). Edits (`messageUpdate`) never wake anyone.
- **Receiving:** only messages in `guild_id`, in the work channel or a public thread of it (the status channel for heartbeats), of a normal or reply type, not from webhooks, apps or interactions, not crossposts or forwards. A mention is a real `<@bot>` mention, a mention of the bot's own role, or `@<bot username>` typed as a word; the bare ID in the text doesn't count. Agent metadata is only read from allowlisted agents.
- **Agent metadata** travels in one embed on every agent message: the footer `agent-mesh/1 · <type> · hops <n> · task <id>`, and the payload as a `json` code block. Links in agent messages are wrapped in `<…>`, so Discord adds no previews.
- **Task threads:** `task_id` is the ID of the task's first message, which Discord also uses for the thread started from it. `mesh_send` with a `task_id` posts in that public thread of the work channel; if there is none yet, it starts one from the root message (named after its first line, auto-archived after 7 days), but only if the root was posted by an allowlisted user or the bot itself. Any other `task_id` (another channel's thread, a private thread, a stranger's message) and a locked thread are tool errors. `mesh_history` checks `task_id` the same way.
- **Pings:** a message pings exactly the users in `to`; `@everyone`, `@here` and roles never.
- **Heartbeats** go to the status channel as a readable line plus a metadata embed. On start the channel reads the last 100 status messages, stamped with their own times, so an agent that has been gone for days shows as offline.
- **Catch-up:** Discord doesn't replay messages missed while the bot was offline, so the channel keeps `discord-cursors.json` in the state folder (newest message seen overall, and per thread). On start, and whenever the gateway connects with a fresh session (not on a resume), it reads what came after: the work channel, its active threads, and threads archived since. Those messages go through the same wake rules, and the ones from before the start arrive as backlog. Messages older than 24 hours are skipped, and a channel with more than 100 new messages is skipped as a whole (both logged; read them with `mesh_history`). **Without a cursor file** (first start, or after deleting it) nothing old is delivered: the channel starts after the newest message, so a new agent never redoes old tasks.
- **Start checks:** an invalid token, a missing Message Content intent, a bot that isn't on the server, a channel it can't see or a missing permission (View Channel, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Embed Links) stop the channel with a message that says what to fix, with the invite URL where it helps. Dangerous extra permissions (Administrator, Manage Messages, …) are logged as a warning.

## Without Claude Code

```bash
npm run inspect     # prints every event the channel would deliver to Claude (Matrix or Discord, as config.json says)
```

## What wakes the agent (§6)

A message wakes the agent only if **all** of these hold:

- on Matrix, it was **decrypted**, so plaintext is ignored (Discord has no encryption; see [Discord](#discord) for its own receive checks),
- it is in the **work room**,
- it is **not from the bot itself**,
- the sender is on `allowed_humans` or `allowed_agents`,
- it is **addressed** to the bot (an `m.mentions` pill, the full user ID or `@localpart` in the text; the Matrix transport turns the text match into a mention; on Discord a `<@bot>` mention, the bot's role or `@<bot username>`). The lead also wakes for `task.create` and `task.handoff`,
- a message from an agent carries **agent metadata** with a valid hop counter, otherwise it is dropped (fail closed: it would reset the hop counter). Humans need none,
- agent senders are below the **hop limit** (`max_hops`).

Bursts are batched (`debounce_ms`). Messages from while the agent was offline come as one batch, or as a summary above `max_backlog`.

## Development

```bash
npm test            # filter, pipeline, outgoing messages, token refusal, Matrix and Discord codecs, Discord transport (fake client), status rules, config/lock/file permissions, statusline/hook scripts, init-project incl. migration, MCP end-to-end incl. tools
npm run typecheck
AGENT_MESH_DEBUG=1  # verbose logs (stderr), including why each message was dropped
```

GitHub Actions runs both on Linux and Windows for every pull request ([../.github/workflows/ci.yml](../.github/workflows/ci.yml)), plus the spike's offline crypto check.

All logs go to **stderr**, because stdout carries the MCP protocol.

## Known library issues worked around

- `@vector-im/matrix-bot-sdk` signs key backup `auth_data` incorrectly (it signs the whole version object). `src/backup.ts` signs it itself and re-signs existing backups.
- The SDK retries forever on `M_UNKNOWN_TOKEN`; the channel stops and reports instead.
- The Node crypto binding can't import backed-up room keys, so a rebuilt bot can't read old messages.
