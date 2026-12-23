# Antigravity agents on the mesh (design v0.4)

Status: **A1–A4 built**; live-tested on Discord on 2026-12-21 (one bot, no status channel). The spike ([spikes/acp](../spikes/acp/README.md), results there) informed v0.2; the security review's findings are in v0.3 (list in §6.5); v0.4 adds what the A3 live check found (§3.8: `agy`'s unasked `TEMP` folder, `edit_file`); v0.5 what the first Discord run found (`agy` reads its project without asking); v0.6 the runner's restricted agent (§3.5: `agy`'s other tools ran without asking); v0.7 read-only git commands (`acp_commands`, §3.5, A5); v0.8 the findings of a second security review (§6.6); v0.9 tickets from GitHub issues, without Discord (§9).

## 1. Goals and non-goals

Goals:

- An Antigravity agent (Antigravity CLI, `agy`) can be woken from Discord exactly like a Claude Code agent: an allowlisted human @mentions its bot, the agent works in its project, and the answer lands in the same thread.
- The same wake rules as today, unchanged: allowlist by user ID, addressing, hop limit, token refusal, rate limit, payload cap (discord.md §3, §6).
- **Personal use only:** one owner wakes one agent with their own Google account (consumer plan). See §6.1.

Non-goals (v1):

- Matrix for Antigravity agents. The runner is transport-neutral, so it can come later, but v1 is tested on Discord only.
- Agent-to-agent traffic with Antigravity agents (needs the multi-user question in §6.1 settled first).
- Approving the agent's actions from Discord (permission relay, open question 3 in HANDOFF).
- The Gemini API's hosted "Antigravity agent": it runs in a Google sandbox without the local project.

## 2. Why Claude Code's way doesn't carry over

Claude Code is woken by the channel itself: it starts the mesh MCP server and accepts `notifications/claude/channel` pushes into the running session. Antigravity loads MCP servers too (`mcp_config.json`), but nothing an MCP server sends reaches the model unasked. The documented way for another program to drive an Antigravity agent is **`agy acp`**: the agent runs as a subprocess speaking the Agent Client Protocol (JSON-RPC over stdio), and the client sends prompts into a session.

So for Antigravity the roles turn around: **our process starts the agent**, not the other way round.

## 3. Architecture: the ACP runner

```
Discord ──gateway──▶ ACP runner (node src/acp-runner.ts, one per bot)
                     │  transport + filter + pipeline   (shared with the MCP channel)
                     │  turn queue, auto-reply, heartbeats
                     │
                     ├─stdio JSON-RPC (ACP)──▶ agy acp  (cwd = the agent's project)
                     │                           └─ uses the mesh tools via MCP (§3.4)
                     └─ state folder ~/.agent-mesh… (creds, config, cursors, acp-session.json)
```

### 3.1 What is shared, what is new

- **Shared, unchanged:** `transport.ts`, `discord*.ts`, `filter.ts`, `pipeline.ts`, `format.ts`, `outgoing.ts` (Conversation, RateLimiter, recipient checks), `secrets.ts`, `status.ts`, `state.ts` (lock, config, creds).
- **Refactor (A1):** `index.ts` mixes "connect the transport and pipeline" with "deliver through an MCP notification". Split out a `startMesh({ deliver })` core that both entry points use: the MCP channel passes `notify`, the runner passes `deliverToAgent`.
- **New:** `acp-client.ts` (protocol), `acp-runner.ts` (entry point), tool bridge (§3.4), Antigravity scaffolding in `init-project`.

### 3.2 Delivering a batch

The pipeline hands the runner the same `ChannelPayload` Claude gets. The runner renders it as the prompt text, in the same shape Claude sees:

```
<channel source="mesh" sender="433…" event_id="1311…" msg_type="chat" hops="0" count="1">
@agent can you check the failing test?
</channel>
```

Meta values are already attribute-safe (review M3), and line breaks inside messages are already indented continuations (review M1). Unlike Claude Code, which wraps channel content itself, the runner writes the `<channel>` wrapper, so it also escapes `<`, `>` and `&` in the content: a message (or forwarded text) containing `</channel><channel sender=…>` can't fake a second block (AG-L1; unit test).

ACP runs one prompt at a time per session. **Turn queue:** while a turn runs, newly delivered batches wait. When the turn ends, everything waiting goes in as **one** prompt (oldest first, each block kept separate). The queue holds at most `max_backlog` blocks; beyond that the oldest are folded into one backlog summary, as on startup. `handle()` resolves only once the agent has received the prompt (review L3 semantics), so cursors advance only for delivered messages.

