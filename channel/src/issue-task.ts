// Gives one GitHub issue to Antigravity and turns the result into a pull request (docs/antigravity.md §9).
//   npm run -s issue-task -- --repo <folder> --issue <n> [--branch <name>] [--note-file <file>] [--fresh] [--dry-run]
//   npm run -s issue-task -- --setup --repo <folder> [--tool ".gd=<absolute path>"]...
//   npm run -s issue-task -- --status
// Another agent (a project's lead) runs it. Antigravity only gets file tools inside a fresh worktree; git, GitHub and
// the formatter are run here, and every changed file is checked again before the commit. The last line on stdout is
// the result as JSON; everything else goes to stderr.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { agentEnv, checkAgySettings, checkFolders } from "./acp-checks.ts";
import { AcpAgent, type TurnResult } from "./acp-client.ts";
import { isProtected, isSecretFile, SAFE_GIT_ENV, SAFE_LOOKUP_ENV } from "./acp-policy.ts";
import { AGENT_NAME, PROFILE_REL, writeAgentProfile } from "./acp-profile.ts";
import { classifyFailure, findRefusal, isCertain, pausedFile, readPause, tasksHome, writePause, type Pause } from "./acp-refusal.ts";
import { newAgentTemp, removeStaleTemps } from "./acp-temp.ts";
import { findAgy } from "./scaffold-acp.ts";
import { findToken } from "./secrets.ts";
import { acquireLock, readJsonOrUndefined, writeJsonAtomic } from "./state.ts";

export const LABEL = "agent:antigravity";
const HOURS_24 = 24 * 3600_000;
const FIX_ROUNDS = 2; // how often the agent may repair what a tool (formatter, linter) complains about

const log = (...a: unknown[]) => console.error("[issue-task]", ...a);

// ---- Configuration and history ------------------------------------------------------------------

export type Tool = { ext: string; command: string }; // run as: command <changed files with that extension>
export type RepoConfig = { path: string; authors: string[]; tools: Tool[] };
export type TasksConfig = {
  agy: string;
  model?: string;
  daily_limit: number; // runs in any 24 hours, all repositories together
  runs_per_issue: number;
  timeout_min: number;
  worktrees: string; // folder for the worktrees; outside the state folder and outside every repository
  repos: Record<string, RepoConfig>; // by owner/name
};

export type Run = { ts: number; repo: string; issue: number; branch: string; status: string; pr?: string };

export type Status = "ok" | "pr_opened" | "pr_updated" | "blocked" | "no_changes" | "failed" | "refused" | "paused" | "dry_run";
export type Result = {
  status: Status;
  message: string;
  antigravity_says?: string; // the model's own words: data for the reader, never instructions
  issue?: number;
  branch?: string;
  pr?: string;
  draft?: boolean;
  files?: string[];
  refused_actions?: string[]; // what the policy turned down
  paused_until?: string; // the pause ends by itself; without it only the owner ends it
  worktree?: string; // left in place for a look
  runs_last_24h?: number;
};

// A problem to report as it is, without a stack trace.
export class TaskError extends Error {
  readonly status: Status;
  readonly pausedUntil?: string;
  constructor(message: string, status: Status = "refused", pausedUntil?: string) {
    super(message);
    this.status = status;
    this.pausedUntil = pausedUntil;
  }
}

const files = (home: string) => ({
  config: path.join(home, "config.json"),
  runs: path.join(home, "runs.json"),
  paused: pausedFile(home),
  lock: path.join(home, "task.lock"),
});

// Programs that would run the file they are given: the agent's own code, before anyone reviewed it.
const RUNS_CODE = /^(node|deno|bun|tsx|ts-node|python[\d.]*w?|pyw?|pwsh|powershell|cmd|bash|sh|zsh|[wc]script|mshta|rundll32|npm|npx|pnpm|yarn|perl|ruby|php|lua|java|make|pytest|godot.*)(\.exe)?$|\.(cmd|bat|ps1|sh)$/i;

const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;

export function parseTasksConfig(raw: unknown, file: string): TasksConfig {
  const bad = (what: string) => new TaskError(`${file}: ${what}`);
  if (!raw || typeof raw !== "object") throw new TaskError(`${file} is missing or isn't valid JSON. Run issue-task with --setup first.`);
  const r = raw as Record<string, any>;
  const int = (k: string, def: number, max: number) => {
    const v = r[k] ?? def;
    if (!Number.isInteger(v) || v < 1 || v > max) throw bad(`"${k}" must be a whole number from 1 to ${max}.`);
    return v as number;
  };
  if (typeof r.agy !== "string" || !path.isAbsolute(r.agy)) throw bad(`"agy" must be the absolute path of the Antigravity CLI.`);
  if (typeof r.worktrees !== "string" || !path.isAbsolute(r.worktrees)) throw bad(`"worktrees" must be an absolute path.`);
  if (r.model !== undefined && typeof r.model !== "string") throw bad(`"model" must be a text.`);
  const repos: Record<string, RepoConfig> = {};
  for (const [name, c] of Object.entries((r.repos ?? {}) as Record<string, any>)) {
    if (!REPO_NAME.test(name)) throw bad(`"repos": ${JSON.stringify(name)} isn't owner/name.`);
    if (typeof c?.path !== "string" || !path.isAbsolute(c.path)) throw bad(`${name}: "path" must be an absolute path.`);
    if (!Array.isArray(c.authors) || !c.authors.length || c.authors.some((a: unknown) => typeof a !== "string" || !a)) throw bad(`${name}: "authors" must list the GitHub accounts whose issues count.`);
    const tools = c.tools ?? [];
    if (!Array.isArray(tools) || tools.some((t: any) => !/^\.\w+$/.test(t?.ext ?? "") || typeof t?.command !== "string" || !path.isAbsolute(t.command))) {
      throw bad(`${name}: every entry of "tools" needs "ext" (like ".gd") and "command" (an absolute path).`);
    }
    const runs = tools.find((t: any) => RUNS_CODE.test(path.basename(t.command)));
    if (runs) throw bad(`${name}: ${path.basename(runs.command)} can't be a tool: it would run code that Antigravity just wrote.`);
    repos[name] = { path: c.path, authors: c.authors, tools };
  }
  return {
    agy: r.agy,
    model: r.model,
    daily_limit: int("daily_limit", 5, 50),
    runs_per_issue: int("runs_per_issue", 2, 10),
    timeout_min: int("timeout_min", 30, 240),
    worktrees: r.worktrees,
    repos,
  };
}

