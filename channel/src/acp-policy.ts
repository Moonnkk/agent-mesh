// Permission policy for an ACP agent driven by the runner (docs/antigravity.md §3.5). Decides every
// session/request_permission in code, never from chat content. Fails closed: whatever it doesn't
// recognize is rejected. Shapes are those `agy` 1.6.1 sends (spikes/acp, T3-T16).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MESH_TOOL_NAMES = ["mesh_send", "mesh_history", "agent_status"] as const;

// The only shell commands acp_commands may list (A5): git commands that only read and run no project code. Tests
// and builds are left out on purpose: they run code the agent can edit. The runner also sets SAFE_GIT_ENV for the
// agent, so git can't be tricked into running a program by a fake repository the agent writes into the project.
export const READ_ONLY_COMMANDS = ["git status", "git diff", "git diff --stat", "git diff --staged", "git log --oneline -20"] as const;
export const SAFE_GIT_ENV: Record<string, string> = {
  // A folder with HEAD, objects/ and refs/ counts as a repository to git, and its config can name programs (for
  // example core.fsmonitor, which git status runs). "explicit": only with --git-dir, never by discovery.
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "safe.bareRepository",
  GIT_CONFIG_VALUE_0: "explicit",
  GIT_CONFIG_KEY_1: "core.fsmonitor",
  GIT_CONFIG_VALUE_1: "false",
  GIT_OPTIONAL_LOCKS: "0", // git status doesn't write the index
  GIT_PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
};
// cmd and programs that use the same lookup don't run a program from the current folder by its bare name.
export const SAFE_LOOKUP_ENV: Record<string, string> = { NoDefaultCurrentDirectoryInExePath: "1" };

// The tool call inside a permission request or a session/update.
export type AcpToolCall = {
  toolCallId?: string;
  name?: string;
  args?: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
  kind?: string;
  title?: string;
  status?: string;
  _meta?: { antigravity?: { autoReview?: { decision?: string; mode?: string } } };
};

export type PolicyContext = {
  sessionId: string;
  projectRoot: string; // as configured; realpath'd by the policy
  serverName: string; // this run's random mesh proxy name (AG-M1)
  writable?: string[]; // protected paths the owner unprotected (acp_writable), relative to the project
  commands?: string[]; // the read-only git commands the owner allows (acp_commands); empty or missing: no shell
  // The agent's own TEMP folder, fresh and empty per start: agy reads and writes there without asking (A3 live check).
  agentTemp?: string;
  home?: string; // for tests
  platform?: NodeJS.Platform; // for tests
  fsx?: FsLike; // for tests
};

export type FsLike = {
  realpathSync(p: string): string;
  lstatSync(p: string): { isSymbolicLink(): boolean };
  existsSync(p: string): boolean;
};

export type Decision = { allow: boolean; label: string; reason: string };

// What the owner sees in the status line ("2 actions were blocked: a shell command, ...").
const LABELS = {
  shell: "a shell command",
  outside: "a file outside the project",
  protected: "a protected project file",
  secret: "a secrets file",
  mcp: "a tool of another server",
  unknown: "an unknown action",
};

