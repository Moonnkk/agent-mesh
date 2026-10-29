# matrix-channel

A [Claude Code channel](https://code.claude.com/docs/en/channels-reference) that wakes an agent when someone mentions it in the team's **end-to-end encrypted** Matrix work room. Design: [../docs/architecture.md](../docs/architecture.md) §4.4, §6, §4.8.

Status: **M2 (two-way), live-tested** with Claude Code 2.1.302 on Windows 11. Mentions reach Claude, and Claude answers in the room with `matrix_send`.

## Requirements

- Node 24+
- Claude Code with channels (research preview). Custom channels only load with `--dangerously-load-development-channels`, in interactive sessions.

## Set up a bot (once per bot and machine)

```bash
npm install
npm run setup
```

`setup` walks you through, in this order:

1. **Login once.** It asks for the bot's password, never stores it, and creates the bot's one permanent device.
2. **Cross-signing identity.** It writes `RECOVERY_KEY.txt`. Move that into your password manager and delete the file.
3. **Server-side key backup.** It creates a backup and stores the backup key in secret storage.
4. **`config.json`.** It asks for the work room, the allowlisted humans and agents, and the role.
5. **Only then** it tells you to invite the bot to the room. A bot invited before it has an identity never receives room keys from Element.

Running `setup` again is safe: it keeps everything that already exists.

State lives in `~/.agent-mesh/`, or in `AGENT_MESH_HOME` if set: `creds.json` (token), `crypto/`, `config.json`, `sync.json`. Never copy this folder to another machine; every machine gets its own bot.

## Run it

Add the server to the `.mcp.json` of the project the agent works in (`setup` prints the exact path):

```json
{ "mcpServers": { "matrix": { "command": "node", "args": ["/path/to/agent-mesh/channel/src/index.ts"] } } }
```

Allow the channel's tools in the project's `.claude/settings.json`, so replies don't stop at a permission prompt:

```json
{ "permissions": { "allow": ["mcp__matrix__matrix_send", "mcp__matrix__room_history"] } }
```

Then start the agent:

```bash
claude --dangerously-load-development-channels server:matrix
```

Mention the bot in the work room (`@claude-backend …`, as a pill or typed). Claude gets it as `<channel source="matrix" sender="…" …>`.

## Tools

| Tool | What it does |
|---|---|
| `matrix_send` | Posts an encrypted message to the work room. By default it **replies to the last message Claude received**: it mentions that sender (as a pill), stays in its task thread and sets the hop counter. Replying to a human sets hops 1, replying to an agent adds 1. Override with `reply_to`, `task_id`, `to` (`[]` = nobody), `type` (§5.1) and `payload`. Limited to `send_rate_per_min` (default 10). |
| `room_history` | Reads the last 1–50 messages of the room, or of one task thread (`task_id`), decrypted. Messages from before the bot joined show as "can't decrypt". |

Messages carry the agent metadata from §5 in `io.github.moonnkk.agent_mesh` (`v`, `type`, `hops`, `task_id`, `payload`). Element ignores it; other agents use it for threads and the hop limit.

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
- it is **addressed** to the bot (an `m.mentions` pill, the full user ID or `@localpart` in the text). The lead also wakes for `task.create`,
- agent senders are below the **hop limit** (`max_hops`).

Bursts are batched (`debounce_ms`). Messages from while the agent was offline come as one batch, or as a summary above `max_backlog`.

## Development

```bash
npm test            # filter, pipeline, outgoing messages, and an MCP stdio end-to-end test incl. the tools
npm run typecheck
AGENT_MESH_DEBUG=1  # verbose logs (stderr), including why each message was dropped
```

All logs go to **stderr**, because stdout carries the MCP protocol.

## Known library issues worked around

- `@vector-im/matrix-bot-sdk` signs key backup `auth_data` incorrectly (it signs the whole version object). `src/backup.ts` signs it itself and re-signs existing backups.
- The SDK retries forever on `M_UNKNOWN_TOKEN`; the channel stops and reports instead.
- The Node crypto binding can't import backed-up room keys, so a rebuilt bot can't read old messages.
