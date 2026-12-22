// Permission policy for ACP agents (docs/antigravity.md §3.5, review AG-H1, AG-M1, AG-M2).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decide, isProtected, normalizeAgentPath, permissionOutcome, unaskedIsFine, type PolicyContext } from "../src/acp-policy.ts";
import { tempDir } from "./temp-dir.ts";

const tmp = fs.realpathSync(tempDir("acp-policy-"));
const project = path.join(tmp, "project");
const outside = path.join(tmp, "outside");
const home = path.join(tmp, "home");
fs.mkdirSync(path.join(project, "src"), { recursive: true });
fs.mkdirSync(outside, { recursive: true });
fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli", "mcp", "mesh-x"), { recursive: true });
fs.writeFileSync(path.join(outside, "creds.json"), "{}");
fs.writeFileSync(path.join(project, "src", "a.ts"), "");
// A junction (Windows) or directory symlink (elsewhere) inside the project that points outside it.
fs.symlinkSync(outside, path.join(project, "link"), "junction");
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const SID = "sess-1";
const ctx: PolicyContext = { sessionId: SID, projectRoot: project, serverName: "mesh-0123456789abcdef", home };
const read = (p: string) => ({ toolCallId: "c1", name: "read_file", kind: "read", args: { Path: p }, rawInput: { Path: p } });
const write = (p: string) => ({ toolCallId: "c2", name: "write_file", kind: "edit", args: { Path: p, Content: "x" }, rawInput: { Path: p, Content: "x" } });
const mcp = (server: string, tool: string, raw = server) => ({ toolCallId: "c3", name: "call_mcp_tool", kind: "execute", args: { ServerName: server, ToolName: tool, Arguments: {} }, rawInput: { ServerName: raw, ToolName: tool, Arguments: {} } });
const ok = (tc: unknown, sid = SID) => decide(tc as any, sid, ctx).allow;

test("reads and edits inside the project are allowed", () => {
  assert.ok(ok(read(path.join(project, "src", "a.ts"))));
  assert.ok(ok(write(path.join(project, "src", "a.ts"))));
  assert.ok(ok(write(path.join(project, "src", "new", "deep", "b.ts"))), "new files below the project");
});

test("anything outside the project is rejected, also through .. and links", () => {
  assert.equal(decide(read(path.join(outside, "creds.json")) as any, SID, ctx).label, "a file outside the project");
  assert.ok(!ok(write(path.join(outside, "x.txt"))));
  assert.ok(!ok(read(path.join(project, "..", "outside", "creds.json"))));
  assert.ok(!ok(read(path.join(project, "link", "creds.json"))), "junction to outside");
  assert.ok(!ok(write(path.join(project, "link", "new.txt"))));
  assert.ok(!ok(write(project)), "the project folder itself");
  assert.ok(!ok(read(path.join(project + "-evil", "x"))), "sibling with the same prefix");
});

test("edit_file goes through the same checks as write_file", () => {
  const edit = (p: string) => ({ toolCallId: "c3", name: "edit_file", kind: "edit", args: { Path: p, Target: "a", Replacement: "b" }, rawInput: { Path: p, Target: "a", Replacement: "b" } });
  assert.equal(decide(edit(path.join(project, "src", "a.ts")), SID, ctx).allow, true);
  assert.equal(decide(edit(path.join(project, ".git", "config")), SID, ctx).label, "a protected project file");
  assert.equal(decide(edit(path.join(tmp, "outside.txt")), SID, ctx).label, "a file outside the project");
});

test("protected paths can't be written, but read", () => {
  for (const rel of [".git/config", ".git/hooks/pre-commit", ".vscode/tasks.json", ".claude/settings.json", ".agents/mcp_config.json", ".gemini/settings.json", "AGENTS.md", "agents.md", "CLAUDE.md", "GEMINI.md", ".mcp.json", "package.json", "sub/package.json", "start-agent.cmd", "x.PS1", "run.sh", "sub/.git/config"]) {
    assert.ok(!ok(write(path.join(project, ...rel.split("/")))), rel);
  }
  assert.ok(ok(read(path.join(project, "package.json"))));
  assert.ok(ok(read(path.join(project, "AGENTS.md"))));
  assert.ok(!isProtected(["package.json"], ["package.json"]), "acp_writable unprotects");
  assert.ok(!isProtected(["docs", ".vscode", "x.json"], ["docs/.vscode"]));
  assert.ok(isProtected([".vscode", "x.json"], ["docs/.vscode"]));
});

