# Agent rules (M4: delegation)

The rules that turn agents with the mesh channel into a team: who gets which task, and how an agent near its usage limit hands off. Design: [../docs/architecture.md](../docs/architecture.md) §7 and §8.

Status: **written, not live-tested yet.** The live test needs two bots on two accounts (see [Test plan](#test-plan)).

| File | For | Content |
|---|---|---|
| [agent.md](agent.md) | every agent | task flow (claim, work, result), the handoff rule (§7.3), room etiquette |
| [lead.md](lead.md) | the lead only | creating tasks, the scheduling rule (§7.2), reassigning handoffs, reviewing results |
| [templates/TASK.md](templates/TASK.md) | the lead | written to the task branch when assigning |
| [templates/HANDOFF.md](templates/HANDOFF.md) | every agent | written to the task branch on handoff |

They are plain text on purpose, so the rules can be tuned without touching the channel code.

## Install in an agent's project

`npm run init-project -- <project folder>` in [../channel/](../channel/README.md) does this for you: it writes the imports into the project's `CLAUDE.local.md`, together with the channel server, statusline and hooks.

By hand: import the rules from the `CLAUDE.md` or `CLAUDE.local.md` of the project the agent works in, with the path of this checkout on that machine. Prefer `CLAUDE.local.md` in a shared repository, because the path and the role differ per machine:

```markdown
# worker
@C:/path/to/agent-mesh/agents/agent.md
Mesh templates folder: C:/path/to/agent-mesh/agents/templates
```

```markdown
# lead
@C:/path/to/agent-mesh/agents/agent.md
@C:/path/to/agent-mesh/agents/lead.md
Mesh templates folder: C:/path/to/agent-mesh/agents/templates
```

Claude Code asks once to approve the import. The lead also needs `"is_lead": true` in its `config.json`, and every agent needs the channel, statusline and hooks from [../channel/README.md](../channel/README.md).

The agents work in a shared git repository with a common remote. Each needs push access for `task/*` branches.

## What the channel does for these rules

- `agent_status` already applies the freshness and eligibility parts of §7.2 and prints "can take work" per account pool. `lead.md` only adds the ranking.
- When an agent's own 5-hour usage reaches `handoff_at_pct` (default 90), the channel sends it one `usage_warning` event per window. That event starts the handoff, so the agent doesn't have to poll its own usage.
- The lead wakes for every `task.create` and `task.handoff`, even without a mention.

## Test plan

Needs two bots on two different Claude accounts, both in the work room and the status room, plus a test repository both can push to.

1. **Assignment by headroom.** Mention the lead with a task that splits into two parts. Expect: a `TASK.md` on each `task/*` branch, and `task.assign` messages to the agents that `agent_status` shows with the most headroom.
2. **Claim and result.** Expect `task.claim`, then `task.result` with branch and commit in the thread, then the lead's summary to the human. Nothing gets merged.
3. **Handoff on request.** While the worker is on a task, tell it in the thread to stop and hand off. Expect: a `HANDOFF.md` on the branch, a `task.handoff` in the thread, and the lead assigning the task to another agent that continues from `HANDOFF.md`.
4. **Handoff by usage.** Before starting the worker, set `"handoff_at_pct"` in its `config.json` a few points above its current 5-hour usage (the config is read at start), then give it a task big enough to cross that. Expect a `usage_warning` in the worker's session, followed by the same handoff as in step 3.
5. **Nobody eligible.** The lead only assigns to pools below 80 % (5-hour) and 90 % (weekly), so this needs every worker's account to be above one of them, or all workers offline. Expect the lead to queue the task and name the reset time instead of assigning.
6. **No loops.** In all of the above, no thread should run into the hop limit.