// Folders the agent may not write anywhere in the project: git's and the agents' and editors' own config, and code
// that runs later but that git usually ignores, so the owner wouldn't see it in the diff (node_modules, venvs).
const PROTECTED_DIRS = new Set([
  ".git", ".gemini", ".agents", ".agent", "_agents", "_agent", ".claude", ".vscode", ".idea", ".cursor", ".windsurf",
  ".github", ".husky", ".githooks", ".lefthook", ".devcontainer", ".codex", ".clinerules", ".roo", "node_modules", ".yarn", ".venv", "venv", "site-packages",
]);
const PROTECTED_FILES = new Set([
  ".mcp.json", "agents.md", "agents.override.md", "agent.md", "gemini.md", "claude.md", "claude.local.md", ".cursorrules", ".windsurfrules", "package.json",
  ".gitconfig", ".gitmodules", ".gitattributes", ".lfsconfig",
  "gdlintrc", ".gdlintrc", "gdformatrc", ".gdformatrc", // gdtoolkit loads them with a YAML loader that can run code
  ".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs",
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", // say what gets downloaded
  ".pre-commit-config.yaml", ".pre-commit-config.yml", "lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".lefthook.yaml", "lefthook-local.yml", ".envrc", // name commands to run
]);
// Files Windows or Python runs by themselves. cmd looks in the current folder first, so a git.vbs in the project
// would run when the owner types "git" there.
const PROTECTED_EXT = new Set([
  ".cmd", ".bat", ".ps1", ".psm1", ".psd1", ".sh", ".com", ".exe", ".dll", ".msi", ".scr", ".pif", ".cpl", ".msc", ".lnk", ".url", ".hta",
  ".vbs", ".vbe", ".jse", ".wsf", ".wsh", ".reg", ".pth",
]);
// .js is in cmd's list too, but it is ordinary project code: only the names of common commands, in the project folder.
const COMMAND_JS = /^(git|gh|node|npm|npx|pnpm|yarn|bun|deno|python|python3|py|pip|claude|agy|code|cargo|go|make|docker|tsc)\.js$/;
const SECRET_FILE =
  /^(\.env([._-].*)?|.+\.env|.*\.(pem|key|pfx|p12|jks|keystore|kdbx|ppk|tfvars|tfstate)|.*\.tfvars\.json|id_[^.]+(\.pub)?|\.npmrc|\.pypirc|\.netrc|_netrc|\.pgpass|\.htpasswd|\.git-credentials|(credentials?|creds|secrets?)(\.(json|ya?ml|toml|ini|txt))?|(service[-_]?account|client_secret).*\.json)$/i;

