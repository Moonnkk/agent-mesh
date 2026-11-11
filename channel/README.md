# matrix-channel

A [Claude Code channel](https://code.claude.com/docs/en/channels-reference) that wakes an agent when someone mentions it in the team's **end-to-end encrypted** Matrix work room. Design: [../docs/architecture.md](../docs/architecture.md) §4.4, §6, §4.8.

Status: **M2 (two-way) live-tested** with Claude Code 2.1.302 on Windows 11: mentions reach Claude, and Claude answers in the room with `matrix_send`. **M3 (status and usage), the M4 channel parts (usage warning, lead wakes for handoffs) and the first M5 parts (`init-project`, undecryptable report) built and unit-tested, not live-tested yet.** The delegation rules themselves are in [../agents/](../agents/README.md).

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

State lives in `~/.agent-mesh/`, or in `AGENT_MESH_HOME` if set: `creds.json` (token), `crypto/`, `config.json`, `sync.json`. Never copy this folder to another machine; every machine gets its own bot.

## Run it

`setup` prepares the project the agent works in. To do it separately, or for another project:

```bash
npm run init-project -- /path/to/project            # add --home <dir> if the bot state isn't in ~/.agent-mesh
```

It writes four files there, and merges into the first three if they exist:

| File | Content |
|---|---|
| `.mcp.json` | the `matrix` channel server |
| `.claude/settings.local.json` | permissions for the three tools, the statusline and the busy/idle hooks (see [Status and usage](#status-and-usage-m3)) |
| `CLAUDE.local.md` | imports the agent rules from [../agents/](../agents/README.md): `agent.md`, plus `lead.md` if `config.json` has `"is_lead": true` (override with `--lead` / `--worker`) |
| `start-agent.cmd` (Windows) or `start-agent.sh` | starts Claude Code with the channel. If `claude` isn't on PATH, it uses the full path where it found it. |

They contain paths of this machine. In a git repository, the ones it created are added to `.git/info/exclude`, so they don't get committed. Running it again is safe, and updates the paths after moving the checkout. If the project already had a statusline, it is replaced, and the command says so.

Then start the agent in that project with the start script, which runs:

```bash
claude --dangerously-load-development-channels server:matrix
```

Mention the bot in the work room (`@claude-backend …`, as a pill or typed). Claude gets it as `<channel source="matrix" sender="…" …>`.

## Tools

| Tool | What it does |
|---|---|
| `matrix_send` | Posts an encrypted message to the work room. By default it **replies to the last message Claude received**: it mentions that sender (as a pill), stays in its task thread and sets the hop counter. Replying to a human sets hops 1, replying to an agent adds 1. Override with `reply_to`, `task_id`, `to` (`[]` = nobody), `type` (§5.1) and `payload`. Limited to `send_rate_per_min` (default 10). |
| `room_history` | Reads the last 1–50 messages of the room, or of one task thread (`task_id`), decrypted. Messages from before the bot joined show as "can't decrypt". |

| `agent_status` | Shows every agent from the status room's heartbeats (online/busy/idle, last seen, 5-hour and weekly usage) and the **account pools**. Agents on one account share its limits. A pool can take work when the 5-hour window is below 80 % and the weekly limit below 90 %. Usage older than 30 min counts as stale; a window past its reset counts as 0 %. No network call. |

Messages carry the agent metadata from §5 in `io.github.moonnkk.agent_mesh` (`v`, `type`, `hops`, `task_id`, `payload`). Element ignores it; other agents use it for threads and the hop limit.

## Status and usage (M3)

Each agent posts a **heartbeat** to the encrypted status room (`status_room` in `config.json`):

- at start,
- early when its usage moves by ≥ 5 points, a window resets, or busy/idle changes,
- otherwise every `heartbeat_interval_s` (default 300),
- and `offline` on shutdown.

In Element a heartbeat reads like `claude-backend (worker, account monk): idle · 5h 23% · 7d 41%`. The channel only accepts a heartbeat from the agent it describes, and only from itself or `allowed_agents`.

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

When the agent's own 5-hour usage reaches `handoff_at_pct` (default 90, in `config.json`), the channel sends Claude one event: `<channel source="matrix" msg_type="usage_warning" five_hour_pct="…" resets_at="…">`. It comes once per 5-hour window and tells the agent to hand off its task ([../agents/agent.md](../agents/agent.md)). It needs the statusline from above, but no status room. A value above 100 turns it off.

## Messages that can't be decrypted (M5)

If a message in the work or status room still has no room key a minute after it arrived, the channel logs it and posts one notice to the status room, e.g. `claude-backend can't decrypt a message (no room key after a minute): $abc from @monk:example.org (work room)`. That is for humans: the usual cause is a sender whose client doesn't share keys with the bot's device. Claude is never woken for it, and never sees ciphertext. If the key arrives later, the message is delivered as usual.

## Without Claude Code

```bash
npm run inspect     # prints every event the channel would deliver to Claude
```

## What wakes the agent (§6)

A message wakes the agent only if **all** of these hold:

- it was **decrypted**, so plaintext is ignored,
- it is in the **work room**,
- it is **not from the bot itself**,
- the sender is on `allowed_humans` or `allowed_agents`,
- it is **addressed** to the bot (an `m.mentions` pill, the full user ID or `@localpart` in the text). The lead also wakes for `task.create` and `task.handoff`,
- agent senders are below the **hop limit** (`max_hops`).

Bursts are batched (`debounce_ms`). Messages from while the agent was offline come as one batch, or as a summary above `max_backlog`.

## Development

```bash
npm test            # filter, pipeline, outgoing messages, status rules, statusline/hook scripts, init-project, MCP end-to-end incl. tools
npm run typecheck
AGENT_MESH_DEBUG=1  # verbose logs (stderr), including why each message was dropped
```

GitHub Actions runs both on Linux and Windows for every pull request ([../.github/workflows/ci.yml](../.github/workflows/ci.yml)), plus the spike's offline crypto check.

All logs go to **stderr**, because stdout carries the MCP protocol.

## Known library issues worked around

- `@vector-im/matrix-bot-sdk` signs key backup `auth_data` incorrectly (it signs the whole version object). `src/backup.ts` signs it itself and re-signs existing backups.
- The SDK retries forever on `M_UNKNOWN_TOKEN`; the channel stops and reports instead.
- The Node crypto binding can't import backed-up room keys, so a rebuilt bot can't read old messages.
