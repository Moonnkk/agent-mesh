# agent-mesh E2EE spike (M0.5)

Throwaway test for architecture §4.8. It answers one question before we build the channel:
**can a Node bot do Matrix E2EE reliably on Windows, Fedora and Ubuntu, with a persistent device and its own cross-signing identity?**

Library under test: [`@vector-im/matrix-bot-sdk`](https://github.com/element-hq/matrix-bot-sdk) (Element's maintained fork) with [`@matrix-org/matrix-sdk-crypto-nodejs`](https://github.com/matrix-org/matrix-rust-sdk-crypto-nodejs) (Rust crypto, SQLite store, prebuilt binaries for Windows x64 and Linux x64/arm64). Requires **Node 24+**.

## Before you start (server side, once)

1. Create a bot account, e.g. `@claude-spike:example.org`. Use one bot per machine you test on.
2. Create a room `#agents-test:example.org` with **encryption on**, and invite the bot.

## Run it (per machine)

```bash
npm install          # downloads the prebuilt crypto library for this OS
npm run check        # offline: does native crypto load here?
npm run login        # YOU run this: asks for the bot password, creates the one device
npm run spike        # 1st run: creates identity + sends/decrypts an encrypted message
npm run spike        # 2nd run: must say identity "existing" and still decrypt (restart test)
npm run listen       # send "!ping" from Element, expect "pong … decrypted ok"
```

Everything secret ends up in `state/` (gitignored):

| File | What it is |
|---|---|
| `state/creds.json` | access token and device ID. Keep private, never commit |
| `state/crypto/` | the E2EE crypto store. Deleting it means losing keys |
| `state/RECOVERY_KEY.txt` | written once on the first run. **Move it to your password manager and delete the file** |

## What to check in Element

- The spike messages show as normal text, not "Unable to decrypt".
- The bot's session shows as verified by its owner (cross-signed). Then verify the bot yourself once, and its shield should turn green.

## Results

| Check | Windows 11 | Fedora | Ubuntu |
|---|---|---|---|
| `npm install` OK (prebuilt crypto downloaded) | | | |
| `npm run check` OK | | | |
| `login` creates one device | | | |
| 1st `spike`: identity created, own message decrypted | | | |
| 2nd `spike`: identity existing, no new device, decrypts | | | |
| Element decrypts bot messages | | | |
| Bot decrypts Element messages (`listen` + `!ping`) | | | |
| Bot shows as cross-signed in Element | | | |

## Not covered yet

- **Server-side room key backup.** The SDK can create and enable a backup, but storing the backup key in secret storage, so that it's recoverable with the recovery key, needs extra code. That's the next spike step if the basics pass.
- **Rebuilding a bot from its recovery key** on a fresh store. That needs a new login (new device), then `SPIKE_RECOVERY_KEY=… npm run spike`.
