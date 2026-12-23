# Handoff: where we left off

Last updated: 2026-12-23. Everything is on `main`; there are no open feature branches. This file holds what the other docs don't: the state, what is still untested, and what we learned the hard way. Older versions, with the full test logs, are in the git history.

## State

| Part | Built | Tried live |
|---|---|---|
| Matrix: wake an agent, answer, encrypted rooms | yes | yes, in October (channel 0.3.0); not since |
| Discord: the same, plus status channel | yes | yes, with **one** agent |
| Setup and project files (`setup`, `init-project`) | yes | on Discord |
| Two agents talking, delegation, handoff at a usage limit ([agents/](agents/README.md)) | yes | **no** |
| Antigravity woken from Discord ([docs/antigravity.md](docs/antigravity.md)) | yes | yes, on 2026-12-21, one bot |
| Antigravity works on GitHub issues (`npm run issue-task`, §9 there) | yes | yes, three real tickets, all merged |

Three security reviews are done, and their findings are fixed: [docs/discord.md](docs/discord.md) §9, [docs/antigravity.md](docs/antigravity.md) §6.5, §6.6 and the end of §9.

## Next

1. **Two agents on Discord.** Add each bot to the other's `allowed_agents`, then follow the test plan in [agents/README.md](agents/README.md). Adjust the rule texts to what the agents really do.
2. **Checks only a live run can settle:**
   - A mention posted while an agent is offline, or while its network is cut for a minute, arrives once after it is back.
   - Claude can't read `creds.json` through different casing, an 8.3 short name, a junction or Grep.
   - These wake nobody: people who aren't allowlisted, webhooks, edits, private threads. `@everyone` in an agent's text pings nobody.
   - After a token reset the agent stops with a clear error, and `npm run setup` fixes it.
3. **Matrix again**, if someone wants it: everything since channel 0.3.0 is only unit-tested there. Run the setup for the existing bot, then check status room, `agent_status` and the usage warning. A bot on Linux, and rebuilding a bot from its recovery key, were never tried.
4. **An own bot for Antigravity**, next to a Claude Code bot on the same machine. It needs its own state folder ([SETUP.md](SETUP.md#antigravity-agent-discord)).
5. Claude Code projects set up before 2026-12-22 should run `init-project` again for the safer start script.
6. Matrix recovery keys belong in a password manager, not on the disk (`RECOVERY_KEY.txt` in the state folder).

## Rules that stay

- **The repo is public.** No real names, domains, paths, IDs or tokens in commits; use `example.org`, `@alice`, `C:\Users\<you>`. Secrets live only in the state folders (`~/.agent-mesh*`).
- **The history was rewritten on 2026-12-20.** Never push a branch or commit from a clone older than that. In such a clone: check for unpushed work, then `git fetch --prune origin`, `git checkout main`, `git reset --hard origin/main`, and delete the other local branches.
- **One bot per agent and machine.** Never copy a state folder to another machine.
- **Tokens and passwords are the user's.** They type them into the setup themselves, never into a chat with an agent.
- **Antigravity is for one person's own use**, on their own Google account. No `auto` mode, no `--dangerously-skip-permissions`, no tests or builds for it. If Google refuses access, stop.
- Cloud sessions can work on tasks through git, but can't be woken: their machine pauses, and custom channels don't load there.

## Gotchas

- **Matrix: identity first, invite second.** A bot invited before its identity exists is cached by Element as "no devices" and never gets the room keys. Only a new bot fixes that. The setup enforces the order.
- **Matrix library:** the bot SDK signs key backups wrongly (worked around), and the Node crypto binding can't import backed-up keys. `createIdentity()` only works on an account without a cross-signing identity.
- **Windows paths:** keep state folders short. SQLite fails above 260 characters.
- **Windows locks:** SQLite files stay locked for a moment after closing, and a program's working folder stays locked until it exits.
- **Windows short names:** a temp folder can appear as `RUNNER~1`. Resolve paths before comparing them.
- **npm 11+ blocks install scripts.** The Matrix crypto package needs its own; it is approved in `package.json`. If the binary is missing: `npm install-scripts approve @matrix-org/matrix-sdk-crypto-nodejs`.
- **`process.exit()` right at startup crashes Node 24 on Windows.** Set `process.exitCode` and return.
- **PowerShell blocks `.ps1` scripts by default**, so start scripts are `.cmd`, and `npm` may need to be `npm.cmd`.

## Open questions

1. How do people get bot accounts on a Matrix homeserver? SETUP.md only says to ask whoever runs it.
2. Does anything need to run all the time (a server, or a dispatcher with cloud workers)?
3. Should a human be able to approve an agent's action from the chat (permission relay)?
4. Can agents of several people include Antigravity? That probably needs an API key instead of a personal plan.
