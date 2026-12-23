// issue-task with real git (a local repository stands in for GitHub), a fake gh and a fake agent.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildPrompt, checkChanges, checkIssue, defaultBranch, exec, fileList, findProgram, LABEL, parseArgs, parseIssue, parseRaw, parseTasksConfig, plainForGitHub, progressLine, quoteForGitHub,
  readNote, readRuns, repoFromUrl, runsInLastDay, runTask, setup, validBranch, withoutLocalPaths, type Deps, type Issue, type RunResult, type TaskAgent, type TaskOptions,
} from "../src/issue-task.ts";
import { classifyFailure, isCertain, readPause } from "../src/acp-refusal.ts";
import type { TurnResult } from "../src/acp-client.ts";
import { tempDir } from "./temp-dir.ts";

const REPO = "octo/game";
const git = findProgram("git");
const run = (cwd: string, ...args: string[]) => {
  const r = spawnSync(git, args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

type Turn = Partial<TurnResult> & { output?: string; write?: Record<string, string>; remove?: string[] };

function machine(o: { issue?: Record<string, unknown>; config?: Record<string, unknown>; tool?: (files: string[], cwd: string) => RunResult } = {}) {
  const dir = fs.realpathSync.native(tempDir("issue-task-"));
  const p = (...x: string[]) => path.join(dir, ...x);
  const remote = p("remote.git");
  const repo = p("repo");
  run(dir, "init", "-q", "--bare", "-b", "main", remote);
  run(dir, "init", "-q", "-b", "main", repo);
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) run(repo, "config", k, v);
  // The configured URL is GitHub's; git itself goes to the local folder.
  run(repo, "remote", "add", "origin", `https://github.com/${REPO}.git`);
  run(repo, "config", `url.${remote.replaceAll("\\", "/")}.insteadOf`, `https://github.com/${REPO}.git`);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "rules\n");
  fs.writeFileSync(path.join(repo, "src", "a.gd"), "one\n");
  run(repo, "add", ".");
  run(repo, "commit", "-q", "-m", "init");
  run(repo, "push", "-q", "origin", "main");

  const agy = p("agy.exe");
  const tool = p("fmt.exe");
  fs.writeFileSync(agy, "");
  fs.writeFileSync(tool, "");
  const home = p("home");
  fs.mkdirSync(home);
  const config = { agy, worktrees: p("trees"), repos: { [REPO]: { path: repo, authors: ["Owner"], tools: o.tool ? [{ ext: ".gd", command: tool }] : [] } }, ...o.config };
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config));
  fs.writeFileSync(path.join(home, "runs.json"), "[]");

  const gh: { args: string[]; input?: string }[] = [];
  const prompts: string[] = [];
  const state = { now: 1_800_000_000_000, prState: "OPEN", stopped: 0, started: 0, violation: undefined as string | undefined, startError: undefined as Error | undefined, stopError: undefined as Error | undefined };
  let turns: Turn[] = [];
  const deps: Deps = {
    home,
    now: () => state.now,
    git,
    gh: "gh",
    geminiHome: p("gemini"),
    exec: (command, args, x) => {
      if (command === tool) return o.tool!(args, x.cwd);
      if (command === "gh") {
        gh.push({ args, input: x.input });
        const ok = (v: unknown) => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify(v), stderr: "" });
        if (args[0] === "api") {
          return ok({ data: { repository: { issue: { title: "Add  a thing\nnow", body: "Do it.", state: "OPEN", labels: { nodes: [{ name: LABEL }] }, author: { login: "owner" }, editor: null, lastEditedAt: null, timelineItems: { nodes: [] }, ...o.issue } } } });
        }
        if (args[0] === "repo") return ok({ defaultBranchRef: { name: "main" } });
        if (args[1] === "view") return ok({ state: state.prState });
        if (args[1] === "create") return ok(`https://github.com/${REPO}/pull/8\n`);
        throw new Error(`gh ${args.join(" ")}`);
      }
      return exec(command, args, x);
    },
    startAgent: async ({ project }): Promise<TaskAgent> => {
      state.started++;
      let output = "";
      if (state.startError) throw state.startError;
      return {
        version: "1.6.1",
        violation: () => state.violation,
        output: () => output,
        stop: async () => {
          state.stopped++;
          if (state.stopError) throw state.stopError;
        },
        prompt: async (text) => {
          prompts.push(text);
          const t = turns.shift() ?? {};
          output += t.output ?? "";
          for (const [f, c] of Object.entries(t.write ?? {})) {
            fs.mkdirSync(path.dirname(path.join(project, f)), { recursive: true });
            fs.writeFileSync(path.join(project, f), c);
          }
          for (const f of t.remove ?? []) fs.rmSync(path.join(project, f));
          return { stopReason: "end_turn", text: "Done.", blocked: [], meshTools: [], ...t };
        },
      };
    },
  };
  return {
    dir, home, repo, remote, gh, prompts, state, deps,
    paused: path.join(home, "PAUSED.txt"),
    trees: () => (fs.existsSync(p("trees")) ? fs.readdirSync(p("trees")) : []),
    start: (t: Turn[], x: Partial<TaskOptions> = {}) => ((turns = t), runTask({ repoPath: repo, issue: 7, ...x }, deps)),
    show: (ref: string) => run(remote, "show", ref),
    branches: () => run(remote, "for-each-ref", "--format=%(refname:short)").trim().split("\n"),
  };
}

