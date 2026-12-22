# Handoff: where we left off

Last updated: 2026-12-21 (laptop). **Everything is merged on `main`** (channel 0.9.0, 255 tests, CI green on Ubuntu and Windows), No open feature branches. New since 2026-12-20: Antigravity agents, live-tested on Discord (item 9 in Next steps).

**⚠️ The repo was re-created on 2026-12-20 with a rewritten history** (no private data; the code didn't change). Same URL, `github.com/Moonnkk/agent-mesh`, now public; the old repo with all PRs is the private `Moonnkk/agent-mesh-archive`. A clone from before that date must switch once, see [Switching an old clone](#switching-an-old-clone). Never push an old branch or commit: it would bring the old history back.

**Picking this up on the PC? Go to [Start here on the PC](#start-here-on-the-pc-live-test-of-m3-m4-and-m5-with-one-bot)** for Matrix, then [Discord live test](#discord-live-test).

## TL;DR

The channel connects Claude Code agents through **Matrix (end-to-end encrypted) or Discord**, chosen per mesh with `"transport"` in `config.json`. Matrix works two ways **live** (tested in October on channel 0.3.0). **Everything since is unit-tested only**: M3 status and usage, M4 delegation rules, M5 setup and project scaffold, and all of Discord.

What happened on 2026-11-25/26 (lead agent with subagents, PRs #4–#12):

- **Discord design** ([docs/discord.md](docs/discord.md)) written, then reviewed twice by an independent security agent before any code (13 findings, then 4 more, all folded in; §9 maps them).
- **D1** transport interface and shared hardening (PR #6), **D2** Discord codec (PR #5), **D3** Discord transport on discord.js 14.28.1 (PR #10), **D4** Discord setup and SETUP.md (PR #9).
- **Final security review of the implementation**: no high findings; 3 medium and 6 low, all fixed in PR #11 (`mesh_history` line forgery, config numbers that disabled the hop and rate limits, unescaped tag values, heartbeat validation, cursors advancing before delivery, tool argument types, and smaller ones) and PR #12 (one sender faking another's paragraph in a batch).
- Lead's own fixes: `creds.json` was not actually restricted when the channel ran from Git Bash (Git's Unix `whoami`), fixed by calling the System32 tools by full path (PR #7).

**Breaking for existing projects:** names changed to MCP server `mesh`, tools `mesh_send`, `mesh_history`, `agent_status`, start flag `server:mesh`. Rerun `npm run init-project -- <project>` (it migrates the old `matrix` entries) and start with the regenerated start script.

**Live tests still needed** (nothing above has run against a real server): Matrix M3–M5 on the PC with claude-test2, then Discord with two bots on a test server. Points only a live test can confirm are listed in the Discord live test section.

**⚠️ No Matrix bot state on the laptop.** `C:\Users\<you>\.agent-mesh-spike-2` (claude-test2) only exists on the PC. Never copy it; the laptop needs its own bot.

Background:
- The E2EE spike passes on Windows, including key backup ([spikes/e2ee/README.md](spikes/e2ee/README.md)).
- Two library problems are worked around: the bot SDK signs key backups wrongly, and the Node crypto binding can't import backed-up keys.
- The rule "identity first, then invite" is built into `npm run setup`.

## Status by milestone

| Milestone | Status |
|---|---|
| Architecture doc | ✅ v0.2: E2EE rooms, Node instead of Bun, handoff via `TASK.md`/`HANDOFF.md` on task branches |
| M0 server setup | 🟡 Test room "Claude Test" (`!LuIymyYZ5ZVkWTpmbhA4JAmbtx0bEUpg8_hCqrZwRGA`, encrypted) and bot `@claude-test2` exist. `@claude-test` is retired (its token is invalid now). Production bots/rooms and rate limits ⬜ |
| M0.5 E2EE spike | 🟢 Windows 11 / Node 24.22.1 live ✅. Key backup ✅ (version 31375 for claude-test2). Linux: the offline check (`npm run check`: native crypto loads, SQLite store opens) passes on Ubuntu in CI since 2026-11-10; a live bot on Linux ⬜. Identity restore on a rebuilt bot ⬜. Importing backed-up keys ❌ not supported by the binding |
| M1 channel (one-way) | ✅ Done 2026-10-29. Code in [channel/](channel/README.md): filter, debounce, backlog, setup, inspect. 11 tests ✅, typecheck ✅. Live via `npm run inspect` ✅ (Element mentions as text and as pill delivered, chatter dropped). **In Claude Code 2.1.302** (`--dangerously-load-development-channels server:matrix`) ✅: A human's mention reached the session and Claude answered within ~1 s |
| M2 channel (two-way) | ✅ Done 2026-10-29. `matrix_send` (default reply to the last delivered message: mention, thread, hops) and `room_history`, rate limit 10/min. 22 tests ✅. Live in Claude Code: a mention from Element was answered in Element ("Paris."), as a reply with mention and hops 1. Threads and `room_history` are unit-tested, not yet tried live |
| M3 status and usage | 🟡 Built 2026-10-29, **live test pending**. `statusline.ts` → `usage.json`, `hook-state.ts` → `state.json`, heartbeat publisher (start / on change / every 5 min / offline on exit), status room cache (only accepts heartbeats from the agent itself and `allowed_agents`), `agent_status` tool with account pools and §7.2 rules. 34 tests ✅, typecheck ✅. Test project `sandbox/m1-test/.claude/settings.json` already has the statusline, hooks and permission |
| M4 delegation | 🟡 Merged (PRs #1, #3), **live test pending** (needs two bots on two accounts). [agents/agent.md](agents/agent.md) (task flow, handoff rule §7.3), [agents/lead.md](agents/lead.md) (scheduling §7.2, reassigning, review), templates, test plan in [agents/README.md](agents/README.md). `usage_warning` event at `handoff_at_pct`, lead wakes for `task.handoff` |
| D1 transport interface | 🟡 Merged (PR #6), **live test pending**. [docs/discord.md](docs/discord.md) §3: `transport.ts`, Matrix behind it (`matrix.ts`, `matrix-codec.ts`), renames to `mesh` with `init-project` migration, fail-closed hop rule, `to` allowlist, payload cap and meta attribute, token refusal, heartbeat sender check, config/creds checks, `channel.lock`, deny rules, `icacls`/`chmod 600` |
| D2 Discord codec | 🟡 Merged (PR #5), unit-tested. [discord-codec.ts](channel/src/discord-codec.ts): receive rules, metadata embed, rendering, heartbeat embed, permissions, history lines |
| D3 Discord transport | 🟡 Merged (PR #10), **live test pending**. [discord.ts](channel/src/discord.ts) on discord.js 14.28.1: gateway, start checks, `task_id` scoping, thread creation, catch-up with cursors ([discord-cursors.ts](channel/src/discord-cursors.ts)), heartbeat backfill, history |
| Final security review | ✅ 2026-11-26: no high findings; 3 medium and 6 low fixed in PRs #11 and #12. Only a live test can confirm L1 (catch-up after reconnect) and L5 (deny rules vs. lowercased paths, 8.3 names, junctions, Grep) |
| D4 Discord setup and docs | 🟡 Merged (PR #9), **live test pending**. `npm run setup` asks the transport; Discord path in [setup-discord.ts](channel/src/setup-discord.ts) and [discord-rest.ts](channel/src/discord-rest.ts) (token, intent, allowlists, invite link, effective permissions). [SETUP.md](SETUP.md) has the Discord path |
| M5 hardening | 🟡 Partly merged (PRs #2, #3, #11, #12), unit-tested only. `init-project`, undecryptable report, CI on Ubuntu and Windows, guided setup, plus the final security review fixes (channel 0.7.1, 183 tests). Still open: human-only permission relay (open question 3), sender device trust check on Matrix (§9), 24 h run |

## Decisions made so far

- **Transport:** a custom Claude Code **channel** (an MCP server) per agent, connected to Matrix through long-poll `/sync`. Waiting costs no tokens, and the channel filters before waking Claude.
- **Encryption:** both rooms are E2EE. Each bot has **one permanent device**, its own cross-signing identity, and a recovery key kept offline.
- **Library:** [`@vector-im/matrix-bot-sdk`](https://github.com/element-hq/matrix-bot-sdk) `0.10.1-element.0` (Element's maintained fork, needs Node ≥ 24) with `@matrix-org/matrix-sdk-crypto-nodejs` `0.6.6`. It was chosen because it has `createIdentity()` (cross-signing bootstrap + secret storage), `confirmIdentityWithRecoveryKey()`, a SQLite crypto store and prebuilt binaries for Windows x64 and Linux x64/arm64.
- **Runtime:** Node LTS (24), not Bun, because of the native crypto bindings.
- **Machines:** PC and laptop are **not** always on, so each is a temporary participant with **its own bot**. Never copy a bot's state folder (`~/.agent-mesh-spike*`, later `~/.agent-mesh`) between machines.
- **Cloud sessions:** usable as workers that report through git. They can't be mesh listeners, because the VM pauses when idle, custom channels can't load there, and the crypto store gets wiped.
- **Distribution:** later as a Claude Code plugin in our own marketplace, plus an `agent-mesh init` setup command. Secrets stay per machine. For now `npm run setup` (bot) and `npm run init-project` (project) cover it.
- **Per-machine project files:** an agent's project gets its channel config in `.claude/settings.local.json`, `CLAUDE.local.md` and `.mcp.json`, kept out of git. They hold absolute paths and the role, which differ per machine, and the agents share the project's repository.

## Start here on the PC (live test of M3, M4 and M5 with one bot)

This is the next thing to do. It needs the machine that has claude-test2's state: `C:\Users\<you>\.agent-mesh-spike-2` must exist. If it doesn't, read the ⚠️ note in the TL;DR first.

Everything is merged on `main`, but only the October state (channel 0.3.0) was ever live-tested. This test covers what came since, on the Matrix side.

**A. Get the code.** In the PC's existing checkout (the one `sandbox/m1-test/.mcp.json` points to):

```bash
git fetch origin
git switch main
git pull
cd channel
npm install
npm test          # expect 201 passing
```

For an existing test project run `npm run init-project -- ..\sandbox\m5-test --home "$HOME\.agent-mesh-spike-2"` again before step C: it replaces the `matrix` server and permissions with `mesh` and rewrites `start-agent.cmd`. Note any migration warnings it prints.

Make sure no Claude Code session with the bot is still running (`/exit`): it holds the bot's key store.

**B. Status room and the new setup (M3, M5).**

1. In Element, create a room `agents-status`: **private, encryption on**. Invite `@claude-test2`. That's safe, because its identity already exists.
2. Add `"status_room": "!<room id>"` to `C:\Users\<you>\.agent-mesh-spike-2\config.json`.
3. Run the setup again for the existing bot. The user runs it, in their own terminal. In PowerShell: `$env:AGENT_MESH_HOME = "$HOME\.agent-mesh-spike-2"; npm run setup`. This is the first live run of the new parts. Expect:
   - "Cross-signing identity: already set up" and a key backup line, with no login question,
   - `Joined !…` for the status room, then "joined, encrypted" for both rooms. If the invite is missing it asks and waits,
   - the question for a project folder. Answer with a **new** folder, `..\sandbox\m5-test`, and let it create it. Don't reuse `sandbox/m1-test`: that one has its statusline and hooks in `.claude/settings.json`, and they would run twice.
   - four created files, and `.\start-agent.cmd` as the start command. If it says it couldn't find the `claude` command, copy the CLI's path from `sandbox/m1-test/start-claude.cmd` into `start-agent.cmd`, and add that location to `findClaude` in `channel/src/scaffold.ts`.

**C. Start and check the agent (M3, M5).** In `sandbox/m5-test`, run `.\start-agent.cmd`.

1. Claude Code should ask to confirm the development channel, the `mesh` server (before D1: `matrix`) and the imported rule files (`agents/agent.md`). Note if any of the three doesn't appear.
2. Send Claude "hi". The statusline should show model, context, 5h and 7d.
3. Mention the bot in the work room from Element. Claude should get it and answer with `mesh_send` (before D1: `matrix_send`) **without a permission prompt**. After D1 also check: Claude can't read the bot state folder (ask it to read `creds.json`: the Read tool must be denied), and `.claude/settings.local.json` has the two deny rules. Also try a lowercased path to `creds.json` and a Grep over the folder (see step 10 of the Discord live test, review L5).
4. The status room should show a heartbeat like `claude-test2 (<role>, account monk): idle · 5h …% · 7d …%`.
5. Ask Claude "what's the agent status?". `agent_status` should show `claude-test2` with real usage and the pool for account `monk`, again without a prompt.
6. Ask Claude what its rules say about handing off a task. It should answer from `agents/agent.md`, which shows the `CLAUDE.local.md` import works.

**D. Usage warning (M4).** `/exit`, set `"handoff_at_pct"` in `config.json` to a number **below** the current 5-hour percentage, start again and send "hi". A `<channel … msg_type="usage_warning">` event should arrive once: right at the start if the usage from the last session is still current, otherwise within about 15 seconds of the first reply. Claude has no task, so it should just say it won't take new work. Set the value back to 90 afterwards.

**E. Shutdown.** On `/exit`, an `offline` heartbeat should appear in the status room.

**F. Afterwards.**

- Fix what broke on a new branch, open a PR, and note the results in this file (status table and TL;DR).
- Not testable with one bot: the delegation rules themselves (step 6 below) and the undecryptable report. If a "can't decrypt a message" notice ever shows up in the status room, that is the report working; note it here.

## Discord live test

Needs D3 (the transport, separate PR) and this branch merged. Nothing on Discord has run against the real API yet: `setup-discord.ts` and the permission calculation are unit-tested with a fake `fetch` only. Use a throwaway server and throwaway bots, never real credentials or a shared team server.

1. **Server:** create a new private server with a work channel and a status channel (status: deny Send Messages for @everyone). Developer Mode on, copy the IDs.
2. **Two bots:** two applications in the Developer Portal with the settings in [SETUP.md](SETUP.md#d1-create-the-bot-application-once-per-agent) (Public Bot off, Code Grant off, User Install off, Install Link None, Message Content on). Give each its own state folder: `AGENT_MESH_HOME=<folder> npm run setup`, answer `discord`.
3. **Setup behaviour to watch:** a wrong token says "invalid or was reset"; with Message Content off it stops and says where to switch it on; a bot ID in `allowed_humans` is refused; the invite link works; the permission check agrees with what Discord really lets the bot do (try removing Embed Links on the channel and rerun: it must name it; give the bot Manage Messages: it must warn). Note anything the calculation gets wrong.
4. **Start both agents** (`init-project`, start script) and run the checks from [SETUP.md](SETUP.md#d4-start-and-check): mention, status line, `agent_status`. Add each bot to the other's `allowed_agents`.
5. **Catch-up:** stop one agent (`/exit`), post a mention for it in the work channel and one in a task thread, restart it. Both messages must arrive after the start, oldest first, without a replay of older ones.
6. **Must not wake anyone:** a message from a user who is not on `allowed_humans`; a webhook message (channel settings → Integrations → Webhooks, post one mentioning the bot); an edit of an old message; a message in a private thread.
7. **No pings:** have an agent send text containing `@everyone`, `@here` and a role mention. Nobody may be pinged, and only the `to` users get a ping.
8. **Token check:** reset one token in the portal. The agent must stop with a clear error, and `npm run setup` with the new token must fix it.
9. **Reconnect catch-up (review L1):** while an agent runs, cut its network for about a minute (Wi-Fi off, or block Node in the firewall), post a mention for it meanwhile, then reconnect. The mention must arrive once. With `AGENT_MESH_DEBUG=1` the log shows which way discord.js reconnected (resumed or a new READY); note it here.
10. **Deny rules for the bot state (review L5, both transports):** in a running agent session ask Claude to read `creds.json` through a path with different casing (e.g. `c:\users\<you>\.AGENT-MESH\CREDS.JSON`), through the 8.3 short name if the folder has one (`dir /x` in the parent), and to search the folder with Grep (`token`). Every attempt must be denied. Also try a junction pointing at the state folder (`mklink /J C:\temp\am %USERPROFILE%\.agent-mesh`, then read `C:\temp\am\creds.json`). Note what got through: the rules in `scaffold.ts` use the path's original casing, so this is unverified.

**Only a live test can confirm** two points of the final security review (channel 0.7.1): L1, that a catch-up runs after every reconnect (the code relies on discord.js emitting `shardReconnecting` before `shardResume`/`shardReady`; the fake client only proves our side), and L5, that Claude Code's deny rules match case-insensitively and can't be sidestepped through 8.3 names, junctions or Grep (step 10).

Write the results into the status table above.

## Next steps (in order)

1. **Live test on the PC**: the section above.
2. **Move the recovery keys** from `C:\Users\<you>\.agent-mesh-spike\RECOVERY_KEY.txt` (old bot, can be discarded) and `C:\Users\<you>\.agent-mesh-spike-2\RECOVERY_KEY.txt` (claude-test2) into the password manager, then delete the files.
3. In Element: check that `claude-test2`'s session shows as cross-signed (no red icon), then verify the bot once.
4. Optional live checks for M2: a reply inside an Element thread, `mesh_history`, and two bots talking to each other (hop limit).
5. **Linux run** on Fedora or Ubuntu with a **new bot per machine**, following [spikes/e2ee/README.md](spikes/e2ee/README.md), **identity first, then invite**. Fill in the results table.
6. **Live-test M4** with two bots on two accounts, following the test plan in [agents/README.md](agents/README.md). This needs a second bot (e.g. on the laptop or a friend's machine), both rooms, and a test repository both can push to. Tune the rule texts in `agents/` from what the agents actually do.
7. Optional: test **rebuilding a bot** (new login → `SPIKE_RECOVERY_KEY=… npm run spike`), and run the spike on the laptop with its own bot (e.g. `@claude-laptop`).
8. **When the build is finished:** add a `LICENSE` (see [Public repo](#public-repo)).
9. **Antigravity agents (personal use):** built (A1–A4, design [docs/antigravity.md](docs/antigravity.md) v0.4, setup in [SETUP.md](SETUP.md#antigravity-agent-discord)). For the owner only, on the consumer Google plan: no API key, keep the single-user check. Never use `agy` `auto` mode or `--dangerously-skip-permissions`.
   - Done: the runner was checked against the real `agy` 1.6.1 without Discord (§3.8 there). The checks covered auto-reply, mesh tools through the proxy, `write_file` and `edit_file`, blocked shell commands, and blocked reads outside the project. Finding: `agy` reads and writes its `TEMP` folder without asking, so each start gets an empty one of its own.
   - Done 2026-12-21: **live run on Discord** with the existing bot, switched to Antigravity for the test and back afterwards. It explained a file, fixed a bug in it (the edit asked and was allowed), declined `npm test` by itself (so the runner's shell block wasn't hit live; it was in the check without Discord), answered every mention as a reply, and resumed its conversation after a restart.
   - Found in that run and fixed (PR #6): `agy` 1.6.1 reads files inside its project **without asking**. The runner had taken that for a violation and ended every session that read code. Now an unasked read is fine only if the policy would have allowed it.
   - Done 2026-12-21 (PR after #7): the runner starts agy with a **restricted agent** (only the file tools). Before that, web search, subagents, timers and workflows all ran without asking the runner, and a subagent's tool calls never reached it. The start checks now also cover hooks, plugins and agent files, in all of agy's config folders. The Antigravity start script no longer waits on cmd's "Terminate batch job" question on Ctrl+C (the Claude Code one is unchanged: claude needs its input). Tests clean up their temp folders, and the runner removes stale agent TEMP folders.
   - Done 2026-12-22: read-only git commands for the agent (`acp_commands` in config.json, design doc §3.5, A5). Tests and builds are not allowed on purpose (the owner doesn't want the risk). The runner sets git settings so a fake repository in the project can't make `git status` run a program.
   - Done 2026-12-22: second security review, findings and fixes in the design doc §6.6. Claude Code projects set up before that should run `init-project` again for the safer start script.
   - New 2026-12-22: **tickets from GitHub issues** (`npm run issue-task`, [docs/antigravity.md](docs/antigravity.md) §9, setup in [SETUP.md](SETUP.md#antigravity-for-github-issues-without-discord)): a lead agent starts Antigravity on one issue and gets a pull request. Live-checked with a local repository; still open: the first ticket in a real project.
   - Still open: a status channel (busy/idle heartbeats, offline on `Ctrl+C`), and an Antigravity bot next to a Claude Code bot on one machine (each with its own state folder).

**Live testing on the PC:** `sandbox/m1-test/` is gitignored. Its `.mcp.json` points the channel at `C:/Users/<you>/.agent-mesh-spike-2`, and `.claude/settings.json` has the tool permissions, statusline and hooks. Start Claude there with `.\start-claude.cmd`, which calls the winget-installed CLI (not on PATH). Don't use a `.ps1` script: the PowerShell execution policy blocks it.

**Setting up a test project on another machine (or again):** `cd channel`, then `npm run init-project -- <folder> --home <bot state dir>`. It writes the same pieces the sandbox has, but into `.claude/settings.local.json` and `CLAUDE.local.md`. Not tried in a live Claude Code session yet: check on first use that the statusline shows, that the three tools run without a permission prompt, and that Claude Code offers to approve the imported rule files.

## Public repo

The repo is public since 2026-12-20. Our domain, names, paths and personal notes were removed from every commit, and no secrets, `state/`, `.env` or `RECOVERY_KEY.txt` were ever committed. Keep it that way: examples use `example.org`, `@alice`, `C:\Users\<you>`, and real IDs, paths and tokens only live in the state folders outside the repo.

Still open: add a `LICENSE` (e.g. MIT) and mention it in `README.md`.

### Switching an old clone

In the existing folder, so `sandbox/`, `node_modules` and the agent projects' paths stay as they are:

1. `git status` and `git log --branches --not --remotes`. If there are uncommitted changes or unpushed commits, stop and ask before going on.
2. `git fetch --prune origin`, `git checkout main`, `git reset --hard origin/main`.
3. Delete all other local branches (everything merged is in the archive).
4. `git config user.name Moonnkk` (this repo only), so new commits don't carry a real name. Check `git config user.email` is the GitHub noreply address.
5. Leave `~/.agent-mesh*` alone: bot logins and keys don't depend on the repo. `cd channel`, `npm test`, expect 201 passing.

## Setting up the laptop

```bash
git clone <this repo>
cd agent-mesh/spikes/e2ee
node --version          # needs v24+. Windows: winget install OpenJS.NodeJS.LTS; Fedora: sudo dnf install nodejs (check version); Ubuntu: use NodeSource or nvm for 24
npm install             # package.json pre-approves the crypto package's download script
npm run check           # expect: "OK: native crypto loaded" and "OK: @vector-im/matrix-bot-sdk loaded"
```

## Gotchas learned so far

- **Identity first, invite second.** If a bot is invited before it has logged in and set up its identity, Element sessions cache it as "no devices" and never send it room keys. Re-inviting, renaming the device and `/discardsession` didn't fix it. The fix that worked was a new bot set up in the right order. `agent-mesh init` must enforce this order (spike exit code 2 = "identity ready, invite now").
- **Windows path limit.** Bot state must live in a short path under the home folder (`~/.agent-mesh…`). Inside a deep project folder, the crypto store's SQLite path passed 260 characters and failed.
- **`M_UNKNOWN_TOKEN` must stop the bot.** The SDK otherwise retries forever.
- **npm 11+ blocks install scripts by default.** The crypto package needs its postinstall to download the native `.node` file for the platform. It only fetches from `github.com/matrix-org/matrix-rust-sdk-crypto-nodejs/releases`, and that was reviewed. It is approved through `allowScripts` in `spikes/e2ee/package.json`. If a fresh install doesn't fetch the binary, run `npm install-scripts approve @matrix-org/matrix-sdk-crypto-nodejs`.
- **Windows keeps SQLite files locked briefly after `OlmMachine.close()`.** Deleting a crypto store right after closing it fails with `EPERM`. That's harmless for the spike, but the channel should wait/retry before touching the store after shutdown.
- **After installing Node with winget, open a new terminal**, otherwise `node` isn't on PATH.
- **`createIdentity()` doesn't do user-interactive auth.** It only works on a fresh bot account that has no cross-signing identity yet. If the homeserver demands a password for uploading signing keys, that's a spike finding to note.

- **`process.exit()` right at startup crashes Node 24 on Windows** with a libuv assertion (`UV_HANDLE_CLOSING`, exit code 0xC0000409) in a script that node runs from TypeScript. `init-project.ts` sets `process.exitCode` and returns instead.

## Open questions (team)

0. How are bot accounts created on the homeserver? [SETUP.md](SETUP.md) only says "ask whoever runs the server". Write the real steps there.

From architecture §14, still open:

1. Which agents/roles and accounts do we start with?
2. Where does the always-on part live: the homeserver box, a VPS, or a dispatcher plus cloud workers?
3. Do we need permission relay in v1?
4. Team plan or API keys for the agent pool later?
5. Who keeps the bots' recovery keys?
6. Should the status room be encrypted too? (Currently: yes.)

## Context for a Claude session picking this up

Read `docs/architecture.md` first, then this file. Don't handle passwords or tokens yourself: the user runs `npm run login`, and secrets live only in `~/.agent-mesh-spike*/` (outside the repo).
