# Handoff: where we left off

Last updated: 2026-10-29 (PC).

## TL;DR

The architecture is written ([docs/architecture.md](docs/architecture.md), v0.2 with E2EE). The E2EE spike (milestone **M0.5**) **passes live on Windows** against matrix.goelden.dev with bot `@claude-test2:goelden.dev`:

- the bot sets up its identity, sends and decrypts encrypted messages,
- it survives a restart on one device,
- it decrypts Element messages and answers `!ping`, as long as it was invited **after** its identity existed.

Server-side **key backup** works too (`npm run backup`): all room keys are uploaded and decrypt with the recovery key alone. The Node crypto binding can't *import* backed-up keys into a device yet, so a rebuilt bot can't read its old messages. That's acceptable, because task context lives in git.

Details and findings are in [spikes/e2ee/README.md](spikes/e2ee/README.md). Still to do: Linux, identity restore on a rebuilt bot.

## Status by milestone

| Milestone | Status |
|---|---|
| Architecture doc | ✅ v0.2: E2EE rooms, Node instead of Bun, handoff via `TASK.md`/`HANDOFF.md` on task branches |
| M0 server setup | 🟡 Test room "Claude Test" (`!LuIymyYZ5ZVkWTpmbhA4JAmbtx0bEUpg8_hCqrZwRGA`, encrypted) and bot `@claude-test2` exist. `@claude-test` is retired (its token is invalid now). Production bots/rooms and rate limits ⬜ |
| M0.5 E2EE spike | 🟢 Windows 11 / Node 24.22.1 live ✅. Key backup ✅ (version 31375 for claude-test2). Linux ⬜. Identity restore on a rebuilt bot ⬜. Importing backed-up keys ❌ not supported by the binding |
| M1 channel (one-way) | ✅ Done 2026-10-29. Code in [channel/](channel/README.md): filter, debounce, backlog, setup, inspect. 11 tests ✅, typecheck ✅. Live via `npm run inspect` ✅ (Element mentions as text and as pill delivered, chatter dropped). **In Claude Code 2.1.302** (`--dangerously-load-development-channels server:matrix`) ✅: Jakob's mention reached the session and Claude answered within ~1 s |
| M2 channel (two-way) | ✅ Done 2026-10-29. `matrix_send` (default reply to the last delivered message: mention, thread, hops) and `room_history`, rate limit 10/min. 22 tests ✅. Live in Claude Code: a mention from Element was answered in Element ("Paris."), as a reply with mention and hops 1. Threads and `room_history` are unit-tested, not yet tried live |
| M3–M5 | ⬜ Not started |

## Decisions made so far

- **Transport:** a custom Claude Code **channel** (an MCP server) per agent, connected to Matrix through long-poll `/sync`. Waiting costs no tokens, and the channel filters before waking Claude.
- **Encryption:** both rooms are E2EE. Each bot has **one permanent device**, its own cross-signing identity, and a recovery key kept offline.
- **Library:** [`@vector-im/matrix-bot-sdk`](https://github.com/element-hq/matrix-bot-sdk) `0.10.1-element.0` (Element's maintained fork, needs Node ≥ 24) with `@matrix-org/matrix-sdk-crypto-nodejs` `0.6.6`. It was chosen because it has `createIdentity()` (cross-signing bootstrap + secret storage), `confirmIdentityWithRecoveryKey()`, a SQLite crypto store and prebuilt binaries for Windows x64 and Linux x64/arm64.
- **Runtime:** Node LTS (24), not Bun, because of the native crypto bindings.
- **Machines:** PC and laptop are **not** always on, so each is a temporary participant with **its own bot**. Never copy a bot's state folder (`~/.agent-mesh-spike*`, later `~/.agent-mesh`) between machines.
- **Cloud sessions:** usable as workers that report through git. They can't be mesh listeners, because the VM pauses when idle, custom channels can't load there, and the crypto store gets wiped.
- **Distribution:** later as a Claude Code plugin in our own marketplace, plus an `agent-mesh init` setup command. Secrets stay per machine.

## Next steps (in order)

1. **Move the recovery keys** from `C:\Users\brenn\.agent-mesh-spike\RECOVERY_KEY.txt` (old bot, can be discarded) and `C:\Users\brenn\.agent-mesh-spike-2\RECOVERY_KEY.txt` (claude-test2) into the password manager, then delete the files.
2. In Element: check that `claude-test2`'s session shows as cross-signed (no red icon), then verify the bot once.
3. **Linux run** on Fedora or Ubuntu with a **new bot per machine**, following [spikes/e2ee/README.md](spikes/e2ee/README.md), **identity first, then invite**. Fill in the results table.
4. Optional: test **rebuilding a bot**. Log the bot in again, which creates a new device and is the only case where that's wanted, then run `SPIKE_RECOVERY_KEY=… npm run spike` and check the identity is confirmed.
5. Optional: on the laptop, run the same spike with its own bot (e.g. `@claude-laptop`).
6. ~~M1~~ ✅ ~~M2~~ ✅. To repeat the live test on the PC: in `sandbox/m1-test/` (gitignored: `.mcp.json` points the channel at `C:/Users/brenn/.agent-mesh-spike-2`, and `.claude/settings.json` allows the tools), run `.\start-claude.cmd`. It calls the winget-installed CLI, which isn't on PATH. `.ps1` scripts are blocked by the PowerShell execution policy, so use the `.cmd`.
7. Optional live checks: a reply inside an Element thread, `room_history`, and two bots talking to each other (hop limit).
8. **M3:** status and usage. That means `statusline.ts` writing `usage.json`, the heartbeat publisher, the `#agents-status` cache and the `agent_status` tool (architecture §4.5, §5.2, §7).
9. **When the build is finished:** work through [Before making the repo public](#before-making-the-repo-public) below.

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

## Open questions (team)

From architecture §14, still open:

1. Which agents/roles and accounts do we start with?
2. Where does the always-on part live: the homeserver box, a VPS, or a dispatcher plus cloud workers?
3. Do we need permission relay in v1?
4. Team plan or API keys for the agent pool later?
5. Who keeps the bots' recovery keys?
6. Should the status room be encrypted too? (Currently: yes.)

## Context for a Claude session picking this up

Read `docs/architecture.md` first, then this file. The user prefers short, direct answers. Earlier discussion was in German, recent messages in English. Don't handle passwords or tokens yourself: the user runs `npm run login`, and secrets live only in `~/.agent-mesh-spike*/` (outside the repo).