const BRANCH = "antigravity/7-add-a-thing-now";

test("an issue becomes a branch and a pull request, and nothing else is left behind", async () => {
  const m = machine();
  const r = await m.start([{ write: { "src/a.gd": "two\n", "src/new/b.gd": "b\n" }, text: "Changed a, fixes #3, thanks @someone" }]);
  assert.deepEqual([r.status, r.branch, r.pr, r.draft, r.files], ["pr_opened", BRANCH, `https://github.com/${REPO}/pull/8`, false, ["src/a.gd", "src/new/b.gd"]]);
  assert.equal(m.show(`${BRANCH}:src/a.gd`), "two\n");
  assert.deepEqual(run(m.remote, "diff", "--name-only", "main", BRANCH).trim().split("\n"), ["src/a.gd", "src/new/b.gd"], "the runner's agent file isn't committed");
  assert.match(run(m.remote, "log", "-1", "--format=%B", BRANCH), /^Add a thing now \(#7\)\n\nWritten by Google Antigravity \(agy 1\.6\.1\)/);
  const create = m.gh.find((c) => c.args[1] === "create")!;
  assert.deepEqual(create.args.slice(0, 10), ["pr", "create", "-R", REPO, "--base", "main", "--head", BRANCH, "--title", "Add a thing now"]);
  assert.match(create.input!, /^Closes #7\n/);
  assert.ok(!create.input!.includes("#3") && !create.input!.includes("@someone"), "the agent's words close and mention nothing");
  assert.deepEqual([m.trees(), m.state.stopped], [[], 1]);
  assert.equal(run(m.repo, "status", "--porcelain"), "", "the owner's checkout is untouched");
  assert.deepEqual(run(m.repo, "branch", "--format=%(refname:short)").trim(), "main");
  assert.ok(!fs.existsSync(path.join(m.home, "task.lock")));
});

test("the prompt has the ticket and the file list", async () => {
  const m = machine();
  await m.start([{}]);
  assert.match(m.prompts[0], /<ticket number="7">\n# Add a thing now\n\nDo it\.\n<\/ticket>/);
  assert.match(m.prompts[0], /<files>\nAGENTS\.md\nsrc\/a\.gd\n<\/files>/);
});

test("only open issues with the label, by a listed author", async () => {
  for (const [issue, why] of [
    [{ state: "CLOSED" }, /isn't open/],
    [{ labels: { nodes: [] } }, /doesn't have the label/],
    [{ author: { login: "stranger" } }, /written by stranger/],
    [{ author: null }, /isn't in "authors"/],
    [{ editor: { login: "stranger" }, lastEditedAt: "2026-01-01T00:00:00Z" }, /edited by stranger/],
    [{ lastEditedAt: "2026-01-01T00:00:00Z" }, /edited by an unknown account/],
    [{ timelineItems: { nodes: [{ actor: { login: "OWNER" } }, { actor: { login: "stranger" } }] } }, /edited by stranger/],
  ] as const) {
    const m = machine({ issue });
    await assert.rejects(m.start([]), why);
    assert.equal(m.state.started, 0);
  }
});

test("limits: runs in 24 hours, runs per issue, one at a time", async () => {
  const m = machine({ config: { daily_limit: 2 } });
  const file = path.join(m.home, "runs.json");
  const entry = (h: number, issue: number) => ({ ts: m.state.now - h * 3600_000, repo: REPO, issue, branch: "x", status: "failed" });
  fs.writeFileSync(file, JSON.stringify([entry(1, 1), entry(23, 2), entry(25, 3)]));
  await assert.rejects(m.start([]), /daily limit is reached: 2 of 2/);
  fs.writeFileSync(file, JSON.stringify([entry(100, 7), entry(200, 7)]));
  await assert.rejects(m.start([]), /already had 2 runs on issue 7.*Take the ticket back/);
  fs.writeFileSync(file, "{ nope");
  await assert.rejects(m.start([]), /daily limit can't be checked/);
  fs.rmSync(file);
  await assert.rejects(m.start([]), /is missing, so the limits can't be checked/);
  fs.writeFileSync(file, "[]");
  fs.writeFileSync(path.join(m.home, "task.lock"), String(process.ppid));
  await assert.rejects(m.start([]), /in use by process/);
  assert.equal(m.state.started, 0);
});

test("a refused access pauses everything until the owner deletes the file", async () => {
  for (const how of ["turn", "answer", "start"] as const) {
    const m = machine();
    const text = "403 PERMISSION_DENIED: This service has been disabled in this account for violation of Terms of Service";
    if (how === "start") m.state.startError = new Error(text);
    const r = await m.start([how === "turn" ? { stopReason: "error", error: text, text: "" } : { text }]);
    assert.equal(r.status, "paused", how);
    assert.ok(fs.existsSync(m.paused));
    m.state.startError = undefined;
    const started = m.state.started;
    await assert.rejects(m.start([{ write: { "x.gd": "x" } }], { fresh: true }), (e: any) => e.status === "paused" && /Only the owner/.test(e.message));
    assert.equal(m.state.started, started);
    assert.deepEqual(m.branches(), ["main"]);
  }
});

test("a refused access is seen in every kind of turn, and nothing is pushed", async () => {
  const text = "403 PERMISSION_DENIED: This service has been disabled in this account for violation of Terms of Service";
  const write = { "src/a.gd": "x\n" };
  const cases: Record<string, { turns: Turn[]; violation?: string }> = {
    "files changed": { turns: [{ write, text }] },
    "in a fix round": { turns: [{ write }, { text }] },
    "early stop": { turns: [{ write, stopReason: "refusal", text }] },
    "reason only in the text": { turns: [{ stopReason: "error", error: "Internal error", text }] },
    "printed, error is generic": { turns: [{ stopReason: "error", error: "The agent exited.", text: "", output: `${"x".repeat(5000)} rpc error: code = PermissionDenied desc = no\n` }] },
    "together with a violation": { turns: [{ write, text }], violation: "ran a command" },
  };
  for (const [name, c] of Object.entries(cases)) {
    const m = machine({ tool: () => ({ code: 1, stdout: "no", stderr: "" }) });
    m.state.violation = c.violation;
    const r = await m.start([...c.turns]);
    assert.equal(r.status, "paused", name);
    assert.ok(fs.existsSync(m.paused), name);
    assert.equal(m.prompts.length, c.turns.length, `${name}: nothing is sent after the refusal`);
    assert.deepEqual(m.branches(), ["main"], name);
  }
  // A ticket about such errors is ordinary work.
  const m = machine();
  assert.equal((await m.start([{ write, text: "The API answers 403 Forbidden when microphone permission is denied." }])).status, "pr_opened");
});

test("a suspicion pauses for a day and ends by itself; only a repeated one waits for the owner", async () => {
  const DAY = 24 * 3600_000;
  const m = machine({ config: { runs_per_issue: 9 } });
  const tos: Turn = { write: { "src/a.gd": "x\n" }, text: "Added the page for the terms of service." };
  const again = { fresh: true };
  const r = await m.start([tos]);
  assert.deepEqual([r.status, r.paused_until], ["paused", new Date(m.state.now + DAY).toISOString()]);
  assert.match(r.message, /ends by itself.*carry on/);
  m.state.now += DAY - 1;
  await assert.rejects(m.start([], again), (e: any) => e.status === "paused" && e.pausedUntil === r.paused_until);
  m.state.now += 1;
  assert.equal((await m.start([{ text: "Nothing to do." }], again)).status, "no_changes", "goes on without the owner");
  assert.ok(!fs.existsSync(m.paused));
  assert.ok((await m.start([tos])).paused_until, "an ordinary run in between: a new suspicion");
  m.state.now += DAY;
  const last = await m.start([tos], again);
  assert.deepEqual([last.status, last.paused_until], ["paused", undefined]);
  m.state.now += 30 * DAY;
  await assert.rejects(m.start([], again), /Only the owner may end the pause/);
});

test("unexplained failures: the second in a row pauses for a day, the third for good", async () => {
  const DAY = 24 * 3600_000;
  const m = machine({ config: { runs_per_issue: 9 } });
  const odd: Turn = { stopReason: "error", error: "Internal error", text: "" };
  const again = { fresh: true };
  assert.equal((await m.start([odd])).status, "failed");
  assert.equal((await m.start([{ stopReason: "error", error: "session/prompt timed out after 1800 s", text: "" }], again)).status, "failed");
  assert.equal((await m.start([odd], again)).status, "failed", "a timeout in between breaks the row");
  const second = await m.start([odd], again);
  assert.deepEqual([second.status, typeof second.paused_until], ["paused", "string"]);
  m.state.now += DAY;
  const third = await m.start([odd], again);
  assert.deepEqual([third.status, third.paused_until, readPause(m.paused, m.state.now + 99 * DAY)?.until], ["paused", undefined, undefined]);
  assert.ok(fs.existsSync(m.paused));
});

test("git hooks don't run, wherever they are", async () => {
  const m = machine();
  const ran = path.join(m.dir, "ran.txt").replaceAll("\\", "/");
  const hook = `#!/bin/sh\necho x >> "${ran}"\n`;
  fs.mkdirSync(path.join(m.repo, "tools", "hooks"), { recursive: true });
  for (const h of ["post-checkout", "pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-push"]) {
    fs.writeFileSync(path.join(m.repo, ".git", "hooks", h), hook, { mode: 0o755 });
    fs.writeFileSync(path.join(m.repo, "tools", "hooks", h), hook, { mode: 0o755 });
  }
  assert.equal((await m.start([{ write: { "src/a.gd": "x\n" } }], { branch: "m/one" })).status, "pr_opened");
  run(m.repo, "config", "core.hooksPath", path.join(m.repo, "tools", "hooks").replaceAll("\\", "/"));
  fs.writeFileSync(path.join(m.home, "runs.json"), "[]");
  assert.equal((await m.start([{ write: { "src/a.gd": "x\n" } }], { branch: "m/two" })).status, "pr_opened");
  assert.ok(!fs.existsSync(ran), "a hook ran");
  run(m.repo, "commit", "-q", "--allow-empty", "-m", "x");
  assert.ok(fs.existsSync(ran), "the hooks do work outside issue-task");
});

test("an error while tidying up doesn't hide the pull request", async () => {
  const m = machine();
  m.state.stopError = new Error("EBUSY");
  assert.equal((await m.start([{ write: { "src/a.gd": "x\n" } }])).status, "pr_opened");
});

test("other failures don't pause, and count as a run", async () => {
  const m = machine();
  const r = await m.start([{ stopReason: "error", error: "429 RESOURCE_EXHAUSTED", text: "" }]);
  assert.equal(r.status, "failed");
  assert.match(r.message, /quota/);
  assert.ok(!fs.existsSync(m.paused));
  assert.equal(readRuns(path.join(m.home, "runs.json")).length, 1);
  await assert.rejects(m.start([]), /left from an earlier run.*--fresh/);
  assert.equal((await m.start([{ write: { "src/a.gd": "x\n" } }], { fresh: true })).status, "pr_opened");
});

test("a violation, an early stop, or a file it may not change: nothing is committed", async () => {
  const cases: [string, Turn, RegExp, string?][] = [
    ["violation", { write: { "src/a.gd": "x\n" } }, /Stopped: ran a command/, "ran a command"],
    ["stop", { write: { "src/a.gd": "x\n" }, stopReason: "max_tokens" }, /stopped early \(max_tokens\)/],
    ["workflow", { write: { ".github/workflows/x.yml": "x\n" } }, /protected file/],
    ["lint settings", { write: { gdlintrc: "x\n" } }, /protected file/],
    ["rules", { write: { "AGENTS.md": "x\n" } }, /AGENTS\.md: a protected file/],
    ["secrets", { write: { "prod.env": "x\n" } }, /secrets file/],
    ["deleted", { remove: ["src/a.gd"] }, /neither added nor edited/],
    ["token", { write: { "src/a.gd": `t = "ghp_${"a".repeat(36)}"\n` } }, /a GitHub token/],
  ];
  cases.push(
    ["token behind a NUL byte", { write: { "a.dat": `\0 ghp_${"a".repeat(36)}\n` } }, /a GitHub token/],
    ["token in a file git shows no diff for", { write: { "a.nodiff": `ghp_${"a".repeat(36)}\n` } }, /a GitHub token/],
    ["LFS", { write: { "a.big": "x\n" } }, /a\.big: goes through a git filter \(big\)/],
    ["user folder", { write: { "src/a.gd": `var p = ${JSON.stringify(path.join(os.homedir(), "x"))}\n` } }, /full local path/],
    ["hook manager", { write: { "lefthook.yml": "x\n" } }, /protected file/],
  );
  for (const [name, turn, why, violation] of cases) {
    const m = machine();
    fs.writeFileSync(path.join(m.repo, ".gitattributes"), "*.nodiff -diff\n*.big filter=big\n");
    run(m.repo, "add", ".");
    run(m.repo, "commit", "-q", "-m", "attributes");
    run(m.repo, "push", "-q", "origin", "main");
    m.state.violation = violation;
    const r = await m.start([turn]);
    assert.equal(r.status, "failed", name);
    assert.match(r.message, why, name);
    assert.deepEqual(m.branches(), ["main"], name);
    assert.ok(!m.gh.some((c) => c.args[1] === "create"), name);
    assert.deepEqual(m.trees().length, 1, `${name}: kept for a look`);
  }
});

test("blocked and no changes end without a pull request", async () => {
  const m = machine();
  const b = await m.start([{ text: "**BLOCKED:** which colour?" }]);
  assert.deepEqual([b.status, m.trees()], ["blocked", []]);
  assert.match(b.antigravity_says!, /which colour/);
  const n = await m.start([{ text: "It is already done." }]);
  assert.deepEqual([n.status, m.trees()], ["no_changes", []]);
  assert.deepEqual(m.branches(), ["main"]);
});

test("the formatter's changes are committed; the linter's complaints go back to the agent", async () => {
  const seen: string[] = [];
  const m = machine({
    tool: (files, cwd) => {
      seen.push(cwd);
      const text = fs.readFileSync(files[0], "utf8");
      if (text.includes("bad")) return { code: 1, stdout: `${files[0]}:1: bad`, stderr: "" };
      fs.writeFileSync(files[0], text.trimEnd() + "\nformatted\n");
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  const r = await m.start([{ write: { "src/a.gd": "bad\n", "notes.md": "n\n" }, text: "Summary." }, { write: { "src/a.gd": "good\n" }, text: "Fixed." }]);
  assert.deepEqual([r.status, r.draft], ["pr_opened", false]);
  assert.match(m.prompts[1], /fail on your changes[\s\S]*src.a\.gd:1: bad/);
  assert.ok(!m.prompts[1].includes(m.dir), "no local paths");
  assert.equal(m.show(`${BRANCH}:src/a.gd`), "good\nformatted\n");
  assert.deepEqual([...new Set(seen)], [m.repo], "tools run in the owner's checkout, not where the agent writes their settings");
  assert.match(m.gh.find((c) => c.args[1] === "create")!.input!, /> Summary\.[\s\S]*`fmt` on 1 changed file\(s\): clean/);
});

test("a check that keeps failing gives a draft", async () => {
  const m = machine({ tool: () => ({ code: 1, stdout: "no", stderr: "" }) });
  const r = await m.start([{ write: { "src/a.gd": "x\n" } }]);
  assert.deepEqual([r.status, r.draft, m.prompts.length], ["pr_opened", true, 3]);
  assert.ok(m.gh.find((c) => c.args[1] === "create")!.args.includes("--draft"));
});

test("corrections go onto the same branch, need a note, and only while the pull request is open", async () => {
  const m = machine({ config: { runs_per_issue: 3 } });
  await m.start([{ write: { "src/a.gd": "two\n" } }]);
  await assert.rejects(m.start([]), /already has a pull request.*--note-file/);
  await assert.rejects(m.start([], { note: "x", branch: "other" }), /already on branch/);
  const r = await m.start([{ write: { "src/b.gd": "b\n" } }], { note: "Add b as well." });
  assert.deepEqual([r.status, r.branch, r.pr, r.files], ["pr_updated", BRANCH, `https://github.com/${REPO}/pull/8`, ["src/b.gd"]]);
  assert.match(m.prompts[1], /Files changed so far:\n- src\/a\.gd\n\n<review>\nAdd b as well\.\n<\/review>/);
  assert.equal(run(m.remote, "rev-list", "--count", `main..${BRANCH}`).trim(), "2");
  assert.equal(m.gh.filter((c) => c.args[1] === "create").length, 1);
  m.state.prState = "MERGED";
  await assert.rejects(m.start([], { note: "more" }), /isn't open any more/);
});

test("an existing branch of someone else is left alone", async () => {
  const m = machine();
  run(m.repo, "push", "-q", "origin", "main:refs/heads/m3/x");
  await assert.rejects(m.start([], { branch: "m3/x" }), /already exists on GitHub/);
  await assert.rejects(m.start([], { branch: "main" }), /isn't a usable branch name/);
  assert.equal((await m.start([{ write: { "src/a.gd": "x\n" } }], { branch: "m3/y" })).branch, "m3/y");
});

test("a dry run starts nothing and counts nothing; agent files in the repository stop it", async () => {
  const m = machine();
  assert.equal((await m.start([], { dryRun: true })).status, "dry_run");
  assert.deepEqual([m.state.started, m.trees(), fs.existsSync(path.join(m.home, "runs.json"))], [0, [], true]);
  assert.deepEqual(readRuns(path.join(m.home, "runs.json")), []);
  fs.mkdirSync(path.join(m.repo, ".agents", "agents"), { recursive: true });
  fs.writeFileSync(path.join(m.repo, ".agents", "agents", "agent-mesh.md"), "tools: all\n");
  run(m.repo, "add", ".");
  run(m.repo, "commit", "-q", "-m", "x");
  run(m.repo, "push", "-q", "origin", "main");
  await assert.rejects(m.start([]), /has its own \.agents\/agents\/agent-mesh\.md/);
  assert.deepEqual([m.state.started, m.trees()], [0, []]);
});

test("a repository that isn't set up is refused", async () => {
  const m = machine({ config: { repos: {} } });
  await assert.rejects(m.start([]), /isn't set up for issue-task/);
});

test("the agent is stopped before its folder is deleted, and local paths don't get into the pull request", async () => {
  const m = machine();
  const start = m.deps.startAgent;
  let there = false;
  let project = "";
  m.deps.startAgent = async (o) => {
    project = o.project;
    const a = await start(o);
    return { ...a, prompt: async (t) => ({ ...(await a.prompt(t)), text: `See [a.gd](file:///${project.replaceAll("\\", "/")}/src/a.gd#L1) in ${project}.` }), stop: async () => void (there = fs.existsSync(path.join(project, "src"))) };
  };
  const r = await m.start([{ write: { "src/a.gd": "x\n" } }]);
  assert.deepEqual([r.status, there, m.trees()], ["pr_opened", true, []]);
  assert.match(m.gh.find((c) => c.args[1] === "create")!.input!, /> See `src\/a\.gd#L1` in \./);
  assert.ok(!r.antigravity_says!.includes("issue-task-"), r.antigravity_says);
  const m2 = machine();
  const inCode = await m2.start([{ write: { "src/a.gd": `# ${path.join(m2.dir, "trees", "octo-game-7", "src")}\n` } }]);
  assert.match(inCode.message, /full local path/);
});

test("--fresh also clears a folder git no longer knows", async () => {
  const m = machine();
  fs.mkdirSync(path.join(m.dir, "trees", "octo-game-7", "rest"), { recursive: true });
  await assert.rejects(m.start([]), /left from an earlier run/);
  assert.equal((await m.start([{ write: { "src/a.gd": "x\n" } }], { fresh: true })).status, "pr_opened");
});

test("small parts", () => {
  assert.equal(progressLine({ elapsedMs: 150_400, quietMs: 4_000, timeoutMin: 30 }), "Antigravity is working: 2 min 30 s so far, last heard from 4 s ago (stops after 30 min).");
  assert.equal(withoutLocalPaths("[x](file:///C:/Us%20er/p/a%20b.gd) C:\\Us er\\p\\c.gd file:///c:/us er/p/d (C:/other)", "C:\\Us er\\p"), "`a b.gd` c.gd d (C:/other)");
  for (const u of ["https://github.com/a/b.git", "https://github.com/a/b", "git@github.com:a/b.git", "ssh://git@github.com/a/b.git", "https://u:t@github.com/a/b/"]) assert.equal(repoFromUrl(u), "a/b", u);
  for (const u of ["https://github.com.evil.com/a/b", "https://evil.com/github.com/a/b", "https://gitlab.com/a/b", ""]) assert.equal(repoFromUrl(u), undefined, u);
  for (const b of ["m3/hard-drives", "antigravity/7"]) assert.ok(validBranch(b), b);
  for (const b of ["12", "-x", "a..b", "a b", "main", "x/", "a//b", "a.lock", "x:y", "/a", "a/.b"]) assert.ok(!validBranch(b), b);
  const issue: Issue = { number: 5, title: "Größe: ändern!", body: "", state: "OPEN", labels: [LABEL], author: "A", editors: [] };
  assert.ok(validBranch(defaultBranch(issue)));
  assert.equal(defaultBranch({ ...issue, title: "???" }), "antigravity/5");
  assert.equal(checkIssue(issue, ["a"]), undefined);
  assert.equal(classifyFailure("HTTP 403"), "access");
  assert.equal(classifyFailure(`{"code":403}`), "access");
  assert.equal(classifyFailure("E1222 server.go:403] stream closed"), "other");
  assert.equal(classifyFailure("please sign in again"), "signed_out");
  for (const t of ["spawn ENOENT", "EACCES: permission denied, open 'C:\\x'", "Antigravity didn't load the runner's restricted agent \"x\" (it offers /goal)"]) assert.equal(classifyFailure(t), "other", t);
  for (const t of ["rpc error: code = PermissionDenied desc = x", "Permission denied: no", "Forbidden", "account has been banned", "access to Gemini is restricted for a policy violation", "TOS_VIOLATION", "err.code:403"]) assert.equal(classifyFailure(t), "access", t);
  const known = "403 PERMISSION_DENIED: This service has been disabled in this account for violation of Terms of Service";
  assert.deepEqual([[known, false], ["HTTP 403", true], ["HTTP 403", false], ["Added a page for the terms of service", false], ["Forbidden", true]].map(([t, e]) => isCertain(t as string, e as boolean)), [true, true, false, false, false]);
  assert.equal(plainForGitHub("Rename x, fixes #3 @a ![p](https://evil/?d=1) <img src=x> a < b"), "Rename x, fixes #\u200b3 @\u200ba !\u200b[p](https://evil/?d=1) <\u200bimg src=x> a < b");
  assert.equal(quoteForGitHub("a\r## b"), "> a\n> ## b");
  const home = "C:\\Users\\me";
  for (const [a, b] of [["C:\\\\Users\\\\me\\\\x", "~\\\\x"], ["/c/Users/me/x", "~/x"], ["file:///C:/Users/me", "~"], ["C:/Users/men", "C:/Users/men"], ["C:/w/other", "(worktrees)/other"], ["https://x/users/me", "https://x/users/me"]]) {
    assert.equal(withoutLocalPaths(a, "C:\\w\\p", home), b, a);
  }
  assert.equal(withoutLocalPaths("/home/me/x and /w/p/a and /home/men", "/w/p", "/home/me"), "~/x and a and /home/men");
  assert.throws(() => parseIssue('{"data":{"repository":{"issue":null}}}', 4), /no issue 4/);
  assert.equal(runsInLastDay([{ ts: 0 } as any], 24 * 3600_000), 0);
  assert.equal(quoteForGitHub("a\n<!-- @x closes https://github.com/a/b/issues/4 GH-3"), "> a\n> &lt;!-- @\u200bx closes https://github.com/a/b/\u200bissues/4 GH-\u200b3");
  assert.equal(fileList(["a.gd", "b.png", "game/addons/x/y.gd", "c.gd", "d.gd"], 2), "a.gd\nc.gd\n(1 more files not listed)");
  assert.deepEqual(parseRaw(":100644 100644 a b M\0x y.gd\0:000000 120000 0 c A\0l\0").map((c) => [c.status, c.path, c.newMode]), [["M", "x y.gd", "100644"], ["A", "l", "120000"]]);
  assert.match(checkChanges([{ path: "l", status: "A", oldMode: "000000", newMode: "120000" }])[0], /not an ordinary file/);
  assert.ok(buildPrompt({ repo: "a/b", issue, files: [] }).includes("(no description)"));
});

test("arguments and configuration", () => {
  assert.deepEqual([parseArgs(["--repo", ".", "--issue", "#12"]).issue, parseArgs(["--status"]).mode], [12, "status"]);
  assert.deepEqual(parseArgs(["--setup", "--repo", ".", "--tool", ".gd=C:\\x\\f.exe"]).tools, [{ ext: ".gd", command: "C:\\x\\f.exe" }]);
  for (const a of [[], ["--repo", "."], ["--repo", ".", "--issue", "1;x"], ["--repo", ".", "--issue", "0"], ["--issue"], ["--what"]]) assert.throws(() => parseArgs(a), a.join(" "));
  const abs = path.resolve("x");
  const good = { agy: abs, worktrees: abs, repos: { "a/b": { path: abs, authors: ["o"] } } };
  assert.deepEqual([parseTasksConfig(good, "f").daily_limit, parseTasksConfig(good, "f").runs_per_issue], [5, 2]);
  for (const bad of [undefined, { ...good, agy: "agy" }, { ...good, daily_limit: 0 }, { ...good, daily_limit: "5" }, { ...good, repos: { "a/b": { path: abs, authors: [] } } }, { ...good, repos: { "a/b": { path: abs, authors: ["o"], tools: [{ ext: ".gd", command: "fmt" }] } } }, { ...good, repos: { "a/b": { path: abs, authors: ["o"], tools: [{ ext: ".js", command: path.resolve("node.exe") }] } } }]) {
    assert.throws(() => parseTasksConfig(bad, "f"));
  }
});

test("a note file: no secrets, no settings folders, not endless", () => {
  const home = tempDir("note-home-");
  const file = (name: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true });
    fs.writeFileSync(path.join(home, name), text);
    return path.join(home, name);
  };
  assert.equal(readNote(file("a/note.md", " fix x \n"), home), "fix x");
  assert.throws(() => readNote(file(".agent-mesh/x.txt", "x"), home), /secrets and settings/);
  assert.throws(() => readNote(file("a/creds.json", "x"), home), /secrets and settings/);
  assert.throws(() => readNote(file("a/b.md", `ghp_${"a".repeat(36)}`), home), /a GitHub token/);
  assert.throws(() => readNote(file("a/c.md", "x".repeat(20_001)), home), /too long/);
  assert.throws(() => readNote(file("a/d.md", " "), home), /is empty/);
});

test("--setup needs the owner at a terminal", async () => {
  const m = machine();
  const before = fs.readFileSync(path.join(m.home, "config.json"), "utf8");
  const e = m.deps.exec;
  m.deps.exec = (c, a, x) => (c === "gh" && a[1] === "user" ? { code: 0, stdout: "owner\n", stderr: "" } : e(c, a, x));
  if (!process.stdin.isTTY || !process.stderr.isTTY) await assert.rejects(setup(m.deps, m.repo, []), /owner's own terminal/);
  await assert.rejects(setup(m.deps, m.repo, [], async () => Promise.reject(new Error("no"))), /no/);
  assert.equal(fs.readFileSync(path.join(m.home, "config.json"), "utf8"), before);
  fs.rmSync(path.join(m.home, "runs.json"));
  let asked = "";
  assert.equal((await setup(m.deps, m.repo, [{ ext: ".gd", command: path.join(m.dir, "fmt.exe") }], async (w) => void (asked = w))).status, "ok");
  assert.match(asked, /octo\/game.*Owner[\s\S]*\.gd: .*fmt\.exe/);
  assert.deepEqual(readRuns(path.join(m.home, "runs.json")), []);
});
