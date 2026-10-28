# Handoff: where we left off

Last updated: 2026-10-28 (end of day, PC). Next session: laptop.

## TL;DR

The architecture is written ([docs/architecture.md](docs/architecture.md), v0.2 with E2EE). The E2EE spike (milestone **M0.5**) is coded and passes its **offline** check on Windows. The **live test against matrix.goelden.dev has not run yet**. It is blocked on server setup (bot account + encrypted test room) and on the one-time bot login, which a human has to run.

## Status by milestone

| Milestone | Status |
|---|---|
| Architecture doc | ✅ v0.2: E2EE rooms, Node instead of Bun, handoff via `TASK.md`/`HANDOFF.md` on task branches |
| M0 server setup | ⬜ Not started: bot accounts, encrypted rooms, rate-limit exemptions |
| M0.5 E2EE spike | 🟡 Code done. Offline check ✅ on Windows 11 (Node 24.22.1). Live test ⬜. Linux ⬜ |
| M1–M5 channel | ⬜ Not started |

## Decisions made so far

- **Transport:** a custom Claude Code **channel** (an MCP server) per agent, connected to Matrix through long-poll `/sync`. Waiting costs no tokens, and the channel filters before waking Claude.
- **Encryption:** both rooms are E2EE. Each bot has **one permanent device**, its own cross-signing identity, and a recovery key kept offline.
- **Library:** [`@vector-im/matrix-bot-sdk`](https://github.com/element-hq/matrix-bot-sdk) `0.10.1-element.0` (Element's maintained fork, needs Node ≥ 24) with `@matrix-org/matrix-sdk-crypto-nodejs` `0.6.6`. It was chosen because it has `createIdentity()` (cross-signing bootstrap + secret storage), `confirmIdentityWithRecoveryKey()`, a SQLite crypto store and prebuilt binaries for Windows x64 and Linux x64/arm64.
- **Runtime:** Node LTS (24), not Bun, because of the native crypto bindings.
- **Machines:** PC and laptop are **not** always on, so each is a temporary participant with **its own bot**. Never copy `state/` between machines.
- **Cloud sessions:** usable as workers that report through git. They can't be mesh listeners, because the VM pauses when idle, custom channels can't load there, and the crypto store gets wiped.
- **Distribution:** later as a Claude Code plugin in our own marketplace, plus an `agent-mesh init` setup command. Secrets stay per machine.

## Next steps (in order)

1. **Server prep** (homeserver admin):
   - create a bot account for the machine you test on, e.g. `@claude-laptop:goelden.dev` (one bot per machine),
   - create room `#agents-test:goelden.dev` with **encryption on**, and invite the bot.
2. **Set up the laptop** (see below), then in `spikes/e2ee`:
   ```bash
   npm install
   npm run check
   npm run login      # run this yourself: it asks for the bot password
   npm run spike      # 1st run: creates identity, writes state/RECOVERY_KEY.txt
   npm run spike      # 2nd run: must report identity "existing" and still decrypt
   npm run listen     # send "!ping" from Element, expect "pong … decrypted ok"
   ```
   Move `state/RECOVERY_KEY.txt` into a password manager, then delete the file.
3. In Element: check that the bot's messages decrypt and the bot's session shows as cross-signed. Then verify the bot once.
4. Fill in the results table in [spikes/e2ee/README.md](spikes/e2ee/README.md). Repeat on the PC (with its own bot) and on one Linux box (Fedora or Ubuntu).
5. If the basics pass, extend the spike with **server-side room key backup**: create a backup, store its private key in secret storage, and restore a rebuilt bot from the recovery key.
6. Then **M1**: build `matrix-channel` (sync loop + decryption → filter → `notifications/claude/channel`), following §4.4 and §12 of the architecture.
7. **When the build is finished:** work through [Before making the repo public](#before-making-the-repo-public) below.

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

## Gotchas learned today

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

Read `docs/architecture.md` first, then this file. The user prefers short, direct answers. Earlier discussion was in German, recent messages in English. Don't handle passwords or tokens yourself: the user runs `npm run login`, and secrets live only in `spikes/e2ee/state/` (gitignored).