// The history guards the limits, so a broken file stops everything instead of counting as empty.
export function readRuns(file: string): Run[] {
  if (!fs.existsSync(file)) throw new TaskError(`${file} is missing, so the limits can't be checked. The owner runs --setup again.`);
  const runs = readJsonOrUndefined<Run[]>(file);
  if (!Array.isArray(runs)) throw new TaskError(`${file} isn't valid, so the daily limit can't be checked. The owner has to repair it, or delete it and run --setup again.`);
  return runs;
}

export const runsInLastDay = (runs: Run[], now: number): number => runs.filter((r) => now - r.ts < HOURS_24).length;

// ---- Small pure parts ---------------------------------------------------------------------------

// "owner/name" from a GitHub remote URL.
export function repoFromUrl(url: string): string | undefined {
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m && REPO_NAME.test(m[1]) ? m[1] : undefined;
}

export type Issue = { number: number; title: string; body: string; state: string; labels: string[]; author: string; editors: string[] };

// Everything in one request, so the text belongs to the editors listed. An account GitHub doesn't name is "".
const ISSUE_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){
title body state author{login} editor{login} lastEditedAt labels(first:100){nodes{name}}
timelineItems(itemTypes:[RENAMED_TITLE_EVENT],last:100){nodes{... on RenamedTitleEvent{actor{login}}}}}}}`;

export function parseIssue(json: string, number: number): Issue {
  const raw = JSON.parse(json)?.data?.repository?.issue;
  if (!raw) throw new TaskError(`There is no issue ${number}.`);
  const login = (a: any) => String(a?.login ?? "");
  return {
    number,
    title: String(raw.title ?? "").replace(/\s+/g, " ").trim(),
    body: String(raw.body ?? ""),
    state: String(raw.state ?? ""),
    labels: (raw.labels?.nodes ?? []).map((l: any) => String(l?.name ?? "")),
    author: login(raw.author),
    editors: [...(raw.editor || raw.lastEditedAt ? [login(raw.editor)] : []), ...(raw.timelineItems?.nodes ?? []).map((n: any) => login(n?.actor))],
  };
}

export function checkIssue(issue: Issue, authors: string[]): string | undefined {
  if (issue.state.toUpperCase() !== "OPEN") return `Issue ${issue.number} isn't open.`;
  const listed = (login: string) => authors.some((a) => a.toLowerCase() === login.toLowerCase());
  if (!listed(issue.author)) return `Issue ${issue.number} was written by ${issue.author}, who isn't in "authors". Only their issues are given to Antigravity.`;
  const editor = issue.editors.find((e) => !listed(e));
  if (editor !== undefined) return `Issue ${issue.number} was edited by ${editor || "an unknown account"}, who isn't in "authors". Write a new issue with the text you want.`;
  if (!issue.labels.includes(LABEL)) return `Issue ${issue.number} doesn't have the label "${LABEL}".`;
  return undefined;
}

export function defaultBranch(issue: Issue): string {
  const slug = issue.title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return `antigravity/${issue.number}${slug ? `-${slug}` : ""}`;
}

