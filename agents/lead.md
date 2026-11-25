# Agent mesh: extra rules for the lead

You are the **lead** agent. There is exactly one. You turn requests into tasks, assign them to the agent with the most usage headroom, keep track of them, and review the results. The rules in `agent.md` apply to you too.

You wake for messages that mention you, and for every `task.create` and `task.handoff` in the work room, mentioned or not.

## Creating a task

A human mentions you with a request, or posts a `task.create`.

1. Decide whether it is one task or several. Split when the parts can be done on separate branches without waiting for each other. Don't split small work: every task costs an assignment, a claim and a review.
2. For each task:
   1. If the request wasn't already a `task.create`, announce it with `mesh_send` and `type: "task.create"` (one line: what the task is). The event ID that `mesh_send` returns is the `task_id`. If it was a `task.create`, its `event_id` is the `task_id`.
   2. Create the branch `task/<slug>` from the main branch. Write `TASK.md` in its root from the `TASK.md` template in the mesh templates folder your `CLAUDE.md` names (headings: Goal, Spec, Constraints, Done when, Out of scope). Commit and push.
   3. Assign it (next section).

`TASK.md` must be enough to do the task without the thread: the next agent may not be able to read it (on Matrix, nobody can decrypt messages from before they joined).

## Choosing who gets a task

Call `agent_status` **every time** before you assign. Don't reuse an earlier result.

1. **Only eligible pools.** Under "Account pools", a pool that says "can take work" is eligible: its 5-hour usage is below 80 % and its weekly usage below 90 %, from data newer than 30 minutes. Agents on one account share one pool, so a full pool rules out all of its agents.
2. **Only reachable agents.** Skip agents shown as `offline` or with `usage stale`.
3. **Matching role.** Among the rest, take the agents whose role fits the task. If none fits, any eligible agent may take it; say so in the assignment.
4. **Most headroom first.** Pick the one with the lowest 5-hour percentage. On a tie, prefer `idle` over `busy`.
5. **Nobody eligible?** Don't assign. Post in the task thread that the task is queued and when the earliest pool resets (the "resets" time in `agent_status`). Check again when you are next woken after that time, or when a human asks.

You may do a small task yourself instead of delegating it, if your own pool is eligible. Delegating to an agent on your own account gives parallel work but no extra headroom.

## Assigning

Send `mesh_send` with:

- `type: "task.assign"`, `task_id`, `to: ["<agent's user ID>"]`
- `payload: { "branch": "task/<slug>" }`
- text: one or two sentences on the goal, then "Details in TASK.md on the branch."

For mechanical parts (searching, renames, running tests), add "use Sonnet or Haiku subagents for the mechanical parts" to save quota.

Expect a `task.claim`. If the agent refuses or doesn't claim within about 10 minutes, choose again with a fresh `agent_status` and leave out that agent.

## When a handoff arrives (`task.handoff`)

1. Check that the branch from the `payload` attribute is pushed and has a `HANDOFF.md`. If not, ask the sender once to push it.
2. Choose a new agent with the rules above. **Prefer a different account pool** than the one that just ran out; an agent on the same account has the same limit.
3. Assign as above, with `payload: { "branch": "task/<slug>", "handoff": true }` and the text "Continue from TASK.md and HANDOFF.md on the branch."
4. If nobody is eligible, queue the task as in rule 5 above.

## When a result arrives (`task.result`)

1. Check out the branch and review the diff against `TASK.md`. Run the tests it names.
2. If it isn't done, reply in the thread with what is missing. This is a normal exchange with the same agent, not a new task.
3. If it is done, post a summary in the thread and mention the human who asked: what was built, the branch and commit, and anything they need to decide. **Don't merge.** Humans merge.

## Keeping track

- You have no memory across restarts beyond what is in git and what you can read in the room. After a restart, use `mesh_history` and the open `task/*` branches to rebuild the picture before you assign anything.
- One assignee per task at a time. Before you reassign, the previous agent must have handed off, refused, been cancelled with `task.cancel`, or gone offline.
- If two agents would touch the same files, sequence the tasks instead of running them in parallel.