// Windows opens the same file under several names: AGENTS.md::$DATA (a stream), "AGENTS.md." and "AGENTS.md "
// (trailing dots and spaces are dropped), NUL and other devices. No normal path needs them, so they are refused.
const WIN_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(\.|$)/i;
const oddWindowsPart = (part: string): boolean => (part !== "." && part !== ".." && /[. ]$/.test(part)) || /[\u0000-\u001f<>:"|?*]/.test(part) || WIN_DEVICE.test(part);

// agy sends "C:\\x\\y"; some fields use "/C:/x/y". Anything not absolute is refused.
export function normalizeAgentPath(p: unknown, platform: NodeJS.Platform = process.platform): string | undefined {
  if (typeof p !== "string" || !p || p.includes("\0")) return undefined;
  let s = p;
  if (platform === "win32" && /^\/[A-Za-z]:[\\/]/.test(s)) s = s.slice(1);
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  if (!pathMod.isAbsolute(s)) return undefined;
  if (platform === "win32") {
    if (!/^[A-Za-z]:[\\/]/.test(s)) return undefined; // no UNC, no \\?\ device paths
    if (s.slice(3).split(/[\\/]+/).some(oddWindowsPart)) return undefined;
  }
  return pathMod.normalize(s);
}

// realpathSync.native asks the system, so it also turns 8.3 short names (GIT~1) into the real ones.
const nativeFs: FsLike = { realpathSync: (p) => fs.realpathSync.native(p), lstatSync: (p) => fs.lstatSync(p), existsSync: (p) => fs.existsSync(p) };

type Located = { rel: string[] } | { outside: true };

// Where a path lies relative to the project: the realpath of the target (or of its nearest existing parent,
// for new files) must be inside the realpath of the project, and no existing component below the project
// may be a symlink or junction (Node reports junctions as symlinks).
export function locate(target: string, ctx: PolicyContext): Located {
  const platform = ctx.platform ?? process.platform;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const fsx = ctx.fsx ?? nativeFs;
  const fold = (s: string) => (platform === "win32" ? s.toLowerCase() : s);
  let root: string;
  try {
    root = fsx.realpathSync(ctx.projectRoot);
  } catch {
    return { outside: true };
  }
  // Lexically inside first; ".." can't survive normalize() on an absolute path.
  const relLex = pathMod.relative(root, target);
  const relLexAlt = pathMod.relative(ctx.projectRoot, target);
  const pick = [relLex, relLexAlt].find((r) => r && !r.startsWith("..") && !pathMod.isAbsolute(r));
  if (relLex === "" || relLexAlt === "") return { outside: true }; // the project folder itself is not a file
  if (!pick) return { outside: true };
  const parts = pick.split(/[\\/]+/).filter(Boolean);
  // Walk the existing components: none may be a link.
  let cur = root;
  let existing = root;
  let depth = 0;
  for (const part of parts) {
    cur = pathMod.join(cur, part);
    if (!fsx.existsSync(cur)) {
      // Also false for a link whose target is gone.
      try {
        if (fsx.lstatSync(cur).isSymbolicLink()) return { outside: true };
      } catch {}
      break;
    }
    try {
      if (fsx.lstatSync(cur).isSymbolicLink()) return { outside: true };
    } catch {
      return { outside: true };
    }
    existing = cur;
    depth++;
  }
  try {
    const realExisting = fsx.realpathSync(existing);
    const real = fold(realExisting);
    const r = fold(root);
    if (real !== r && !real.startsWith(r.endsWith(pathMod.sep) ? r : r + pathMod.sep)) return { outside: true };
    // The checks on names need the real ones, not the spelling the agent sent.
    const realParts = pathMod.relative(root, realExisting).split(/[\\/]+/).filter(Boolean);
    const rest = parts.slice(depth);
    // A short name that doesn't exist (yet) can't be resolved.
    if (platform === "win32" && rest.some((x) => /~\d/.test(x))) return { outside: true };
    return { rel: [...realParts, ...rest] };
  } catch {
    return { outside: true };
  }
}

export function isProtected(rel: string[], writable: string[] = [], platform: NodeJS.Platform = process.platform): boolean {
  const fold = (s: string) => s.toLowerCase();
  const relStr = rel.map(fold).join("/");
  for (const w of writable) {
    const ws = w.split(/[\\/]+/).filter(Boolean).map(fold).join("/");
    if (ws && (relStr === ws || relStr.startsWith(ws + "/"))) return false;
  }
  void platform;
  if (rel.slice(0, -1).some((d) => PROTECTED_DIRS.has(fold(d)))) return true;
  const base = fold(rel[rel.length - 1] ?? "");
  if (PROTECTED_DIRS.has(base) || PROTECTED_FILES.has(base)) return true;
  if (rel.length === 1 && COMMAND_JS.test(base)) return true;
  return PROTECTED_EXT.has(path.extname(base));
}

export const isSecretFile = (rel: string[]): boolean => SECRET_FILE.test(rel[rel.length - 1] ?? "");

// write_file (whole file) and edit_file (Target → Replacement), both with args.Path (A3 live check).
const EDIT_TOOLS = new Set(["write_file", "edit_file"]);
const READ_TOOLS = new Set(["read_file"]);
// run_command's arguments (A5 live check). Any other key (a working folder, an environment) is refused.
const RUN_KEYS = new Set(["CommandLine", "WaitMsBeforeAsync", "toolSummary"]);

export function decide(toolCall: AcpToolCall | undefined, requestSessionId: unknown, ctx: PolicyContext): Decision {
  const reject = (label: keyof typeof LABELS, reason: string): Decision => ({ allow: false, label: LABELS[label], reason });
  if (!toolCall || typeof toolCall !== "object") return reject("unknown", "no tool call in the request");
  if (requestSessionId !== ctx.sessionId) return reject("unknown", "request for another session");
  const name = toolCall.name;
  const args = toolCall.args ?? {};

  if (name === "call_mcp_tool") {
    const raw = toolCall.rawInput ?? {};
    const ok =
      args.ServerName === ctx.serverName &&
      raw.ServerName === ctx.serverName &&
      typeof args.ToolName === "string" &&
      args.ToolName === raw.ToolName &&
      (MESH_TOOL_NAMES as readonly string[]).includes(args.ToolName);
    return ok ? { allow: true, label: "", reason: `mesh tool ${args.ToolName}` } : reject("mcp", `MCP call to ${String(args.ServerName)}/${String(args.ToolName)}`);
  }
  if (name === "run_command") {
    const allowed = ctx.commands ?? [];
    if (!allowed.length) return reject("shell", "shell commands are off (acp_commands is empty)");
    const cmd = args.CommandLine;
    const raw = toolCall.rawInput;
    const odd = (o: Record<string, unknown>) => Object.keys(o).some((k) => !RUN_KEYS.has(k));
    if (typeof cmd !== "string" || odd(args) || (raw && (raw.CommandLine !== cmd || odd(raw)))) return reject("shell", "odd shell request");
    // The whole line must be one of the owner's entries: nothing added, no second command after a ";".
    const line = cmd.trim();
    if (!allowed.includes(line) || !(READ_ONLY_COMMANDS as readonly string[]).includes(line)) {
      return reject("shell", `not in acp_commands: ${JSON.stringify(cmd.slice(0, 200))}`);
    }
    return { allow: true, label: "", reason: `allowed command ${cmd.trim()}` };
  }
  if (typeof name === "string" && (READ_TOOLS.has(name) || EDIT_TOOLS.has(name))) {
    const target = normalizeAgentPath(args.Path, ctx.platform);
    const rawTarget = normalizeAgentPath(toolCall.rawInput?.Path, ctx.platform);
    if (!target || (toolCall.rawInput && rawTarget !== target)) return reject("unknown", "missing or odd path");
    const where = locate(target, ctx);
    if ("outside" in where) return reject("outside", "outside the project");
    if (isSecretFile(where.rel)) return reject("secret", "secrets file"); // edits too: they could show or replace the content
    if (READ_TOOLS.has(name)) {
      return { allow: true, label: "", reason: "read inside the project" };
    }
    if (isProtected(where.rel, ctx.writable, ctx.platform)) return reject("protected", "protected path");
    return { allow: true, label: "", reason: "edit inside the project" };
  }
  return reject("unknown", `unknown tool ${JSON.stringify(name)}`);
}

// Unasked tool calls that are fine: reading agy's own MCP schema cache (spike T3), reading or writing the agent's
// own TEMP folder, which agy treats as its scratch space (A3 live check), and reads inside the project that the
// policy would have allowed: agy reads its workspace without asking (A4 live run). Anything else ends the session.
export function unaskedIsFine(toolCall: AcpToolCall, ctx: PolicyContext): boolean {
  if (!READ_TOOLS.has(String(toolCall.name)) && !EDIT_TOOLS.has(String(toolCall.name))) return false;
  if (READ_TOOLS.has(String(toolCall.name)) && decide(toolCall, ctx.sessionId, ctx).allow) return true;
  const platform = ctx.platform ?? process.platform;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const target = normalizeAgentPath(toolCall.args?.Path, platform);
  if (!target) return false;
  const inside = (root: string) => "rel" in locate(target, { sessionId: "", serverName: "", projectRoot: root, platform, fsx: ctx.fsx });
  if (ctx.agentTemp && inside(ctx.agentTemp)) return true;
  return READ_TOOLS.has(String(toolCall.name)) && inside(pathMod.join(ctx.home ?? os.homedir(), ".gemini", "antigravity-cli", "mcp"));
}

// Picks the answer to a permission request: allow_once for allow (never allow_always, which may be saved as a
// rule), reject_once for reject; no matching option means "cancelled".
export function permissionOutcome(options: unknown, allow: boolean): { outcome: "selected"; optionId: string } | { outcome: "cancelled" } {
  const list = Array.isArray(options) ? options : [];
  const want = allow ? "allow_once" : "reject_once";
  const opt = list.find((o) => o && typeof o === "object" && o.kind === want && typeof o.optionId === "string");
  return opt ? { outcome: "selected", optionId: opt.optionId } : { outcome: "cancelled" };
}
