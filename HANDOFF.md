# Handoff: where we left off

Last updated: 2026-11-10 (fresh clone in `C:\Users\brenn\Documents\agent-mesh`, branches `m4-delegation` and, on top of it, `m5-hardening`).

**Picking this up on the PC? Go to [Start here on the PC](#start-here-on-the-pc-live-test-of-m3-m4-and-m5-with-one-bot).**

**D1 done (2026-11-25, branch `d1-transport-interface`, channel 0.6.0, unit-tested only).** The channel now talks to a transport interface ([channel/src/transport.ts](channel/src/transport.ts)); Matrix is the first implementation, Discord comes in D3 ([docs/discord.md](docs/discord.md)). Names changed: MCP server `mesh`, tools `mesh_send`, `mesh_history`, `agent_status`, start flag `server:mesh`, `<channel source="mesh">`. Stricter rules for Matrix too: agent messages without metadata don't wake anyone, `mesh_send` only addresses allowlisted users and refuses tokens and payloads over 1 000 characters, heartbeats are ordered by server time, malformed allowlist IDs are fatal, the lock is `channel.lock` (plus the old `crypto.lock` for one release), `init-project` adds deny rules for the bot state folder, `creds.json` is restricted to the current user. **For the live test below:** rerun `init-project` for the test project (it migrates the old `matrix` entries), then start with the regenerated start script; everything below uses the new names.

## TL;DR

The Matrix channel for Claude Code works **two ways, live** ([channel/](channel/README.md), v0.5.0 on `m5-hardening`; the live tests were on v0.3.0). A mention in the encrypted Element room wakes a Claude Code session, and Claude answers in the room with `matrix_send`.

**M3 (status and usage) is built and unit-tested, but not live-tested yet.** It covers heartbeats in a status room, the statusline and busy/idle hooks, and the `agent_status` tool. The live test needs a status room.

**M4 (delegation) is built on branch `m4-delegation`, also not live-tested.** The rules for the lead and the workers are in [agents/](agents/README.md), with `TASK.md`/`HANDOFF.md` templates and a test plan. The channel got two additions: a `usage_warning` event that starts the handoff, and the lead waking for `task.handoff`. 37 tests ✅, typecheck ✅. Pull request: [Moonnkk/agent-mesh#1](https://github.com/Moonnkk/agent-mesh/pull/1).

**First M5 parts are built on branch `m5-hardening`** (on top of `m4-delegation`), unit-tested only: `npm run init-project` prepares an agent's project, the channel reports messages it can't decrypt to the status room, and GitHub Actions runs the tests on Linux and Windows. 48 tests ✅, typecheck ✅. Pull request: [Moonnkk/agent-mesh#2](https://github.com/Moonnkk/agent-mesh/pull/2), CI green on both systems.

**Setup is now one guided run, documented in [SETUP.md](SETUP.md).** `npm run setup` waits for the invite, joins the rooms, checks encryption, and then prepares the agent's project, including a start script. These new parts of `setup.ts` talk to Matrix and are **untested** (no bot on that machine). The first real setup should watch parts 5 and 6 closely.

**⚠️ No bot state on the machine of the 2026-11-10 session.** `C:\Users\brenn\.agent-mesh-spike-2` (claude-test2) and `sandbox/m1-test/` were not there, so nothing could be live-tested. Either that was a different machine than the PC from October, or the state is gone. If it is gone, claude-test2 can't be recovered by copying: set up a new bot with `npm run setup` (identity first, then invite) and recreate the sandbox project (see "Live testing on the PC").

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
| M1 channel (one-way) | ✅ Done 2026-10-29. Code in [channel/](channel/README.md): filter, debounce, backlog, setup, inspect. 11 tests ✅, typecheck ✅. Live via `npm run inspect` ✅ (Element mentions as text and as pill delivered, chatter dropped). **In Claude Code 2.1.302** (`--dangerously-load-development-channels server:matrix`) ✅: Jakob's mention reached the session and Claude answered within ~1 s |
| M2 channel (two-way) | ✅ Done 2026-10-29. `matrix_send` (default reply to the last delivered message: mention, thread, hops) and `room_history`, rate limit 10/min. 22 tests ✅. Live in Claude Code: a mention from Element was answered in Element ("Paris."), as a reply with mention and hops 1. Threads and `room_history` are unit-tested, not yet tried live |
| M3 status and usage | 🟡 Built 2026-10-29, **live test pending**. `statusline.ts` → `usage.json`, `hook-state.ts` → `state.json`, heartbeat publisher (start / on change / every 5 min / offline on exit), status room cache (only accepts heartbeats from the agent itself and `allowed_agents`), `agent_status` tool with account pools and §7.2 rules. 34 tests ✅, typecheck ✅. Test project `sandbox/m1-test/.claude/settings.json` already has the statusline, hooks and permission |
| M4 delegation | 🟡 Built 2026-11-10 on branch `m4-delegation`, **live test pending** (needs two bots on two accounts). [agents/agent.md](agents/agent.md) (task flow, handoff rule §7.3), [agents/lead.md](agents/lead.md) (scheduling rule §7.2, reassigning, review), templates, test plan in [agents/README.md](agents/README.md). Channel v0.4.0: `usage_warning` event once per 5-hour window at `handoff_at_pct` (default 90), lead wakes for `task.handoff`. 37 tests ✅, typecheck ✅ |
| D1 transport interface | 🟡 Built 2026-11-25 on branch `d1-transport-interface`, unit-tested only, **live test pending** (with the M3–M5 test below). Channel v0.6.0: [docs/discord.md](docs/discord.md) §3 complete: `transport.ts`, Matrix behind the interface (`matrix.ts` + `matrix-codec.ts`), renames to `mesh` with `init-project` migration, fail-closed hop rule, `to` allowlist, payload cap and meta attribute, token refusal, heartbeat sender check and server-time ordering, config/creds transport checks, `channel.lock`, deny rules, `icacls`/`chmod 600`. 120 tests ✅ (with the D2 codec tests), typecheck ✅ |
| D2 Discord codec | ✅ Merged. Pure functions in [channel/src/discord-codec.ts](channel/src/discord-codec.ts) (receive rules, metadata embed, `renderDiscord`, heartbeat embed, permission and invite helpers), unit-tested |
| D3 Discord transport | 🟡 In a separate PR (`discord.ts`, `index.ts`, discord.js). Not part of this branch; **live test pending** |
| D4 Discord setup and docs | 🟡 Built 2026-11-25 on branch `d4-discord-setup`, unit-tested only, **live test pending**. `npm run setup` asks `matrix` or `discord` (or reads `config.json`); the Discord path ([setup-discord.ts](channel/src/setup-discord.ts), pure logic and REST client in [discord-rest.ts](channel/src/discord-rest.ts), no discord.js) checks the token, the Message Content intent and the allowlists (bot or human), prints the invite link, and computes the bot's effective permissions per channel. [SETUP.md](SETUP.md) has the Discord path. 136 tests ✅ (16 new), typecheck ✅ |
| M5 hardening | 🟡 Started 2026-11-10 on branch `m5-hardening`, unit-tested only. Channel v0.5.0: `npm run init-project -- <folder>` writes `.mcp.json`, `.claude/settings.local.json` and `CLAUDE.local.md` for an agent's project (merges, safe to rerun); undecryptable messages are reported once to the status room after a minute (§4.8); CI on Linux and Windows ([.github/workflows/ci.yml](.github/workflows/ci.yml)); `setup` waits for the invite and runs `init-project`, which also writes a start script; user guide in [SETUP.md](SETUP.md). 48 tests ✅. Already there from M1–M2: backlog summary, send rate limit. Still open: human-only permission relay (if we want it, open question 3), reconnect/backoff review, trust check for sender devices (§9, needs a live bot to see what the SDK reports), 24 h run |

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

This is the next thing to do. It needs the machine that has claude-test2's state: `C:\Users\brenn\.agent-mesh-spike-2` must exist. If it doesn't, read the ⚠️ note in the TL;DR first.

Nothing is merged yet. `main` is still the state that was live-tested in October (channel 0.3.0). Both pull requests wait for this test:

- [Moonnkk/agent-mesh#1](https://github.com/Moonnkk/agent-mesh/pull/1): `m4-delegation` → `main`
- [Moonnkk/agent-mesh#2](https://github.com/Moonnkk/agent-mesh/pull/2): `m5-hardening` → `m4-delegation`. CI passed on 2026-11-10, on Ubuntu and Windows.

**A. Get the code.** In the PC's existing checkout (the one `sandbox/m1-test/.mcp.json` points to):

```bash
git fetch origin
git switch m5-hardening
cd channel
npm install
npm test          # expect 48 passing (120 on main after D1)
```

After D1 (channel 0.6.0) is merged, use `main` instead, and for an existing test project run `npm run init-project -- ..\sandbox\m5-test --home "$HOME\.agent-mesh-spike-2"` again before step C: it replaces the `matrix` server and permissions with `mesh` and rewrites `start-agent.cmd`. Note any migration warnings it prints.

Make sure no Claude Code session with the bot is still running (`/exit`): it holds the bot's key store.

**B. Status room and the new setup (M3, M5).**

1. In Element, create a room `agents-status`: **private, encryption on**. Invite `@claude-test2`. That's safe, because its identity already exists.
2. Add `"status_room": "!<room id>"` to `C:\Users\brenn\.agent-mesh-spike-2\config.json`.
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

- Fix what broke on `m5-hardening`, push, and note the results in this file (status table and TL;DR).
- If it all works: merge pull request 1 into `main`, retarget pull request 2 to `main`, merge it.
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
2. **Move the recovery keys** from `C:\Users\brenn\.agent-mesh-spike\RECOVERY_KEY.txt` (old bot, can be discarded) and `C:\Users\brenn\.agent-mesh-spike-2\RECOVERY_KEY.txt` (claude-test2) into the password manager, then delete the files.
3. In Element: check that `claude-test2`'s session shows as cross-signed (no red icon), then verify the bot once.
4. Optional live checks for M2: a reply inside an Element thread, `mesh_history`, and two bots talking to each other (hop limit).
5. **Linux run** on Fedora or Ubuntu with a **new bot per machine**, following [spikes/e2ee/README.md](spikes/e2ee/README.md), **identity first, then invite**. Fill in the results table.
6. **Live-test M4** with two bots on two accounts, following the test plan in [agents/README.md](agents/README.md). This needs a second bot (e.g. on the laptop or a friend's machine), both rooms, and a test repository both can push to. Tune the rule texts in `agents/` from what the agents actually do.
7. Optional: test **rebuilding a bot** (new login → `SPIKE_RECOVERY_KEY=… npm run spike`), and run the spike on the laptop with its own bot (e.g. `@claude-laptop`).
8. **When the build is finished:** work through [Before making the repo public](#before-making-the-repo-public) below.

**Live testing on the PC:** `sandbox/m1-test/` is gitignored. Its `.mcp.json` points the channel at `C:/Users/brenn/.agent-mesh-spike-2`, and `.claude/settings.json` has the tool permissions, statusline and hooks. Start Claude there with `.\start-claude.cmd`, which calls the winget-installed CLI (not on PATH). Don't use a `.ps1` script: the PowerShell execution policy blocks it.

**Setting up a test project on another machine (or again):** `cd channel`, then `npm run init-project -- <folder> --home <bot state dir>`. It writes the same pieces the sandbox has, but into `.claude/settings.local.json` and `CLAUDE.local.md`. Not tried in a live Claude Code session yet: check on first use that the statusline shows, that the three tools run without a permission prompt, and that Claude Code offers to approve the imported rule files.

## Before making the repo public

The repo stays **private** until the build works. Friends get access as collaborators in the meantime. When we go public:

- [ ] Replace `goelden.dev` / `matrix.goelden.dev` / `chat.goelden.dev` with `example.org` everywhere (docs, config examples, spike defaults such as the homeserver prompt in `spikes/e2ee/src/login.cjs`)
- [ ] Remove personal names from examples (`@moritz:goelden.dev`, `"account": "moritz"`) and use neutral ones (`@alice:example.org`)
- [ ] Remove or neutralize the "Context for a Claude session" notes about personal preferences at the end of this file
- [ ] Add a `LICENSE` (e.g. MIT) and mention it in `README.md`
- [ ] Scan the full git history for secrets and personal data, not just the latest commit. If anything sensitive was ever committed, rewrite history or start a fresh public repo
- [ ] Double-check that `state/`, `.env` and `RECOVERY_KEY.txt` were never committed
- [ ] Consider turning off open registration on the homeserver, or putting it behind a token, before the repo points people at it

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

Read `docs/architecture.md` first, then this file. The user prefers short, direct answers. Earlier discussion was in German, recent messages in English. Don't handle passwords or tokens yourself: the user runs `npm run login`, and secrets live only in `~/.agent-mesh-spike*/` (outside the repo).