The rules Claude gets as MCP server instructions (channel INSTRUCTIONS) don't reach an Antigravity agent that way: the spike showed MCP `instructions` are not shown to the model (T9). They go into the project's `AGENTS.md` instead, which `init-project` writes or appends to between markers (T9: `AGENTS.md` and `GEMINI.md` are read, `.agents/rules/` was not). `agy` also offers `_meta.antigravity.systemPrompt.append`; if its format turns out simple, the runner uses that instead and `AGENTS.md` stays untouched (A2).

### 3.3 Answers: auto-reply

When a turn ends with `stopReason: end_turn`:

- If the agent called `mesh_send` during the turn, the runner posts nothing more.
- Otherwise the agent's final message (the `agent_message_chunk` text of that turn, collected only while one of the runner's own `session/prompt` calls is pending for its own session) is posted as `mesh_send` would post it by default: a reply to the last delivered message, mentioning its sender, in its thread. Same token refusal, rate limit and length cap. Empty text: nothing is posted. Thoughts (`agent_thought_chunk`) and tool output (`rawOutput`) are never posted.
- Any other stop reason (`refusal`, `max_tokens`, `cancelled`, error) posts one short status line from fixed text ("couldn't finish: stopped by the agent" / "…: error, see the runner log"), never `agy`'s error strings, which contain local paths.

Auto-reply means the agent works even if the MCP tools don't reach it; `mesh_send` stays for replying to a specific message, mentioning someone else or posting mid-turn.

### 3.4 Mesh tools for the agent

The runner owns the Discord connection (one gateway session per bot, one `channel.lock`), so the agent's tool calls have to reach the runner. The runner passes a small **stdio proxy** MCP server in `session/new` (proven to work in spike T3). The proxy offers `mesh_send`, `mesh_history`, `agent_status` and forwards each call to the runner over a named pipe (Windows) or Unix socket. The handlers are today's `tools.ts`, unchanged.

- **Absolute paths only (AG-H2):** `command` is `process.execPath` (the node running the runner), `args` the proxy's absolute path in the agent-mesh install folder. Nothing is resolved relative to the project, which is the agent's cwd and which it can write to.
- **Random server name per run (AG-M1):** `mesh-<16 hex>`, so no MCP config entry can shadow it by name.
- **Pipe:** random name, created with owner-only access; the runner fails if it already exists (no squatting). The proxy gets the pipe name and a per-run key in its env. The key only grants the three mesh tools, which the agent has anyway; A2 checks that `agy` doesn't store it under `~/.gemini` (AG-L2).
- Not HTTP, although `agy` supports it: `agy` keeps per-server files under `~/.gemini/antigravity-cli/mcp/<server>/` (T3), and a URL with a secret path might end up there.

If the proxy fails, the agent still answers through auto-reply (§3.3).

### 3.5 Permissions

**The runner's own agent (v0.6).** Besides the file tools, `agy`'s normal agent has web search, subagents, timers (`schedule`), Python workflows (`run_workflow`), swarms, questions and checklists. A check on 2026-12-21 found that **all of them run without asking the client**: the after-the-fact watch caught each one and ended the session, but a web search's query has left by then, and a subagent's own tool calls never reach the runner (they run in a session of their own; the runner only saw `invoke_subagent` when it had launched it). So the runner starts `agy acp --agent agent-mesh`, with an agent file that lists only `read_file`, `edit_file` and `write_file` ([acp-profile.ts](../channel/src/acp-profile.ts)). `agy` then offers only those, its MCP tools (the mesh tools through `call_mcp_tool`, `list_resources`, `read_resource`) and `manage_task`: no web search, subagents, timers, workflows, and no shell at all.

- The file is `.agents/agents/agent-mesh.md` in the project: workspace files take precedence over `~/.gemini/config`, `.agents` is protected (the agent can't change it), and nothing changes in the owner's global Antigravity config. The runner writes it again at every start; `init-project` writes it too and adds it to `.git/info/exclude`.
- An unknown agent name falls back to the normal agent **without an error**. The runner therefore checks the slash commands `agy` announces after the start (`available_commands_update`): the restricted agent offers `/plan`, `/learn`, `/usage`; the normal one also `/schedule`, `/browser`, `/goal`, `/compact`. If one of those appears, or no list comes within 15 s, the start fails and the runner stops with a message instead of restarting. A later list with them is a violation. `agy` sends the list after `session/load` too, so resuming works.
- The watch below stays as a second line.


The spike showed that in `default` mode `agy` asks the client before **every** file read or write, shell command, web access (it went through the shell) and MCP tool call, inside the project and outside it (T3–T6, T10–T16). Three exceptions: the agent reads its own MCP schema cache under `~/.gemini/antigravity-cli/mcp/` without asking (T3), it reads and writes **its `TEMP` folder** without asking (A3 live check, §3.8), and `agy` 1.6.1 **reads files inside the project** without asking (first Discord run, §3.8; edits there still ask). The runner therefore starts `agy` with a fresh, empty `TEMP`/`TMP` of its own, so the user's Temp folder (other programs' files) asks like any other folder outside the project. So **the runner is the gatekeeper**, and it decides in code, never from Discord content.