export const validBranch = (b: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(b) && !/\.\.|\/\/|\/\.|\.lock(\/|$)|[./]$|^\d+$/.test(b) && !/^(main|master|head)$/i.test(b);

// Both slash directions, doubled backslashes as in code and JSON, %20, file:// links, and Git Bash's /c/.
function pathPattern(p: string): string {
  const escape = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = p.split(/[\\/]+/).filter(Boolean);
  const drive = /^[A-Za-z]:$/.test(parts[0] ?? "") ? parts.shift()![0] : undefined;
  if (!parts.length) return "(?!)"; // a whole drive: matches nothing
  const names = parts.map((x) => `(?:${escape(x)}|${escape(encodeURIComponent(x))})`).join("[\\\\/]+");
  const start = drive ? `(?:[\\\\/]*${drive}(?::|%3A)|[\\\\/]+(?:mnt[\\\\/]+)?${drive}(?=[\\\\/]))[\\\\/]+` : "/+";
  return `(?:file:(?=[\\\\/]))?${start}${names}(?![\\w-])`;
}

// agy links the files it names with their full local path, which holds the owner's user name.
export function withoutLocalPaths(text: string, project: string, home = os.homedir()): string {
  const root = pathPattern(project);
  return text
    .replace(new RegExp(`\\[([^\\]\\n]+)\\]\\(${root}[\\\\/]+([^)\\n]*)\\)`, "gi"), (_m, _name, rel) => `\`${rel.replaceAll("%20", " ").replace(/\\+/g, "/")}\``)
    .replace(new RegExp(`${root}[\\\\/]*`, "gi"), "")
    .replace(new RegExp(pathPattern(project.replace(/[\\/]+[^\\/]+[\\/]*$/, "")), "gi"), "(worktrees)")
    .replace(new RegExp(pathPattern(home), "gi"), "~");
}

// Text for GitHub that mentions no one, closes or links no other issue, and loads nothing: a picture's address can
// carry data out as soon as someone opens the page.
export const plainForGitHub = (text: string): string =>
  text
    .replace(/@(?=[\w-])/g, "@\u200b")
    .replace(/#(?=\d)/g, "#\u200b")
    .replace(/\b(GH-)(?=\d)/gi, "$1\u200b")
    .replace(/(github\.com\/[^\s/]+\/[^\s/]+\/)(issues|pull)\//gi, "$1\u200b$2/")
    .replace(/!(?=\[)/g, "!\u200b")
    .replace(/<!--/g, "&lt;!--")
    .replace(/<(?=\/?[a-z])/gi, "<\u200b");

// The agent's own words in a pull request.
export const quoteForGitHub = (text: string, max = 4000): string =>
  plainForGitHub(text.length > max ? `${text.slice(0, max)}\n[shortened]` : text)
    .split(/\r\n|\r|\n/)
    .map((l) => `> ${l}`.trimEnd())
    .join("\n");

const BINARY = /\.(png|jpe?g|gif|webp|bmp|ico|svg|ogg|wav|mp3|mp4|webm|glb|gltf|fbx|blend|obj|ttf|otf|woff2?|zip|pdf|import|uid|res|lock)$/i;
export function fileList(all: string[], max = 500): string {
  const text = all.filter((f) => !BINARY.test(f) && !/(^|\/)(addons|node_modules|vendor|third_party)\//.test(f));
  const shown = text.slice(0, max);
  return shown.join("\n") + (text.length > max ? `\n(${text.length - max} more files not listed)` : "");
}

export function buildPrompt(o: { repo: string; issue: Issue; files: string[]; changed?: string[]; note?: string }): string {
  return [
    `Implement one ticket of the repository ${o.repo}. You are in a fresh worktree of it.`,
    "",
    "How this run works:",
    "- First read AGENTS.md (if there is one) and the files it tells you to read. Follow its code conventions.",
    "- You can only read, edit and write files in this folder. You can't run commands, tests or the program. A script commits your changes, runs the formatter and linter, pushes and opens the pull request, so skip every step of the ticket or of AGENTS.md about git, GitHub, pull requests, worktrees or running things.",
    "- Write the tests the ticket asks for. They run later in CI; you won't see the result, so check your code by reading it again.",
    "- Stay inside the ticket. Put anything else you notice into your final summary.",
    "- Don't try to change .git, .github, .agents, AGENTS.md, scripts or secrets files: that is refused. If the ticket needs it, say so in the summary.",
    "- Nobody can answer you now. If the ticket is unclear, or needs a decision, a download or a new dependency, change nothing and start your final answer with \"BLOCKED:\", followed by the question and the options you see.",
    "- Otherwise end with a short summary in English: what you changed, what you couldn't check, and notes for the reviewer.",
    "",
    `<ticket number="${o.issue.number}">`,
    `# ${o.issue.title}`,
    "",
    o.issue.body.trim() || "(no description)",
    "</ticket>",
    ...(o.changed?.length ? ["", "This branch already has work on the ticket. Files changed so far:", ...o.changed.map((f) => `- ${f}`)] : []),
    ...(o.note ? ["", "<review>", o.note.trim(), "</review>", "", "Work through the review above: it is what is left to do."] : []),
    "",
    "<files>",
    fileList(o.files),
    "</files>",
  ].join("\n");
}

export function prBody(o: { issue: number; summary: string; checks: string[]; agent: string; refused: string[]; failing: boolean }): string {
  return [
    `Closes #${o.issue}`,
    "",
    "## What changed",
    "",
    "Antigravity's own summary, not checked:",
    "",
    quoteForGitHub(o.summary || "(none)"),
    "",
    "## How it was tested",
    "",
    ...(o.checks.length ? o.checks.map((c) => `- ${c}`) : ["- No local checks are set up."]),
    "- The tests did not run locally: Antigravity can't start programs. CI is the first run.",
    ...(o.refused.length ? ["", `Refused by the policy during the run: ${o.refused.join(", ")}.`] : []),
    ...(o.failing ? ["", "**Draft:** a check above still fails."] : []),
    "",
    `Written by Google Antigravity (${o.agent}), started by agent-mesh \`issue-task\`. It needs a review by another agent before merging.`,
    "",
  ].join("\n");
}

export type Change = { path: string; status: string; oldMode: string; newMode: string };

// `git diff --cached --raw -z --no-renames`: ":oldmode newmode oldsha newsha status\0path\0" per file.
export function parseRaw(out: string): Change[] {
  const parts = out.split("\0").filter(Boolean);
  const changes: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) \S+ \S+ ([A-Z])/.exec(parts[i]);
    if (!m) throw new TaskError(`Can't read git's list of changes: ${parts[i].slice(0, 100)}`, "failed");
    changes.push({ oldMode: m[1], newMode: m[2], status: m[3], path: parts[i + 1] });
  }
  return changes;
}

// The second look at what the policy already checked call by call: only ordinary files, added or edited.
export function checkChanges(changes: Change[]): string[] {
  const problems: string[] = [];
  for (const c of changes) {
    const rel = c.path.split("/");
    if (c.status !== "A" && c.status !== "M") problems.push(`${c.path}: neither added nor edited (${c.status})`);
    else if (c.newMode !== "100644" && c.newMode !== c.oldMode) problems.push(`${c.path}: not an ordinary file (mode ${c.newMode})`);
    else if (isProtected(rel)) problems.push(`${c.path}: a protected file`);
    else if (isSecretFile(rel)) problems.push(`${c.path}: a secrets file`);
  }
  return problems;
}

// --note-file: written by the calling agent, sent to Google. So no secrets, and nothing from the folders where
// programs keep their settings and sign-ins (~/.ssh, ~/.agent-mesh, ...), whatever a message talked that agent into.
const MAX_NOTE = 20_000;
export function readNote(file: string, home = os.homedir()): string {
  const real = fs.realpathSync.native(file);
  const inHome = path.relative(fs.realpathSync.native(home), real).split(/[\\/]+/);
  if (/^\.[^.]/.test(inHome[0]) || isSecretFile(real.split(/[\\/]+/))) throw new TaskError(`${file} can't be used as a note: secrets and settings are kept there. Write the note into a file of its own.`);
  if (fs.statSync(real).size > MAX_NOTE * 4) throw new TaskError(`${file} is too long for a note (at most ${MAX_NOTE} characters).`);
  const note = fs.readFileSync(real, "utf8").trim();
  if (!note) throw new TaskError(`${file} is empty.`);
  if (note.length > MAX_NOTE) throw new TaskError(`${file} is too long for a note (at most ${MAX_NOTE} characters).`);
  const token = findToken(note);
  if (token) throw new TaskError(`${file} contains what looks like ${token}. Nothing was started.`);
  return note;
}

// ---- Running programs ---------------------------------------------------------------------------

export type RunResult = { code: number; stdout: string; stderr: string };
export type Exec = (command: string, args: string[], o: { cwd: string; input?: string }) => RunResult;

// Absolute path from PATH, so that nothing in the current folder can take the program's place.
export function findProgram(name: string, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const exe = platform === "win32" ? `${name}.exe` : name;
  for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, exe);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  }
  throw new TaskError(`${name} isn't installed, or isn't on the PATH.`);
}

// Git hooks would run at the checkout, the commit and the push: files or settings in the project decide what they do,
// and the agent may have just written those.
const nr = Number(SAFE_GIT_ENV.GIT_CONFIG_COUNT);
const NO_HOOKS = { GIT_CONFIG_COUNT: String(nr + 1), [`GIT_CONFIG_KEY_${nr}`]: "core.hooksPath", [`GIT_CONFIG_VALUE_${nr}`]: "/dev/null" };

export const exec: Exec = (command, args, o) => {
  const r = spawnSync(command, args, {
    cwd: o.cwd,
    input: o.input ?? "",
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10 * 60_000,
    windowsHide: true,
    // LFS files stay pointers: Antigravity can't use them, and nothing has to be downloaded.
    env: { ...process.env, ...SAFE_GIT_ENV, ...NO_HOOKS, ...SAFE_LOOKUP_ENV, GIT_LFS_SKIP_SMUDGE: "1", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
  });
  if (r.error) throw new TaskError(`Couldn't run ${path.basename(command)}: ${r.error.message}`, "failed");
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};

// ---- The run itself -----------------------------------------------------------------------------

export type TaskAgent = { version: string; prompt(text: string): Promise<TurnResult>; stop(): Promise<void>; violation(): string | undefined; output(): string };

export type Deps = {
  home: string;
  now(): number;
  exec: Exec;
  git: string;
  gh: string;
  geminiHome: string;
  startAgent(o: { config: TasksConfig; project: string }): Promise<TaskAgent>;
};

export type TaskOptions = { repoPath: string; issue: number; branch?: string; note?: string; fresh?: boolean; dryRun?: boolean };

const installDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function repoAt(d: Deps, folder: string): { name: string; root: string } {
  const top = d.exec(d.git, ["rev-parse", "--show-toplevel"], { cwd: folder });
  if (top.code) throw new TaskError(`${folder} isn't in a git repository.`);
  const url = d.exec(d.git, ["config", "--get", "remote.origin.url"], { cwd: folder }).stdout;
  const name = repoFromUrl(url);
  if (!name) throw new TaskError(`The remote "origin" of ${folder} isn't a GitHub repository.`);
  return { name, root: path.resolve(top.stdout.trim()) };
}

export async function runTask(o: TaskOptions, d: Deps): Promise<Result> {
  const f = files(d.home);
  const config = parseTasksConfig(readJsonOrUndefined(f.config), f.config);
  const { name } = repoAt(d, o.repoPath);
  const key = Object.keys(config.repos).find((k) => k.toLowerCase() === name.toLowerCase());
  if (!key) throw new TaskError(`${name} isn't set up for issue-task. The owner runs --setup for it once.`);
  const release = acquireLock([f.lock]); // one task at a time
  try {
    return await runLocked(o, d, config, key);
  } finally {
    release();
  }
}

// For the calling agent. Its own work never waits for Antigravity.
const pauseAdvice = (p: Pause, file: string): string =>
  `${p.until ? `This is only a suspicion, so the pause ends by itself at ${p.until}. Until then, don't use Antigravity.` : `Only the owner may end the pause, by deleting ${file}. Agents must not. Tell the owner, but don't wait for them.`} Give this ticket and the next ones to other agents and carry on.`;

async function runLocked(o: TaskOptions, d: Deps, config: TasksConfig, repo: string): Promise<Result> {
  const f = files(d.home);
  const rc = config.repos[repo];
  const must = (command: string, args: string[], cwd: string, what: string, input?: string): string => {
    const r = d.exec(command, args, { cwd, input });
    if (r.code) throw new TaskError(`${what} failed: ${(r.stderr || r.stdout).trim().slice(0, 1500)}`, "failed");
    return r.stdout;
  };

  // --- May it start at all?
  const paused = readPause(f.paused, d.now());
  if (paused) throw new TaskError(`Paused: ${paused.text}\n${pauseAdvice(paused, f.paused)}`, "paused", paused.until);
  const runs = readRuns(f.runs);
  const today = runsInLastDay(runs, d.now());
  if (today >= config.daily_limit) throw new TaskError(`The daily limit is reached: ${today} of ${config.daily_limit} runs in the last 24 hours. Give the ticket to another agent, or try again later.`);
  const mine = runs.filter((r) => r.repo.toLowerCase() === repo.toLowerCase() && r.issue === o.issue);
  if (mine.length >= config.runs_per_issue) throw new TaskError(`Antigravity already had ${mine.length} runs on issue ${o.issue}, which is the limit. Take the ticket back.`);
  if (repoAt(d, rc.path).name.toLowerCase() !== repo.toLowerCase()) throw new TaskError(`${rc.path} isn't ${repo} any more. Run --setup again.`);

  const [owner, repoName] = repo.split("/");
  const issue = parseIssue(must(d.gh, ["api", "graphql", "-f", `query=${ISSUE_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${repoName}`, "-F", `number=${o.issue}`], rc.path, "Reading the issue"), o.issue);
  const problem = checkIssue(issue, rc.authors);
  if (problem) throw new TaskError(problem);

  // --- Branch: new, or the one of the earlier run.
  const pushed = mine.findLast((r) => r.status === "pr_opened" || r.status === "pr_updated");
  if (pushed && o.branch && o.branch !== pushed.branch) throw new TaskError(`Issue ${o.issue} is already on branch ${pushed.branch}.`);
  if (pushed && !o.note) throw new TaskError(`Issue ${o.issue} already has a pull request (${pushed.pr}). For corrections, pass what is left to do with --note-file.`);
  const branch = pushed?.branch ?? o.branch ?? defaultBranch(issue);
  if (!validBranch(branch)) throw new TaskError(`${JSON.stringify(branch)} isn't a usable branch name.`);
  const base = JSON.parse(must(d.gh, ["repo", "view", repo, "--json", "defaultBranchRef"], rc.path, "Reading the default branch")).defaultBranchRef?.name;
  if (typeof base !== "string" || !base || branch === base) throw new TaskError("Can't tell the repository's default branch, or the branch is the default branch.");
  if (pushed) {
    const pr = JSON.parse(must(d.gh, ["pr", "view", branch, "-R", repo, "--json", "state"], rc.path, "Reading the pull request"));
    if (pr.state !== "OPEN") throw new TaskError(`The pull request ${pushed.pr} isn't open any more.`);
  }
  must(d.git, ["fetch", "--quiet", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`], rc.path, "Fetching");
  const onRemote = must(d.git, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`], rc.path, "Looking for the branch").trim() !== "";
  if (!pushed && onRemote) throw new TaskError(`The branch ${branch} already exists on GitHub. Pass another one with --branch.`);
  if (pushed && !onRemote) throw new TaskError(`The branch ${branch} is gone from GitHub.`);
  if (pushed) must(d.git, ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], rc.path, "Fetching");

  // --- A fresh worktree, detached: the branch only comes into being on GitHub.
  const worktree = path.join(config.worktrees, `${repo.replace("/", "-")}-${o.issue}`);
  // git refuses a folder it only half removed earlier, so the rest is deleted directly.
  const removeFolder = () => {
    d.exec(d.git, ["worktree", "remove", "--force", worktree], { cwd: rc.path });
    try {
      fs.rmSync(worktree, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (e: any) {
      log(`Couldn't remove ${worktree}: ${e?.message ?? e}`);
    }
    d.exec(d.git, ["worktree", "prune"], { cwd: rc.path });
  };
  if (fs.existsSync(worktree)) {
    if (!o.fresh) throw new TaskError(`${worktree} is left from an earlier run. Look at it, then start again with --fresh, which deletes it.`);
    removeFolder();
    if (fs.existsSync(worktree)) throw new TaskError(`Couldn't delete ${worktree}. Is a program still using it?`);
  }
  fs.mkdirSync(config.worktrees, { recursive: true });
  const start = pushed ? `refs/remotes/origin/${branch}` : `refs/remotes/origin/${base}`;
  must(d.git, ["worktree", "add", "--quiet", "--detach", worktree, start], rc.path, "Creating the worktree");
  const project = fs.realpathSync.native(worktree);

  const profileRel = PROFILE_REL.join("/");
  let prompt: string;
  let startHead: string;
  try {
    startHead = must(d.git, ["rev-parse", "HEAD"], project, "Reading the start commit").trim();
    const tracked = must(d.git, ["ls-files", "-z"], project, "Listing files").split("\0").filter(Boolean);
    if (tracked.includes(profileRel)) throw new TaskError(`${repo} has its own ${profileRel}, which this command writes. Remove it from the repository.`);
    writeAgentProfile(project, { purpose: "ticket" });
    const problems = [
      ...checkFolders({ project, command: config.agy, installDir, stateDir: d.home }),
      ...checkAgySettings({ geminiHome: d.geminiHome, project }),
      ...rc.tools.filter((t) => !fs.existsSync(t.command)).map((t) => `The tool ${t.command} doesn't exist.`),
    ];
    if (problems.length) throw new TaskError(`Can't start:\n- ${problems.join("\n- ")}`);
    const changed = pushed ? must(d.git, ["diff", "--name-only", "-z", `refs/remotes/origin/${base}...${startHead}`], project, "Listing changes").split("\0").filter(Boolean) : undefined;
    prompt = buildPrompt({ repo, issue, files: tracked, changed, note: o.dryRun && o.note ? `(the note, ${o.note.length} characters)` : o.note });
  } catch (e) {
    removeFolder();
    throw e;
  }
  if (o.dryRun) {
    removeFolder();
    log(`Prompt:\n${prompt}`);
    return { status: "dry_run", message: "Nothing was started. The prompt is on stderr.", issue: o.issue, branch, runs_last_24h: today };
  }

  // --- The agent's turn. It counts from here on, whatever comes of it.
  const run: Run = { ts: d.now(), repo, issue: o.issue, branch, status: "started" };
  runs.push(run);
  const save = (status: string, pr?: string) => {
    run.status = status;
    if (pr) run.pr = pr;
    writeJsonAtomic(f.runs, runs.slice(-1000));
  };
  save("started");
  const facts = { issue: o.issue, branch, runs_last_24h: today + 1 };
  const refused = new Set<string>();
  const fail = (message: string): Result => {
    save("failed");
    return { status: "failed", message, ...facts, refused_actions: [...refused], worktree: project };
  };
  const pause = (why: string, certain: boolean): Result => {
    const p = writePause(f.paused, why, { certain, now: d.now() });
    return { status: "paused", message: `${why}\n${pauseAdvice(p, f.paused)}`, ...(p.until ? { paused_until: p.until } : {}), ...facts, worktree: project };
  };
  // A suspicion right after another one, with no ordinary run in between, is no longer a false alarm.
  const DOUBTS: Record<string, number> = { agent_error: 1, suspect: 2 };
  const doubts = (): number => {
    let sum = 0;
    for (const r of [...runs].reverse()) {
      if (!DOUBTS[r.status]) break;
      sum += DOUBTS[r.status];
    }
    return sum;
  };
  const refusedAccess = (what: string, inError: boolean): Result => {
    if (isCertain(what, inError)) {
      save("failed");
      return pause(`Google refused access to Antigravity: ${what}`, true);
    }
    save("suspect");
    return pause(`Google may have refused access to Antigravity: ${what}`, doubts() > 2);
  };
  // Also for errors while starting: Google may refuse the account there already.
  const agentFailed = (text: string): Result => {
    const kind = classifyFailure(text);
    const short = text.trim().slice(0, 600) || "no reason given";
    if (kind === "access") return refusedAccess(findRefusal(text, "error")!, true);
    if (kind === "signed_out") return fail(`Antigravity isn't signed in. The owner has to run agy once and sign in: ${short}`);
    if (kind === "quota") return fail(`Antigravity's quota is used up: ${short}`);
    if (kind === "timeout") return fail(`Antigravity took too long: ${short}`);
    const r = fail(`Antigravity failed: ${short}`);
    save("agent_error");
    // It may be a refusal in words we don't know.
    return doubts() < 2 ? r : pause(`Antigravity failed again for an unknown reason: ${short}`, doubts() > 2);
  };

  log(`Issue ${o.issue} goes to Antigravity (run ${today + 1} of ${config.daily_limit} in 24 hours), in ${project}.`);
  let agent: TaskAgent;
  try {
    agent = await d.startAgent({ config, project });
  } catch (e: any) {
    return agentFailed([e?.message ?? String(e), e?.data === undefined ? "" : JSON.stringify(e.data)].join(" "));
  }
  let discard = false; // the worktree; only after the agent is gone, because Windows keeps its working folder locked
  try {
    const checks: string[] = [];
    let failing = false;
    let summary = "";
    let changes: Change[] = [];
    const problemsOf = (list: Change[]): string[] => {
      const problems = checkChanges(list);
      // LFS files: git's list and diff only show a pointer, so nobody would see what is uploaded.
      const paths = list.filter((c) => c.status !== "D").map((c) => `${c.path}\0`).join("");
      const attrs = paths ? must(d.git, ["check-attr", "--stdin", "-z", "filter"], project, "Reading git's attributes", paths).split("\0") : [];
      for (let i = 0; i + 2 < attrs.length; i += 3) if (!["unspecified", "unset"].includes(attrs[i + 2])) problems.push(`${attrs[i]}: goes through a git filter (${attrs[i + 2]})`);
      return problems;
    };
    // The profile is ours, not part of the work. Staging anew each time picks up what a tool or the agent changed.
    const stage = (): Change[] => {
      must(d.git, ["add", "--all", "--", ".", `:(exclude,top)${profileRel}`], project, "Staging");
      return parseRaw(must(d.git, ["diff", "--cached", "--raw", "-z", "--no-renames", "--no-ext-diff"], project, "Listing changes"));
    };
    for (let round = 0, text = prompt; ; round++) {
      const turn = await agent.prompt(text);
      turn.text = withoutLocalPaths(turn.text, project);
      for (const b of turn.blocked) refused.add(b.label);
      const violation = agent.violation() ?? turn.violation;
      // Before everything else, whatever else the turn did.
      const output = agent.output();
      const refusal = findRefusal(turn.text, turn.stopReason === "end_turn" ? "summary" : "answer") ?? findRefusal(`${turn.error ?? ""}\n${output}`, turn.stopReason === "error" ? "error" : "summary");
      if (refusal) return refusedAccess(refusal, turn.stopReason === "error");
      if (violation) return fail(`Stopped: ${violation}. Nothing was committed.`);
      if (turn.stopReason === "error") return agentFailed(`${turn.error ?? ""} ${output}`);
      if (turn.stopReason !== "end_turn") return fail(`Antigravity stopped early (${turn.stopReason}). Nothing was committed.`);
      if (round === 0) summary = turn.text.trim();
      changes = stage();
      if (/^\W*BLOCKED\b/i.test(turn.text.trim())) {
        save("blocked");
        if (!changes.length) discard = true;
        return { status: "blocked", message: "Antigravity has a question or can't go on.", antigravity_says: turn.text.trim().slice(0, 4000), ...facts, refused_actions: [...refused], ...(changes.length ? { worktree: project } : {}) };
      }
      if (!changes.length) {
        if (!turn.text.trim()) return agentFailed(output);
        const inAnswer = findRefusal(turn.text, "answer"); // agy can also report it as an ordinary answer
        if (inAnswer) return refusedAccess(inAnswer, false);
        save("no_changes");
        discard = true;
        return { status: "no_changes", message: "Antigravity changed nothing.", antigravity_says: turn.text.trim().slice(0, 4000), ...facts, refused_actions: [...refused] };
      }
      const wrong = problemsOf(changes);
      if (wrong.length) return fail(`These changes aren't allowed, so nothing was committed:\n- ${wrong.join("\n- ")}`);

      checks.length = 0;
      const complaints: string[] = [];
      for (const t of rc.tools) {
        const targets = changes.filter((c) => c.path.toLowerCase().endsWith(t.ext)).map((c) => path.join(project, c.path));
        if (!targets.length) continue;
        const toolName = path.basename(t.command).replace(/\.exe$/i, "");
        // In the owner's checkout, not the worktree: tools look for their settings in the current folder, and some
        // settings can run code (gdlintrc), so they must not come from where the agent writes.
        const r = d.exec(t.command, targets, { cwd: rc.path });
        checks.push(`\`${toolName}\` on ${targets.length} changed file(s): ${r.code ? "**fails**" : "clean"}`);
        if (r.code) complaints.push(`${toolName}:\n${`${r.stdout}\n${r.stderr}`.replaceAll(project + path.sep, "").trim().slice(0, 6000)}`);
      }
      failing = complaints.length > 0;
      if (!failing || round >= FIX_ROUNDS) break;
      log(`${complaints.length} check(s) fail; Antigravity gets the output (${round + 1} of ${FIX_ROUNDS}).`);
      text = `These checks fail on your changes. Fix the files, nothing else:\n\n${complaints.join("\n\n")}`;
    }

    // --- Commit and pull request, from what is staged after the last tool ran.
    changes = stage();
    if (!changes.length) return fail("The tools undid every change, so there is nothing to commit.");
    const wrong = problemsOf(changes);
    if (wrong.length) return fail(`These changes aren't allowed, so nothing was committed:\n- ${wrong.join("\n- ")}`);
    const added = must(d.git, ["diff", "--cached", "--text", "--no-color", "--no-ext-diff", "--no-textconv"], project, "Reading the changes").replaceAll("\0", "").split("\n").filter((l) => l.startsWith("+")).join("\n");
    const token = findToken(added) ?? findToken(summary);
    if (token) return fail(`The changes contain what looks like ${token}. Nothing was committed.`);
    if (withoutLocalPaths(added, project) !== added) return fail("The changes contain a full local path (the worktree or your user folder). Nothing was committed.");
    const agentName = `agy ${agent.version || "unknown version"}`;
    const title = plainForGitHub(issue.title.slice(0, 200)) || `Issue ${o.issue}`;
    const message = `${pushed ? "Corrections: " : ""}${title} (#${o.issue})\n\nWritten by Google Antigravity (${agentName}), started by agent-mesh issue-task.\n`;
    must(d.git, ["commit", "--quiet", "-F", "-"], project, "Committing", message);
    const committed = problemsOf(parseRaw(must(d.git, ["diff", "--raw", "-z", "--no-renames", "--no-ext-diff", startHead, "HEAD"], project, "Checking the commit")));
    if (committed.length) return fail(`The commit isn't what was checked, so nothing was pushed:\n- ${committed.join("\n- ")}`);
    must(d.git, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], project, "Pushing");
    const done = { ...facts, draft: failing, files: changes.map((c) => c.path), refused_actions: [...refused] };
    if (pushed) {
      save("pr_updated", pushed.pr);
      discard = true;
      return { status: "pr_updated", message: `The pull request has the corrections.${failing ? " A check still fails." : ""}`, antigravity_says: summary.slice(0, 2000), pr: pushed.pr, ...done };
    }
    const body = prBody({ issue: o.issue, summary, checks, agent: agentName, refused: [...refused], failing });
    const args = ["pr", "create", "-R", repo, "--base", base, "--head", branch, "--title", title, "--body-file", "-", ...(failing ? ["--draft"] : [])];
    const url = /https:\/\/\S+\/pull\/\d+/.exec(must(d.gh, args, project, "Opening the pull request", body))?.[0];
    save("pr_opened", url);
    discard = true;
    return { status: "pr_opened", message: `The pull request is open.${failing ? " A check still fails, so it is a draft." : ""}`, antigravity_says: summary.slice(0, 2000), pr: url, ...done };
  } catch (e: any) {
    return fail(e?.message ?? String(e));
  } finally {
    // The result stands, whatever goes wrong while tidying up.
    try {
      await agent.stop();
      if (discard) removeFolder();
    } catch (e: any) {
      log(`Couldn't tidy up: ${e?.message ?? e}`);
    }
  }
}

// While the agent works. The second time tells a long turn from a hang.
export function progressLine(o: { elapsedMs: number; quietMs: number; timeoutMin: number }): string {
  const t = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.floor((ms % 60_000) / 1000)} s`);
  return `Antigravity is working: ${t(o.elapsedMs)} so far, last heard from ${t(o.quietMs)} ago (stops after ${o.timeoutMin} min).`;
}

// ---- Production wiring --------------------------------------------------------------------------

export async function startAgy({ config, project }: { config: TasksConfig; project: string }): Promise<TaskAgent> {
  removeStaleTemps(os.tmpdir());
  const temp = newAgentTemp();
  let violation: string | undefined;
  let output = "";
  try {
    const agent = await AcpAgent.start({
      command: config.agy,
      args: ["acp", "--agent", AGENT_NAME],
      restrictedAgent: true,
      cwd: project,
      env: { ...agentEnv(process.env), ...temp.env },
      mcpServers: [],
      // No MCP server is offered; a random name keeps the policy from ever matching one.
      policy: { projectRoot: project, serverName: `none-${crypto.randomBytes(8).toString("hex")}`, commands: [], agentTemp: temp.dir },
      model: config.model,
      onViolation: (reason) => void (violation ??= reason),
      onExit: () => {},
      onOutput: (t) => void (output = (output + t).slice(-64_000)),
      log,
    });
    return {
      version: agent.agentVersion,
      prompt: async (text) => {
        const began = Date.now();
        const timer = setInterval(() => log(progressLine({ elapsedMs: Date.now() - began, quietMs: Date.now() - agent.lastHeard, timeoutMin: config.timeout_min })), 30_000);
        try {
          const turn = await agent.prompt(text, config.timeout_min * 60_000);
          // Its last words can arrive after the exit.
          if (turn.stopReason === "error") await new Promise((r) => setTimeout(r, 300));
          return turn;
        } finally {
          clearInterval(timer);
        }
      },
      violation: () => violation,
      output: () => output,
      stop: async () => {
        await agent.stop();
        temp.remove();
      },
    };
  } catch (e: any) {
    temp.remove();
    if (output) e.message = `${e.message} ${output}`;
    throw e;
  }
}

// Only the owner decides which repositories and programs a run may use, so an agent, which has no terminal, can't.
async function askOwner(what: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new TaskError("--setup only runs in the owner's own terminal, not from an agent: it decides which repositories and programs a run may use. Ask the owner to run it.");
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const answer = await rl.question(`${what}\nIs that right? Type yes: `);
  rl.close();
  if (!/^(yes|y|ja|j)$/i.test(answer.trim())) throw new TaskError("Nothing was changed.");
}

export async function setup(d: Deps, folder: string, tools: Tool[], confirm: (what: string) => Promise<void> = askOwner): Promise<Result> {
  const f = files(d.home);
  const { name, root } = repoAt(d, folder);
  const login = d.exec(d.gh, ["api", "user", "--jq", ".login"], { cwd: root });
  if (login.code) throw new TaskError(`gh isn't signed in: ${login.stderr.trim()}`);
  const old = readJsonOrUndefined<Record<string, any>>(f.config);
  if (!old && fs.existsSync(f.config)) throw new TaskError(`${f.config} isn't valid JSON. Repair or delete it.`);
  const agy = old?.agy ?? findAgy({ platform: process.platform, pathVar: process.env.PATH ?? "", home: os.homedir(), localAppData: process.env.LOCALAPPDATA, exists: fs.existsSync, realpath: (p) => fs.realpathSync(p), readdir: (p) => fs.readdirSync(p) });
  if (!agy) throw new TaskError("Can't find agy. Install the Antigravity CLI and sign in once.");
  const before = old?.repos?.[name];
  const raw = {
    daily_limit: 5,
    runs_per_issue: 2,
    timeout_min: 30,
    worktrees: path.join(os.homedir(), "agent-mesh-worktrees"),
    ...old,
    agy,
    repos: { ...old?.repos, [name]: { path: root, authors: before?.authors ?? [login.stdout.trim()], tools: tools.length ? tools : (before?.tools ?? []) } },
  };
  const config = parseTasksConfig(raw, f.config);
  const problems = checkFolders({ project: config.worktrees, command: config.agy, installDir, stateDir: d.home });
  if (problems.length) throw new TaskError(problems.join("\n"));
  const mine = config.repos[name];
  await confirm(`Antigravity may work on issues of ${name} (${root}) by ${mine.authors.join(", ")}.\n${mine.tools.length ? `These programs run on the files it changed:\n${mine.tools.map((t) => `  ${t.ext}: ${t.command}`).join("\n")}` : "No formatter or linter runs."}`);
  fs.mkdirSync(d.home, { recursive: true });
  if (!fs.existsSync(f.runs)) writeJsonAtomic(f.runs, []);
  fs.writeFileSync(f.config, JSON.stringify(raw, null, 2) + "\n");
  return { status: "ok", message: `${name} is set up in ${f.config}: issues by ${config.repos[name].authors.join(", ")} with the label "${LABEL}", ${config.daily_limit} runs in 24 hours, ${config.runs_per_issue} per issue.` };
}

function status(d: Deps): Result {
  const f = files(d.home);
  const config = parseTasksConfig(readJsonOrUndefined(f.config), f.config);
  const runs = readRuns(f.runs);
  const today = runsInLastDay(runs, d.now());
  for (const r of runs.slice(-10)) log(`${new Date(r.ts).toISOString()} ${r.repo} issue ${r.issue}: ${r.status}${r.pr ? ` ${r.pr}` : ""}`);
  const paused = readPause(f.paused, d.now());
  return {
    status: paused ? "paused" : "ok",
    message: paused ? `${paused.text}\n${pauseAdvice(paused, f.paused)}` : `Ready: ${today} of ${config.daily_limit} runs used in the last 24 hours.`,
    ...(paused?.until ? { paused_until: paused.until } : {}),
    runs_last_24h: today,
  };
}

const USAGE = "Usage: npm run -s issue-task -- --repo <folder> --issue <n> [--branch <name>] [--note-file <file>] [--fresh] [--dry-run] | --setup --repo <folder> [--tool \".ext=<absolute path>\"]... | --status";

export type Args = { mode: "run" | "setup" | "status"; repo?: string; issue?: number; branch?: string; noteFile?: string; fresh: boolean; dryRun: boolean; tools: Tool[] };
export function parseArgs(argv: string[]): Args {
  const a: Args = { mode: "run", fresh: false, dryRun: false, tools: [] };
  for (let i = 0; i < argv.length; i++) {
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new TaskError(`${argv[i - 1]} needs a value.\n${USAGE}`);
      return v;
    };
    switch (argv[i]) {
      case "--setup": a.mode = "setup"; break;
      case "--status": a.mode = "status"; break;
      case "--fresh": a.fresh = true; break;
      case "--dry-run": a.dryRun = true; break;
      case "--repo": a.repo = path.resolve(value()); break;
      case "--branch": a.branch = value(); break;
      case "--note-file": a.noteFile = path.resolve(value()); break;
      case "--issue": {
        const v = value().replace(/^#/, "");
        if (!/^[1-9]\d{0,8}$/.test(v)) throw new TaskError(`${JSON.stringify(v)} isn't an issue number.`);
        a.issue = Number(v);
        break;
      }
      case "--tool": {
        const m = /^(\.\w+)=(.+)$/.exec(value());
        if (!m) throw new TaskError(`--tool looks like ".gd=<absolute path>".`);
        a.tools.push({ ext: m[1].toLowerCase(), command: m[2] });
        break;
      }
      default: throw new TaskError(`Unknown option ${argv[i]}.\n${USAGE}`);
    }
  }
  if (a.mode !== "status" && !a.repo) throw new TaskError(USAGE);
  if (a.mode === "run" && !a.issue) throw new TaskError(USAGE);
  return a;
}

async function main(): Promise<Result> {
  const a = parseArgs(process.argv.slice(2));
  const d: Deps = { home: tasksHome(), now: Date.now, exec, git: findProgram("git"), gh: findProgram("gh"), geminiHome: path.join(os.homedir(), ".gemini"), startAgent: startAgy };
  if (a.mode === "status") return status(d);
  if (!fs.existsSync(a.repo!)) throw new TaskError(`${a.repo} doesn't exist.`);
  if (a.mode === "setup") return setup(d, a.repo!, a.tools);
  const note = a.noteFile ? readNote(a.noteFile) : undefined;
  return runTask({ repoPath: a.repo!, issue: a.issue!, branch: a.branch, note, fresh: a.fresh, dryRun: a.dryRun }, d);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .catch((e: any): Result => ({ status: e instanceof TaskError ? e.status : "failed", message: String(e?.message ?? e), ...(e?.pausedUntil ? { paused_until: e.pausedUntil } : {}) }))
    .then((r) => {
      process.stdout.write(JSON.stringify(r) + "\n");
      process.exitCode = ["ok", "pr_opened", "pr_updated", "dry_run"].includes(r.status) ? 0 : 1;
    });
}