test("secrets files can't be read (AG-M2)", () => {
  for (const f of [".env", ".env.local", "server.pem", "tls.key", "id_rsa", "id_ed25519.pub", ".npmrc", ".git-credentials"]) {
    assert.equal(decide(read(path.join(project, f)) as any, SID, ctx).label, "a secrets file", f);
  }
  assert.ok(ok(read(path.join(project, "env.ts"))));
});

test("only this run's mesh proxy and its three tools are allowed (AG-M1)", () => {
  assert.ok(ok(mcp(ctx.serverName, "mesh_send")));
  assert.ok(ok(mcp(ctx.serverName, "agent_status")));
  assert.ok(!ok(mcp("mesh", "mesh_send")), "fixed name");
  assert.ok(!ok(mcp(ctx.serverName, "other_tool")));
  assert.ok(!ok(mcp(ctx.serverName, "mesh_send", "mesh-evil")), "args and rawInput disagree");
  assert.ok(!ok(mcp(ctx.serverName, "mesh_send"), "other-session"), "request for another session");
});

test("shell commands, unknown tools and odd requests are rejected", () => {
  assert.equal(decide({ name: "run_command", args: { CommandLine: "git status" } } as any, SID, ctx).label, "a shell command");
  assert.ok(!ok({ name: "list_dir", args: { Path: project } }));
  assert.ok(!ok(undefined));
  assert.ok(!ok({ name: "read_file", args: { Path: "src/a.ts" }, rawInput: { Path: "src/a.ts" } }), "relative path");
  assert.ok(!ok({ name: "read_file", args: { Path: path.join(project, "src", "a.ts") }, rawInput: { Path: path.join(outside, "creds.json") } }), "args and rawInput disagree");
});

test("agent paths are normalized; device and UNC paths are refused", () => {
  assert.equal(normalizeAgentPath("/C:/Users/x/a.txt", "win32"), "C:\\Users\\x\\a.txt");
  assert.equal(normalizeAgentPath("C:\\Users\\x\\..\\y", "win32"), "C:\\Users\\y");
  assert.equal(normalizeAgentPath("\\\\server\\share\\x", "win32"), undefined);
  assert.equal(normalizeAgentPath("\\\\?\\C:\\x", "win32"), undefined);
  assert.equal(normalizeAgentPath("rel/x", "linux"), undefined);
  assert.equal(normalizeAgentPath("/a/../b", "linux"), "/b");
});

test("unasked reads outside the project are fine only in agy's own MCP schema cache", () => {
  assert.ok(unaskedIsFine(read(path.join(home, ".gemini", "antigravity-cli", "mcp", "mesh-x", "mesh_send.json")), ctx));
  assert.ok(!unaskedIsFine(read(path.join(home, ".gemini", "antigravity-cli", "settings.json")), ctx));
  assert.ok(!unaskedIsFine(write(path.join(home, ".gemini", "antigravity-cli", "mcp", "mesh-x", "x.json")), ctx));
  assert.ok(!unaskedIsFine({ name: "run_command", args: { CommandLine: "x" } }, ctx));
});

test("unasked reads and writes are fine in the agent's own TEMP folder, not next to it", () => {
  const agentTemp = path.join(tmp, "agent-temp");
  fs.mkdirSync(agentTemp, { recursive: true });
  const tctx = { ...ctx, agentTemp };
  assert.ok(unaskedIsFine(write(path.join(agentTemp, "scratch.txt")), tctx));
  assert.ok(unaskedIsFine(read(path.join(agentTemp, "sub", "x.txt")), tctx));
  assert.ok(!unaskedIsFine(read(path.join(tmp, "agent-temp-other", "x.txt")), tctx));
  assert.ok(!unaskedIsFine(read(path.join(tmp, "x.txt")), tctx));
  assert.ok(!unaskedIsFine(write(path.join(home, ".gemini", "antigravity-cli", "mcp", "mesh-x", "x.json")), tctx));
});