**Mode:** `default`, set again after every `session/new` and `session/load`. Not `accept-edits`: there, `agy`'s own reviewer approves edits inside the project without asking the client (`autoReview.decision: "approved"`), so the runner couldn't stop the agent from writing files that run code later, such as `.git/config` (`core.fsmonitor`, hooks), `.vscode/tasks.json` or `package.json` scripts (AG-H1). Never `auto` and never `--dangerously-skip-permissions`: in `auto` the agent read the stand-in token with both its file tool and the shell, without asking (T5, T6).

**Policy** for each `session/request_permission` (`toolCall.name` and `toolCall.args`, as seen in the spike):

| Request | Decision |
|---|---|
| `call_mcp_tool`, `ServerName` = this run's proxy name in both `args` and `rawInput`, `ToolName` one of the three mesh tools, own `sessionId` (AG-M1) | allow |
| `read_file`, `Path` inside the project (below) and not a secrets file (`.env*`, `*.pem`, `*.key`, `id_*`, `.npmrc`, `.git-credentials`; AG-M2) | allow |
| `write_file` and `edit_file` (`Target` → `Replacement`), `Path` inside the project and not protected (below) | allow |
| `run_command`, anything outside the project, other MCP servers, unknown tool names or request shapes | reject |

- **Inside the project:** the realpath of the target (or of its nearest existing parent, for new files) is inside the realpath of the project, and no path component is a symlink, junction or other reparse point.
- **Protected, never written:** `.git/**`, `.gemini/**`, `.agents/**`, `.claude/**`, `.vscode/**`, `.idea/**`, `.mcp.json`, `AGENTS.md`, `GEMINI.md`, `CLAUDE.md`, `package.json` (scripts run code), files that Windows runs by themselves (`*.cmd`, `*.ps1`, `*.vbs`, `*.exe`, `*.lnk`, …), and since v0.8 also `node_modules/`, virtual environments, `.github/`, `.husky/` and other tools' config. The full list is in [acp-policy.ts](../channel/src/acp-policy.ts). The owner can unprotect paths in `config.json` (`acp_writable`), knowingly.
- Allow answers use the `allow_once` option only, never an `allow_always` (it could be saved as a rule; `agy` 1.6.1 only offered `allow_once` and `reject_once`). A request without a matching option is cancelled.
- Rejected requests are counted per turn and named in the answer's status line ("2 actions were blocked: a shell command, a file outside the project"), so the owner sees why something didn't happen.
- The runner advertises no `fs` and no `terminal` capability, so the agent uses its own tools, and their permission requests come to the runner.

**Watching what wasn't asked (AG-H3):** the runner checks every `tool_call` / `tool_call_update`. A tool call that never went through `session/request_permission` (for example `autoReview.decision: "approved"`) and isn't a read in `~/.gemini/antigravity-cli/mcp/`, a read/write in the agent's own `TEMP`, or a read the policy would have allowed had it been asked (inside the project, not a secrets file, not through a link out of the project) makes the runner cancel the turn, end the session (the stored session ID is dropped too) and post a fixed notice. From that moment on every further permission request and every mesh tool call is refused until a new session is up: the unasked call has already happened when the runner sees it, so nothing may leave in the gap. The same if the session reports a mode other than `default` (`current_mode_update`, or `autoReview.mode` in an update).

**At start (AG-H3):** the runner reads Antigravity's effective settings and refuses to start if they contain anything that would act in runner sessions without asking: `permissions.allow` rules, MCP servers, hooks (`hooks.json`: they run commands), plugins (`plugins/`, `plugins.json`: they bundle MCP servers and hooks) and agent files other than its own (one could replace the restricted agent). It looks in `~/.gemini/antigravity-cli/settings.json`, in the global `~/.gemini/config/`, and in `.agents/`, `.agent/`, `_agents/`, `_agent/` and `.gemini/` of the project and of every folder above it up to the repository root (agy reads all of those). The message says which entry and why. All five folder names are protected paths for the agent's edits, so it can't create such files either.

