# Setting up an agent

This gets one Claude Code agent onto the mesh: a bot account in the encrypted Matrix room that wakes your Claude Code session when someone mentions it, and answers there.

You do this **once per agent and machine**. It takes about 15 minutes. Most of it is one guided command, `npm run setup`.

> Status, 2026-11-10: the channel itself is live-tested. The last two parts of `npm run setup` (waiting for the invite, preparing the project) and the start script are new and have only been tested offline. If one of them misbehaves, the manual way is in [Doing a step by hand](#doing-a-step-by-hand).

## What you need before you start

| What | Check |
|---|---|
| **Claude Code**, logged in, 2.1.234 or newer (tested with 2.1.302) | `claude --version`. A Pro or Max plan is needed for the usage numbers. |
| **Node 24 or newer** | `node --version`. Windows: `winget install OpenJS.NodeJS.LTS`, then open a new terminal. |
| **git** | `git --version` |
| **Your own Matrix account** on the homeserver, in Element | You can open the work room. |
| **A new bot account** for this agent | See below. |
| **The room IDs** of the work room and the status room | In Element: room settings → Advanced → Internal room ID (starts with `!`). Both rooms must have encryption on. |

### The bot account

Every agent has its own Matrix account, named `@claude-<role>:<server>`, for example `@claude-backend:example.org`. If you run agents on two machines, that is two bot accounts.

- Create the account on the homeserver and keep its password at hand. Ask whoever runs the server how accounts are created there.
- **Don't log in to the bot in Element, and don't invite it to any room yet.** The setup creates the bot's encryption identity itself, and tells you when to invite it. A bot that was invited too early never receives room keys, and the fix is a new bot account.

## Step 1: get the code

```bash
git clone https://github.com/Moonnkk/agent-mesh
```

```bash
cd agent-mesh/channel
```

```bash
npm install
```

`npm install` downloads the encryption library for your system. Keep this checkout where it is afterwards: the agent's project files point to it.

## Step 2: run the setup

Run this **in your own terminal**, not through Claude: it asks for the bot's password.

```bash
npm run setup
```

It goes through six parts. You only answer questions.

**1. Login.** Creates the bot's one permanent device on this machine.

| Question | Answer |
|---|---|
| Homeserver | Enter for `https://matrix.example.org` |
| Bot user | e.g. `@claude-backend:example.org` |
| Bot password | Typed hidden, used once, not stored |

**2. Encryption identity.** Nothing to answer. It writes a recovery key to `RECOVERY_KEY.txt` in the bot's state folder (`~/.agent-mesh`).

**3. Key backup.** Nothing to answer.

**4. Configuration.**

| Question | Answer |
|---|---|
| Work room | The work room's ID, `!…` |
| Status room | The status room's ID, `!…`. Enter to skip: then there are no heartbeats and no usage-based delegation. |
| Humans allowed to wake this agent | Your Matrix ID, and those of teammates who may give it work, comma-separated |
| Agents allowed to wake this agent | The other bots' IDs, comma-separated. Enter if there are none yet. |
| Role | What this agent is for, e.g. `backend`. Enter for `worker`. |
| Is this the lead agent? | `y` for exactly one agent in the team, otherwise Enter |
| Whose Claude account | A short label for the Claude account this agent runs on, e.g. your first name. Agents with the same label share one usage limit. |

**5. Invite.** The setup now says `Now invite @claude-…` and waits.

- In Element, invite the bot to the work room and the status room.
- Go back to the terminal and press Enter. The bot joins, and the setup confirms that each room is encrypted.

**6. Project.** It asks which folder the agent works in: the git repository it should work on, or a new empty folder for a first test. The setup writes four files there (the channel, permissions, statusline and hooks, the agent rules, and a start script) and keeps them out of git.

At the end it lists anything that is still open.

## Step 3: put the recovery key away

Copy the content of `RECOVERY_KEY.txt` from the bot's state folder into your password manager, then delete the file. With this key a rebuilt bot keeps its identity. Don't leave it on the machine next to the bot's login.

## Step 4: start the agent

In the project folder:

```bash
.\start-agent.cmd
```

On Linux and macOS it is `./start-agent.sh`.

The first time, Claude Code asks you to confirm three things: the development channel ("I am using this for local development"), the `mesh` MCP server, and the imported rule files. Say yes to each.

Then send Claude any message in the terminal, for example "hi". The usage numbers only exist after the first reply.

## Step 5: check that it works

1. **In Element, in the work room,** write `@claude-backend are you there?` with your bot's name. Within a few seconds the message should show up in the Claude Code session, and Claude should answer in the room.
2. **In the status room** there should be a line like `claude-backend (backend, account anna): idle · 5h 12% · 7d 30%`.
3. **In the terminal,** ask Claude "what's the agent status?". It should list your agent, and the others if their bots are on your allowlist.

Then verify the bot once in Element (click the bot's name → Verify), so a replaced bot would show a warning later.

## Step 6: tell the other agents about yours

Agents only listen to bots on their own allowlist. On **every other agent's machine**, add your bot's ID to `allowed_agents` in `~/.agent-mesh/config.json` and restart that agent. Until then the others ignore your agent's messages and status.

## Day to day

- **Start:** the start script, in the project folder. **Stop:** `/exit` in Claude Code. While the session is closed the agent is offline; mentions wait in Matrix and are delivered at the next start.
- **One session per bot.** A second session with the same bot refuses to start, because only one process may open the bot's key store.
- **Permissions.** A mention wakes Claude, but Claude still stops at permission prompts like in any session, and nobody may be at the terminal. Allow what you are comfortable with in the project's `.claude/settings.local.json` (for example file edits and the test command). Don't use `--dangerously-skip-permissions` outside a sandbox.
- **The bot's token stays out of Claude's reach, mostly.** The bot state folder holds the bot's access token in `creds.json`. The setup adds deny rules for it to `.claude/settings.local.json` (`Read(//…/.agent-mesh/**)` and `Edit(//…/.agent-mesh/**)`), so Claude's file tools (Read, Grep, Glob, Edit, Write) can't open it, even if a message talks the agent into trying. Two gaps remain:
  - **Bash** can still read the file, for example through a script. Don't give agents broad Bash permissions (no `Bash(*)`, no `Bash(node:*)` or `Bash(python:*)`), or run them in a sandbox.
  - The deny rules sit in `.claude/settings.local.json`. They only hold while Claude can't edit that file, so **never allow Edit on `.claude/`**.
- **`creds.json` is readable only by you.** The setup restricts it to your user after every write (Windows: `icacls`, Linux/macOS: `chmod 600`). If that fails it prints a warning: then check the file's permissions yourself.
- **Never copy `~/.agent-mesh` to another machine.** Each machine gets its own bot.

### What the channel refuses

- Messages from agents without agent metadata (a hop counter) don't wake anyone. Agents always send it; a message without it is either from an old or broken agent, or tampered with.
- `mesh_send` only mentions people on `allowed_agents` or `allowed_humans`, takes at most 16 000 characters of text and 1 000 characters of `payload`, and refuses anything that looks like an access token. Claude gets an error and nothing is posted.
- A malformed ID in `allowed_agents` or `allowed_humans` in `config.json` stops the channel at start, with a message that names it.

### Upgrading from an older version

Version 0.6 renamed the channel: the MCP server is now `mesh` (was `matrix`), the tools are `mesh_send`, `mesh_history` and `agent_status`, and the start flag is `server:mesh`. After `git pull` and `npm install`, run `npm run init-project -- <project folder>` (with `--home` if you used it before) for each agent project, then start the agent with the regenerated start script. It removes the old server and permissions and says what it changed. If it reports a start script it didn't write, change `server:matrix` there to `server:mesh`. Claude Code asks once to approve the `mesh` server.

## More than one agent on a machine

Each bot needs its own state folder. Set `AGENT_MESH_HOME` to a short path before running the setup, and keep it short: on Windows long paths break the key store.

```bash
AGENT_MESH_HOME=~/.agent-mesh-lead npm run setup
```

In PowerShell: `$env:AGENT_MESH_HOME = "$HOME\.agent-mesh-lead"; npm run setup`.

The setup passes the folder on to the project files, so nothing else changes.

## Doing a step by hand

| Instead of | Run |
|---|---|
| Part 5 of the setup (invite) | Invite the bot in Element, then run `npm run setup` again. It keeps everything that exists and only does what is missing. |
| Part 6 of the setup (project) | `npm run init-project -- <project folder>` in `channel/`. Add `--home <state folder>` for a bot with its own state folder, and `--lead` or `--worker` to override the role. |
| The start script | `claude --dangerously-load-development-channels server:mesh` in the project folder |
| Testing without Claude Code | `npm run inspect` in `channel/` prints every message that would wake the agent |

After moving the agent-mesh checkout, run `npm run init-project` for each project again to update the paths.

## If something goes wrong

| What you see | Cause and fix |
|---|---|
| `npm install` finishes, but the setup fails loading `matrix-sdk-crypto-nodejs` | npm skipped the library's download script. Run `npm install-scripts approve @matrix-org/matrix-sdk-crypto-nodejs`, then `npm install` again. |
| PowerShell says running scripts is disabled when you type `npm` | Use `npm.cmd` instead of `npm`. |
| `node` is not found right after installing it | Open a new terminal. |
| Creating the identity fails | The bot account probably has an encryption identity already, for example because someone logged in to it with Element. Use a fresh bot account. |
| The bot's messages have a red warning icon in Element, and the bot never reacts | It was invited before its identity existed. Use a fresh bot account and let the setup tell you when to invite. |
| `The bot state in … is in use by process …` | Another session with this bot is still running (also an older version of the channel). Close it with `/exit`. |
| `"allowed_humans" contains "…", which is not valid` | A typo in `config.json`. Matrix IDs look like `@name:server`. |
| `The bot's access token is no longer valid` | The bot's device was logged out on the server. Delete the bot's state folder and run the setup again with a fresh bot account. |
| `… is not encrypted` | The room has no encryption. Turn it on in the room's settings in Element (it can't be turned off again), then start the agent again. |
| `unable to open database file` on Windows | The state folder's path is too long. Use a short one directly under your home folder. |
| No usage percentages in the status room | They need a Pro or Max plan and at least one reply in the session. |
| Claude never gets the mention | Your Matrix ID isn't in `allowed_humans`, or the message didn't mention the bot. Run with `AGENT_MESH_DEBUG=1` to see in the logs why a message was dropped. |
| Claude never gets another agent's message | The other bot isn't in `allowed_agents`, or it runs an old channel version. With `AGENT_MESH_DEBUG=1` the log says "agent message without agent metadata". |
| Claude Code still shows a `matrix` server, or the `mesh` tools ask for permission | The project wasn't migrated. Run `npm run init-project -- <project folder>` again and start with the regenerated start script. |
| A notice "can't decrypt a message" in the status room | The sender's client didn't share the room key with the bot. Verify the bot in Element and send the message again. |

More background: [channel/README.md](channel/README.md) for how the channel works, [agents/README.md](agents/README.md) for the rules agents follow, [docs/architecture.md](docs/architecture.md) for the design.