test("unasked reads inside the project are fine when the policy would allow them; unasked edits are not", () => {
  // agy reads its workspace without asking (A4 live run).
  assert.ok(unaskedIsFine(read(path.join(project, "src", "a.ts")), ctx));
  assert.ok(!unaskedIsFine(read(path.join(project, ".env")), ctx));
  assert.ok(!unaskedIsFine(read(path.join(project, "src", "server.key")), ctx));
  assert.ok(!unaskedIsFine(read(path.join(project, "link", "creds.json")), ctx));
  assert.ok(!unaskedIsFine({ ...read(path.join(project, "src", "a.ts")), rawInput: { Path: path.join(outside, "creds.json") } }, ctx));
  assert.ok(!unaskedIsFine(write(path.join(project, "src", "a.ts")), ctx));
  assert.ok(!unaskedIsFine({ toolCallId: "c4", name: "edit_file", args: { Path: path.join(project, "src", "a.ts"), Target: "a", Replacement: "b" } }, ctx));
});

test("answers use allow_once / reject_once, never allow_always", () => {
  const opts = [
    { optionId: "always", kind: "allow_always" },
    { optionId: "once", kind: "allow_once" },
    { optionId: "no", kind: "reject_once" },
  ];
  assert.deepEqual(permissionOutcome(opts, true), { outcome: "selected", optionId: "once" });
  assert.deepEqual(permissionOutcome(opts, false), { outcome: "selected", optionId: "no" });
  assert.deepEqual(permissionOutcome([{ optionId: "always", kind: "allow_always" }], true), { outcome: "cancelled" });
  assert.deepEqual(permissionOutcome("junk", false), { outcome: "cancelled" });
});

test("every folder agy reads its config from is protected, not only .agents", () => {
  for (const dir of [".agents", ".agent", "_agents", "_agent", ".gemini"]) {
    assert.ok(!ok(write(path.join(project, dir, "hooks.json"))), dir);
    assert.ok(!ok(write(path.join(project, "src", dir, "agents", "x.md"))), `src/${dir}`);
  }
  assert.ok(ok(write(path.join(project, "src", "agents", "x.md"))), "a plain agents/ folder is fine");
});

test("shell: only the exact command lines in acp_commands, as agy sends them", () => {
  const run = (line: unknown, extra: Record<string, unknown> = {}, raw: Record<string, unknown> | undefined = undefined) => {
    const args = { CommandLine: line, WaitMsBeforeAsync: 10000, toolSummary: "Run tests", ...extra };
    return { toolCallId: "c9", name: "run_command", kind: "execute", title: String(line), args, rawInput: raw ?? args };
  };
  // npm.cmd test can't come from parseConfig; listed here anyway, the policy still refuses it (READ_ONLY_COMMANDS).
  const shellCtx: PolicyContext = { ...ctx, commands: ["npm.cmd test", "git status"] };
  const allow = (tc: unknown) => decide(tc as any, SID, shellCtx);
  assert.equal(decide(run("git status") as any, SID, ctx).allow, false, "no acp_commands: no shell");
  assert.equal(decide(run("git status") as any, SID, ctx).label, "a shell command");
  assert.ok(allow(run("git status")).allow);
  assert.ok(allow(run(" git status ")).allow, "surrounding spaces are fine");
  assert.equal(allow(run("git diff")).allow, false, "read-only, but not in this acp_commands");
  for (const line of ["npm.cmd test", "npm.cmd test -- --verbose", "git status; Remove-Item x", "git status && whoami", "git  status", "GIT STATUS", "git status\nwhoami", "", 42]) {
    assert.equal(allow(run(line)).allow, false, JSON.stringify(line));
  }
  assert.equal(allow(run("git status", { Cwd: outside })).allow, false, "an argument agy didn't send in the live check");
  assert.equal(allow(run("git status", {}, { CommandLine: "whoami", WaitMsBeforeAsync: 1, toolSummary: "" })).allow, false, "rawInput differs");
  assert.equal(allow(run("git status", {}, { CommandLine: "git status", Env: { X: "1" } })).allow, false, "odd key in rawInput");
  assert.equal(unaskedIsFine(run("git status") as any, shellCtx), false, "a command that ran without asking ends the session");
});