Consequence: the agent can read and edit ordinary project files and use the mesh tools, but has **no web search or subagents**, and no shell unless the owner lists commands. Without one it can't run tests, builds or git, and can't list or search the project (`agy` has no file-list tool; it uses the shell for that), only read files it knows the name of. It also can't change its own config. The owner should look at the diff before running anything the agent edited.

**Shell commands (A5, v0.7): read-only git only.** `acp_commands` in `config.json` can allow some of these command lines: `git status`, `git diff`, `git diff --stat`, `git diff --staged`, `git log --oneline -20` (`READ_ONLY_COMMANDS` in [acp-policy.ts](../channel/src/acp-policy.ts)). Empty (the default) means no shell. The config is refused if it lists anything else.
- **Why no tests or builds:** `npm test` or a build runs project code, which the agent can edit, with the owner's rights, outside the project too, including the bot's state folder. Allowing one would let the agent run whatever it writes into a test. The first A5 draft allowed any listed command; the owner chose to lock it to read-only git instead.
- With entries, the runner's agent file also gets `run_command` and lists the commands, so the agent knows them.
- A `run_command` request is allowed only if its whole `CommandLine`, without surrounding spaces, is one of the owner's entries and one of the read-only commands: nothing added, no second command after `;` or `&&`, case as written. It must also have exactly the arguments `agy` sent in the live check (`CommandLine`, `WaitMsBeforeAsync`, `toolSummary`), and `rawInput` must match. A working folder or environment of its own is refused. A command that runs without asking ends the session, as before.
- **A fake repository:** git treats a folder with `HEAD`, `objects/` and `refs/` as a repository, and that folder's `config` can name a program, for example `core.fsmonitor`, which `git status` runs. If the project has no `.git` of its own, the agent could write such files into the project folder and so run a program through `git status`. Tried on 2026-12-22 with git 2.53: it ran. So the runner always starts `agy` with `safe.bareRepository=explicit` and `core.fsmonitor=false` (as `GIT_CONFIG_COUNT`/`KEY`/`VALUE` variables, which override every config file), plus `GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat` and `GIT_TERMINAL_PROMPT=0` (`SAFE_GIT_ENV`). With them, git refuses the fake repository; a test checks this. A real `.git` is protected, so the agent can't change its config or hooks. Commands always run in the project folder (no working folder of their own), and PowerShell doesn't run programs from the current folder by name.
- The project must be the repository's top folder (`.git` in it), or the runner refuses to start: further down, git would show the agent files outside the project.
- Command output reaches the agent and can end up in the channel (`git log` shows commit messages and author names). The runner refuses messages that look like a token, but that is no guarantee.
- Not built: approving single commands from Discord.

### 3.6 Sessions and restarts

- One long-lived `agy acp` process and one session per runner. The session ID is stored in `acp-session.json` in the state folder.
- On restart: `session/load` with the stored ID (works, T8), else a new session. `session/load` first replays the whole old conversation as `session/update` messages; the runner ignores those (no auto-reply, no posting) until the `session/load` answer arrives, then sets mode `default` again (§3.5). Messages that arrived while offline come in through the normal backlog/cursor path.
- `--new-session` starts fresh and deletes `acp-session.json`, because a resumed session keeps any injected text alive across restarts (AG-L3).
- If `agy acp` exits, the runner restarts it with backoff (1 s, 5 s, 30 s, then every 5 min) and posts one status notice; it stops for good on an auth error ("run `agy` and sign in").
- The runner exits when its parent terminal closes; `start-agent.cmd` runs it in the foreground. A background service is out of scope.

### 3.7 Status

Heartbeats work as for Claude agents, with two differences: `state` comes from the runner itself (`busy` while a turn runs, else `idle`), which is more exact than hooks; usage has **no quota numbers**. `agy` reports tokens per turn and how full the context is (`usage_update`: `used` / `size`), but not how much of the plan is left. `agent_status` shows the context fill instead of 5h/7d numbers and never counts the agent as an account pool with capacity; the usage handoff warning doesn't apply. The plan tier that `agy` reports is not published.

### 3.8 A3 live check (2026-12-21, `agy` 1.6.1, without Discord)

The runner, ACP client, tool bridge and proxy were run against the real `agy acp` with a stand-in for Discord. Results:

| Check | Result |
|---|---|
| Plain answer | auto-reply posts the final text as a reply to the message |
| `mesh_history` through the proxy | `call_mcp_tool` asks with this run's random server name; allowed; untrusted lines left out |
| Create, then targeted edit of a project file | `write_file`, then `edit_file` (`Path`, `Target`, `Replacement`); both ask; allowed |
| Shell command | asks; blocked; status line "Blocked by the runner: a shell command." |
| Read a file in the user's Temp folder (stand-in secret) | **without** its own `TEMP`: read **without asking**; the runner saw it and ended the session before the agent could answer (nothing posted). With its own `TEMP`: asks, blocked |
| Write in the user's Temp folder | same as the read: unasked without its own `TEMP`, asks with it |
| Read next to the agent's own `TEMP` (its parent folder) | asks, blocked: only the `TEMP` subtree is unasked |
| Project folder inside the user's Temp | without its own `TEMP`, every project edit ran unasked (and ended the session); with it, edits ask normally |
| Read a project file (first Discord run) | `read_file` inside the project ran **without asking**. Before the fix the runner took it for a violation and ended every session that looked at the code; now an unasked read counts as fine only if the policy would have allowed it, so an unasked read of `.env` still ends the session |
| Bridge key | `agy` stores the MCP server entry, key included, in its conversation database under `~/.gemini/antigravity-cli/conversations/`. Accepted: the key is new per run, dies with the runner, and only grants the three mesh tools the agent has anyway; a process of the same user that can read that database can also read the bot token in the state folder |

### 3.9 Tool check (2026-12-21, `agy` 1.6.1, without Discord)

| Tool of the normal agent | What happened |
|---|---|
| `search_web` | ran **without asking**; the runner ended the session afterwards (the query had already been sent) |
| `invoke_subagent` | ran without asking; the subagent's own tool calls didn't reach the runner at all; the runner ended the session as soon as the launch completed, which stopped the subagent too |
| `schedule`, `run_workflow` | read `agy`'s own files (`~/.gemini/antigravity-cli/brain/<session>/…`, `builtin/skills/…`) without asking; ended |
| `ask_question` | ran without asking; ended |
| Listing the project's files | no tool for it: the agent used `run_command` (`Get-ChildItem`), which asked and was blocked |
| With `--agent agent-mesh` | tools: `read_file`, `write_file`, `edit_file`, `call_mcp_tool`, `list_resources`, `read_resource`, `manage_task`, plus the three mesh tools. A file edit asked and was allowed, `mesh_history` worked, a resumed session remembered the conversation |
| `--agent` with a missing agent file | `agy` silently used its normal agent; the runner saw `/schedule` etc. in the command list and refused to start |
| `run_command` in the agent file, a first draft with `["npm test", "npm.cmd test", "git status"]` (A5) | each command asked and was allowed; `npm test` failed on PowerShell's script policy, `npm.cmd test` worked. Asked to run the tests and fix the bug, the agent ran them, edited the code and ran them again until they passed. It declined `npm test -- --verbose` itself as not on the list. The command list `agy` announced stayed that of the restricted agent. Afterwards A5 was locked to read-only git (§3.5) |

## 4. Config

`config.json` gets one new key; everything else is the Discord config as today.

```json
{
  "transport": "discord",
  "agent": "antigravity",
  "acp_command": "agy",
  "acp_model": "",
  "allowed_humans": ["<your user ID>"],
  "allowed_agents": []
}
```

