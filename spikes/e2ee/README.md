# agent-mesh E2EE spike (M0.5)

Throwaway test for architecture §4.8. It answers one question before we build the channel:
**can a Node bot do Matrix E2EE reliably on Windows, Fedora and Ubuntu, with a persistent device and its own cross-signing identity?**

Library under test: [`@vector-im/matrix-bot-sdk`](https://github.com/element-hq/matrix-bot-sdk) (Element's maintained fork) with [`@matrix-org/matrix-sdk-crypto-nodejs`](https://github.com/matrix-org/matrix-rust-sdk-crypto-nodejs) (Rust crypto, SQLite store, prebuilt binaries for Windows x64 and Linux x64/arm64). Requires **Node 24+**.

## Before you start (server side, once)

1. Create a bot account, e.g. `@claude-spike:example.org`. Use one bot per machine you test on.
2. Create a room with **encryption on**, e.g. `#agents-test:example.org`. **Do not invite the bot yet.** See "Order matters" below.

## Run it (per machine)

```bash
npm install          # downloads the prebuilt crypto library for this OS
npm run check        # offline: does native crypto load here?
npm run login        # YOU run this: asks for the bot password, creates the one device
npm run spike        # creates the identity, then stops: "invite the bot now" (exit 2)
#   → now invite the bot to the room in Element
npm run spike        # joins, sends + decrypts an encrypted message
npm run spike        # restart test: identity "existing", still decrypts, still one device
npm run listen       # send "!ping" from Element, expect "pong … decrypted ok"
npm run backup       # server-side key backup + restore check (needs the recovery key, see below)
```

`npm run backup` reads the recovery key from `SPIKE_RECOVERY_KEY`, or from `RECOVERY_KEY.txt` in the state folder if it's still there. It never prints the key. It:

1. opens secret storage with the recovery key,
2. reuses the backup whose key is in secret storage, or creates a new backup version and stores its private key there (`m.megolm_backup.v1`),
3. uploads every room key from the local crypto store,
4. **restore check:** derives the backup key again from the recovery key alone, downloads the backup and decrypts every session.

On Windows PowerShell, use `npm.cmd` if `npm` is blocked by the script execution policy.

## Where the secrets live

Outside the repo, in `~/.agent-mesh-spike/` (`C:\Users\<you>\.agent-mesh-spike` on Windows). Set `AGENT_MESH_SPIKE_STATE` to use another folder, e.g. for a second bot on the same machine. Keep the path short (see Findings).

| File | What it is |
|---|---|
| `creds.json` | access token and device ID. Keep private, never commit |
| `crypto/` | the E2EE crypto store. Deleting it means losing keys |
| `RECOVERY_KEY.txt` | written once when the identity is created. **Move it to your password manager and delete the file** |

## Order matters: identity first, then invite

If a bot is invited **before** it has logged in, Element starts tracking it as "no devices". When the bot later logs in, its device changes don't reach that Element session. Even a new device name, a kick plus re-invite, or `/discardsession` didn't fix it. The symptoms:

- the bot's messages show in Element with a **red warning icon** (unknown device),
- the bot's session list in Element keeps loading,
- the bot gets **no room keys** from that Element session (no `m.room_key`, not even a withheld notice), so it can't read anything, and `!ping` gets no answer.

Fix: always run `login` and the first `spike` (identity creation) **before** inviting the bot. A bot that is already "burned" in someone's Element session is easiest to replace with a fresh bot account.

## Results

| Check | Windows 11 (2026-10-29) | Fedora | Ubuntu |
|---|---|---|---|
| `npm install` OK (prebuilt crypto downloaded) | ✅ needs `allowScripts` approval (npm 11+) | | |
| `npm run check` OK | ✅ | | |
| `login` creates one device | ✅ | | |
| Identity created without password re-prompt (no UIA) | ✅ | | |
| Bot sends encrypted + decrypts its own message | ✅ | | |
| Restart: identity existing, same single device, decrypts | ✅ | | |
| Element decrypts bot messages | ✅ | | |
| Bot decrypts Element messages (`listen` + `!ping`) | ✅ with identity-before-invite order | | |
| Bot shows as cross-signed in Element | ⬜ to check (bot 2) | | |
| Messages from before the bot joined | ❌ not decryptable, as expected (§4.8 history limit) | | |
| Backup created, key stored in secret storage | ✅ version 31375 | | |
| All local room keys uploaded | ✅ 3/3 | | |
| Backup decrypts with the recovery key alone | ✅ 3/3 sessions | | |
| Second run reuses the backup | ✅ | | |

## Findings

1. **Windows path limit.** The crypto store adds a 64-character hash folder. Inside a deep project folder the SQLite path reached 272 characters and failed with "unable to open database file". Keep state under the home folder (`~/.agent-mesh…`).
2. **Invite order** (see above).
3. **npm 11+ blocks install scripts.** The crypto package's postinstall, which downloads the native library from matrix-org's GitHub releases, is approved via `allowScripts` in `package.json`.
4. **SQLite files stay locked on Windows** briefly after `OlmMachine.close()` (EPERM when deleting right away).
5. **Failed decryptions are retried** when a room key arrives later (`to_device.decrypted`). The channel needs the same logic.
6. **A revoked token makes the SDK retry forever.** When the first bot's token became invalid, the sync loop logged `M_UNKNOWN_TOKEN` every ~10 s instead of stopping. The channel must treat `M_UNKNOWN_TOKEN` as fatal: stop, report, and don't hammer the server.

7. **Backup is only active while a process has enabled it.** The SDK keeps "backup enabled" in memory, and `listen`/`spike` don't turn it on, so keys received there are only uploaded on the next `npm run backup`. The channel must enable the backup on every start, so that new keys get backed up as they arrive.
8. **The Node crypto binding (0.6.6) can't import room keys.** We can create, fill and decrypt a backup, but there's no API to load backed-up keys into a device's crypto store. A rebuilt bot can't use its backup to read old messages yet. That's fine for our design, because task context lives in git (§7.3, §8), but it's worth rechecking with newer binding versions.

## Not covered yet

- **Rebuilding a bot from its recovery key** on a fresh store: new login (new device), then `SPIKE_RECOVERY_KEY=… npm run spike` to confirm the identity. Importing old room keys is blocked by finding 8.
- **Linux** (Fedora, Ubuntu).