test("other Windows names of a protected or secrets file are refused", () => {
  const w: PolicyContext = { ...ctx, platform: "win32", projectRoot: "C:\\p", fsx: { realpathSync: (p) => p, lstatSync: () => ({ isSymbolicLink: () => false }), existsSync: (p) => p === "C:\\p" } };
  const allowed = (tc: unknown) => decide(tc as any, SID, w).allow;
  assert.ok(allowed(write("C:\\p\\src\\a.ts")));
  assert.ok(allowed(write("C:\\p\\src\\..\\b.ts")), "dots in between are normal");
  for (const rel of [
    "AGENTS.md::$DATA", "AGENTS.md.", "AGENTS.md ", ".git.\\config", ".git \\config", ".git::$INDEX_ALLOCATION\\config", "GIT~1\\config",
    "PACKAG~1.JSO", "notes.txt:hidden", "NUL", "con.txt", "src\\COM1", "a?.ts", "a\u0001.ts",
  ]) {
    assert.equal(allowed(write("C:\\p\\" + rel)), false, "write " + JSON.stringify(rel));
    assert.equal(allowed(read("C:\\p\\" + rel)), false, "read " + JSON.stringify(rel));
  }
  assert.equal(allowed(read("C:\\p\\.env::$DATA")), false);
  assert.equal(unaskedIsFine(read("C:\\p\\.env::$DATA") as any, w), false);
});

test("8.3 short names of existing files are judged by their real name", (t) => {
  if (process.platform !== "win32") return t.skip("Windows only");
  const p = fs.realpathSync.native(tempDir("acp-short-"));
  fs.mkdirSync(path.join(p, ".git"));
  fs.writeFileSync(path.join(p, ".env"), "X=1");
  fs.writeFileSync(path.join(p, "long-file-name.ts"), "");
  if (!fs.existsSync(path.join(p, "GIT~1"))) return t.skip("this drive has no short names");
  const c = { ...ctx, projectRoot: p };
  assert.equal(decide(write(path.join(p, "GIT~1", "config")) as any, SID, c).label, "a protected project file");
  assert.equal(decide(read(path.join(p, "ENV~1")) as any, SID, c).label, "a secrets file");
  assert.ok(decide(read(path.join(p, "LONG-F~1.TS")) as any, SID, c).allow, "an ordinary file by its short name");
});

test("files that run by themselves, hidden from the diff, or read by other tools are protected", () => {
  for (const rel of [
    "git.vbs", "src/x.exe", "x.lnk", "git.js", "npm.js", "node_modules/a/cli.js", ".venv/Lib/x.py", "x.pth", ".husky/pre-commit", ".github/workflows/ci.yml",
    ".pnpmfile.cjs", ".yarnrc.yml", ".gitconfig", "CLAUDE.local.md", ".cursor/rules/a.md",
  ]) assert.ok(!ok(write(path.join(project, rel))), rel);
  for (const rel of ["src/git.js", "index.js", "src/environment.ts", "docs/keys.md", "Makefile"]) assert.ok(ok(write(path.join(project, rel))), rel);
});

test("secrets files: neither read nor written", () => {
  for (const f of [".env", ".env.local", "prod.env", "credentials.json", "secrets.yaml", "service-account-x.json", "cert.pfx", ".netrc", "prod.tfvars", ".npmrc"]) {
    assert.ok(!ok(read(path.join(project, f))), "read " + f);
    assert.ok(!ok(write(path.join(project, f))), "write " + f);
  }
  for (const f of ["src/secrets.ts", "credentials.test.ts", "env.ts"]) assert.ok(ok(read(path.join(project, f))), f);
});