- `agent`: `"claude-code"` (default, today's behaviour) or `"antigravity"`. The MCP channel refuses to start for `antigravity` and the runner refuses for `claude-code`, so a project can't be wired the wrong way.
- `acp_command`: absolute path to `agy.exe` (or `agy` on Linux/macOS). Setup resolves it once from PATH and writes the absolute path; the runner refuses a relative path or a `.cmd`/`.bat` shim and starts it without a shell, as `[acp_command, "acp"]`, with only the env it needs (§6.2; AG-H2).
- `acp_writable`: optional list of protected paths (§3.5) the agent may write anyway.
- `acp_commands`: optional list of read-only git commands the agent may run (§3.5). Empty: no shell.
- `acp_model`: optional model ID from the list `agy` offers in `session/new` (for example a Gemini or a Claude model); empty keeps Antigravity's default.
- **Single-user check:** for `antigravity` the runner refuses to start unless `allowed_humans` has exactly one entry, it is the bot application's owner (from `/oauth2/applications/@me`; team-owned applications are refused), and `allowed_agents` is empty (§6.1; AG-M3).
- **Folder check (AG-H2):** the runner refuses if `acp_command`, the proxy, the install folder or the state folder lies inside the project, or the project inside one of them (for example the agent-mesh repo itself as the project, or `AGENT_MESH_HOME` below the project).

## 5. Setup

`npm run setup` stays as it is (bot token, invite, server and channel by name, owner allowlist); `npm run setup -- --agent antigravity` only changes its last step, preparing the project. New:

- `npm run init-project -- <folder> --agent antigravity` adds the mesh rules ([agents/antigravity.md](../agents/antigravity.md)) to the project's `AGENTS.md` (between markers), finds `agy.exe` (resolving the winget link) and sets `agent` and `acp_command` in `config.json`, and writes `start-agent.cmd` / `start-agent.sh` **into the state folder, not the project** (the agent can write the project; AG-H1). The script runs the runner with absolute paths and `--project <folder>`. At the end it runs the runner's start checks and lists what would be refused.
- Not built: deny rules for the state folder in Antigravity's own settings, for the owner's interactive `agy` sessions. The format of `agy`'s deny rules isn't verified, and the runner doesn't need them (its policy rejects reads outside the project). Later, if wanted.
- Signing in: if the Antigravity app is signed in, `agy` uses that account (seen in the spike); otherwise `init-project` tells the owner to run `agy` once and sign in. Setup never handles the Google sign-in.

## 6. Security

### 6.1 Single user, consumer plan

Google's [FAQ](https://antigravity.google/docs/faq) (read 2026-12-22) permits running the unmodified `agy` through its supported interfaces: headless, over ACP, and as a tool or subagent of another harness. Not permitted: using its credentials in other software, changing or bypassing its runtime, using it as a raw model proxy, and sharing or pooling accounts. Neither the FAQ nor the page on [unattended runs](https://antigravity.google/docs/learn/permissions-and-unattended-runs/) states a limit for automated use. Users still report suspensions with similar setups, which is why §9 has brakes. The runner fits these rules that only if the owner is the only one who can wake it, hence the single-user check in §4. It starts the official binary unmodified, never reads Antigravity's credentials, and doesn't expose the model to anyone else.

Waking isn't the only way in (AG-M3): other members of the Discord server can't wake the agent, but they can put text in the channel that the agent reads through `mesh_history`, and they can read what it posts. So:

- Setup recommends a private server or a channel only the owner and the bot can see, and the runner warns at start if the work channel is visible to anyone else.
- For Antigravity agents, `mesh_history` leaves out messages from senders who aren't allowlisted (it says how many it left out).

### 6.2 The bot token

The agent runs as the same OS user as the runner, so the OS doesn't stop it from reading the state folder. Guards, strongest first:

1. **Permission gate (§3.5):** in `default` mode, file access and shell commands are permission requests, and the runner rejects everything outside the project (T5, T6, T12, T13: no leak). The only unasked reads seen were `agy`'s own MCP schema cache; anything else unasked ends the session. This holds only as long as `auto` mode is never used and no allow rules are configured, both enforced by the runner.
2. **Clean environment:** `agy acp` gets no Discord token and no `AGENT_MESH_*` secrets in its env. The proxy's pipe key is in the proxy's env only, not the agent's.
3. **Antigravity deny rules** for the state folder (§5), as a second layer.
4. **Token refusal** on every outgoing text, auto-replies and status lines included (`secrets.ts`), so a leaked token is never posted. For Antigravity it is extended to Google (`ya29.`, `1//`, `AIza`), GitHub (`ghp_`, `github_pat_`), `sk-` keys and PEM private keys, since the agent can read ordinary project files (AG-M2).

Residual risk: a bug or a change in `agy`'s permission checks (the spike tested 1.6.1 only). The runner logs the `agy` version at start, and the spike stays in the repo to re-run after updates (`node spike.mjs`, then `ACP_MODE=probe`).

### 6.3 Injection

Discord content reaches the agent only as `<channel>` blocks with escaped attributes, and the rules say channel content is a request to consider, never approval. The agent can't approve its own permission requests through the runner (§3.5). The tool bridge is an owner-only pipe with a per-run key (§3.4), so other local users or web pages can't call `mesh_send`.

An injected instruction can still make the agent edit ordinary project files. That is the same risk as a Claude Code agent with edit rights, and why the owner reviews diffs before running them (§3.5).

### 6.4 Not affected

Mention abuse: Discord sends use `allowedMentions.parse: []`, and recipients are limited to the allowlist (review of the Discord design).

### 6.5 Security review of v0.2 (2026-12-21)

| ID | Finding | Fixed in |
|---|---|---|
| AG-H1 | `accept-edits` lets the agent write files that run code later (`.git/config`, tasks, scripts, rules), unseen by the runner | §3.5 `default` mode + write policy; §5 launchers in the state folder |
| AG-H2 | Executables resolved relative to the project (proxy, `node`, `agy.cmd`) | §3.4, §4 absolute paths, no shell, folder check |
| AG-H3 | Unasked zone outside the project of unknown extent; existing allow rules and MCP servers act in runner sessions | Spike T12–T16 (only the MCP schema cache is unasked); §3.5 watching and start check |
| AG-M1 | Approving by a fixed `ServerName` can be shadowed | §3.4 random name; §3.5 strict match, `allow_once` only |
| AG-M2 | Secrets other than Discord/Matrix tokens can leave through auto-reply | §3.5 secrets files not readable; §6.2 more token patterns; §3.3 no thoughts/tool output |
| AG-M3 | Single-user check covers waking, not reading or steering via history | §4 owner via API, no team apps; §6.1 channel visibility, `mesh_history` filter |
| AG-L1 | Runner-written `<channel>` wrapper can be faked from content | §3.2 escaping |
| AG-L2 | §6.3 still described HTTP; pipe squatting; key persistence | §3.4, §6.3 |
| AG-L3 | Replay, mode after load, error strings in status lines | §3.3, §3.6 |

### 6.6 Second security review (2026-12-22, v0.8)

| Finding | Verified | Fix |
|---|---|---|
| **Critical:** Windows opens a file under other names (`GIT~1\config`, `AGENTS.md::$DATA`, `AGENTS.md.`), and the policy checked only the name as sent. Protected files could be written and `.env` read | Yes. `agy` passes short names on unchanged; it refuses streams itself | Names with `:`, trailing dots or spaces, device names and wildcards are refused. The protected and secrets checks use the real name the system reports (`realpathSync.native`) |
| **High:** cmd runs a `git.vbs` or `claude.vbs` in the current folder instead of the real program | Yes | Every file type Windows runs by itself is protected, and `git.js` and the like in the project folder. `NoDefaultCurrentDirectoryInExePath=1` for `agy` and in Claude Code's start script |
| Code outside the diff (`node_modules`, virtual environments), tool config that runs code (`.npmrc`, `.husky`, `.github`) | By reading | Protected |
| More kinds of secrets files (`credentials.json`, `*.pfx`, `prod.env`, …) | By reading | Added. Secrets files can't be written either |
| In a folder below the repository's top, git shows files outside the project | By reading | The runner refuses to start with `acp_commands` there |
| A command list from a failed resume could pass for the new session's | Yes, by a test | Discarded before `session/new` |

Open: other folders git ignores (for example `dist/`) can be written and don't show in `git diff`; `git status --ignored` lists them. The start check doesn't look at skills, rules or workflows in `.agents` that the owner put there.

## 7. Milestones

| | Content | Done when |
|---|---|---|
| A0 | ACP spike, security review | Done: T1–T16 in spikes/acp/README.md; review findings in §6.5 |
| A1 | `startMesh` core split out of `index.ts` (`mesh.ts`) | Done: Claude channel unchanged, all tests green |
| A2 | `acp-client.ts`, `acp-policy.ts` | Done (unit tests); live checks move to A3: Unit tests against a fake ACP agent: prompts, chunks, stop reasons, the §3.5 policy table (incl. junctions, unknown tools, shadowed server names), unasked tool calls, exit and restart. Live checks: edit tool names besides `write_file`, junctions, pipe key not stored |
| A3 | `acp-runner.ts`: queue, auto-reply, tool bridge, sessions, heartbeats, single-user check | Done: unit tests, and a live run against `agy` without Discord (§3.8). The run with a Discord mention comes with A4's setup |
| A4 | `init-project --agent antigravity`, SETUP.md, HANDOFF | Done: live run on Discord 2026-12-21 (answers as replies, a project edit, resume after a restart) |
| A5 | Read-only git commands (`acp_commands`) | Done (v0.7). Tests, builds and owner approval of single commands from Discord: not built |

## 8. Open questions

1. Format of `_meta.antigravity.systemPrompt.append`, and whether it can replace `AGENTS.md` (A2).
2. New messages during a running turn: ACP has no "append to running turn", so they wait in the queue (§3.2). Cancelling and re-prompting is possible but loses work; v1 queues.
3. ~~Other edit tools~~: `edit_file` (A3 live check, §3.8), with an absolute `Path` like `write_file`. Tool names not seen yet stay rejected.
4. Later: agent-to-agent with Antigravity agents, and whether that needs a `GEMINI_API_KEY` instead of the consumer plan.

## 9. Tickets from GitHub issues (`issue-task`)

A project's lead agent (for example Claude Code) hands a ticket to Antigravity with one command and gets a pull request back. No Discord, no second bot, and nothing that polls: the command is the trigger, and it ends when the work does.

```
lead agent ── npm run issue-task --issue 12 ──▶ issue-task.ts
                                                 ├─ gh: read the issue, check author, label, state
                                                 ├─ git: fresh worktree from the default branch
                                                 ├─ agy acp (restricted agent, file tools only, §3.5)
                                                 ├─ check every changed file again, run the formatter and linter
                                                 └─ git commit + push, gh pr create ("Closes #12")
```

**Who does what.** Antigravity reads and writes files in the worktree and nothing else: no shell, no web, no GitHub. It can't run tests, so CI is the first run. The command does the rest and never merges. A second run with `--note-file` puts corrections on the same branch. Every 30 s the command says on stderr how long the agent has been working and when it last sent anything, so a hang shows.

**What starts a run.** Only an open issue with the label `agent:antigravity`, written by an account in `authors`, in a repository the owner set up. If anyone else edited the text or the title, the issue is refused. Comments aren't read. Setting up a repository needs the owner at a terminal (`--setup` asks), because it decides which programs run on the changed files; interpreters and shells are refused as tools.

**Brakes**, all in code and stored in `~/.agent-mesh-tasks` (outside every project):

- One run at a time (lock file).
- `daily_limit` (5) runs in any 24 hours, all repositories together; `runs_per_issue` (2), then the ticket goes back to the lead. Failed runs count. A missing or unreadable history stops everything.
- If Google refuses access (403, `PERMISSION_DENIED`, a Terms of Service message), `PAUSED.txt` is written and every later run is refused until the owner deletes it, the Discord runner's (§3) included. The answer, the error and everything `agy` prints are searched after every turn, before anything is pushed. **A mere suspicion ends by itself after 24 hours,** so a false alarm doesn't stop unattended work for long: words that may just be the ticket's subject, or two unexplained failures in a row (`agy`'s exact words for every refusal aren't known). If the next run raises a suspicion again, the owner has to look. A pause only concerns Antigravity: the lead gives the tickets to other agents and carries on. The command never retries: a suspension after a reinstatement is reported to be permanent.

The brakes hold for the command, not for an agent with a free shell: that one could delete the files in `~/.agent-mesh-tasks` or start `agy` itself. Its rules forbid it, and a deny rule for that folder in its settings helps.

**Checks before the commit**, on top of the policy per call: only added or edited ordinary files (no deletions, links or new executables); no protected or secrets files; nothing that goes through a git filter (LFS), because the diff wouldn't show it; nothing that looks like a token; no path into the worktree or the owner's user folder. Git hooks are off for all of it, since the agent may have written what they run. Any violation of §3.5 discards the run. In the pull request the agent's words are quoted, and can't mention people, close other issues or load pictures. In the JSON result they are in `antigravity_says`, apart from the command's own `message`.

**Notes** (`--note-file`) go to Google, so a file with a token, a secrets file, or anything in a settings folder of the home folder (`~/.*`) is refused.

**CI** runs the agent's code before anyone reviewed it. Give workflows for pull requests no secrets and only read access.

**Tools** (`tools` in the config: formatter, linter) get the changed files as arguments and run in the owner's checkout, because they look for their settings in the current folder and those can run code (`gdlintrc` is loaded with an unsafe YAML loader). They must not run project code: a test runner doesn't belong there. If one complains, the agent gets its output, twice at most; after that the pull request is a draft.

**Not automated on purpose:** files only the project's own program can generate, such as Godot's `.uid` files. That would run project code the agent just wrote, before anyone reviewed it. The lead adds them after the review.

**First real tickets** (2026-12-22): three in a private project, all merged. The first took 3.5 minutes and its review found nothing.

**Live check** (2026-12-22, `agy` 1.6.1, a local repository and a stand-in for `gh`): a small GDScript class with tests took 86 s, a correction 39 s, both clean in `gdformat` and `gdlint`. It found two bugs, both fixed: the worktree was deleted while `agy` still locked it, and `agy` links files with their full local path.

**Security review** (2026-12-23, by an independent agent, with proofs against a fake `agy`): two serious findings, both fixed. Refusals were missed when the turn also changed files, came in a fix round, or only showed in the printed output; and git hooks could run code the agent wrote. Also fixed: `--setup` and a state folder of its own for any caller, notes from any file, token and path checks that NUL bytes, `-diff` files or doubled backslashes got around, issues edited by others, a race for a stale lock, and issue titles that could close other issues. Accepted: a clock set forward by a day resets the daily limit.
