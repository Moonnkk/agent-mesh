// init-project, run as a user runs it, against temp folders.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findClaude, mergeRules, mergeSettings, startScript, TOOL_PERMISSIONS, type ScaffoldOptions } from "../src/scaffold.ts";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/init-project.ts");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "am-init-"));
const run = (args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10_000, env: { ...process.env, AGENT_MESH_HOME: "" } });
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

const opts: ScaffoldOptions = { channelDir: "C:\\mesh\\channel", agentsDir: "C:\\mesh\\agents", home: "C:\\Users\\a b\\.agent-mesh", lead: false };

test("init-project writes the server, settings and worker rules", () => {
  const project = tmp();
  const home = tmp();
  const r = run([project, "--home", home]);
  assert.equal(r.status, 0, r.stderr);

  const mcp = readJson(path.join(project, ".mcp.json"));
  assert.equal(mcp.mcpServers.matrix.command, "node");
  assert.match(mcp.mcpServers.matrix.args[0], /\/channel\/src\/index\.ts$/);
  assert.ok(fs.existsSync(mcp.mcpServers.matrix.args[0]));
  assert.equal(mcp.mcpServers.matrix.env.AGENT_MESH_HOME, home.replaceAll("\\", "/"));

  const settings = readJson(path.join(project, ".claude/settings.local.json"));
  assert.deepEqual(settings.permissions.allow, TOOL_PERMISSIONS);
  assert.match(settings.statusLine.command, /statusline\.ts" --home "/);
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /hook-state\.ts" busy --home "/);
  assert.match(settings.hooks.Stop[0].hooks[0].command, /hook-state\.ts" idle --home "/);

  const rules = fs.readFileSync(path.join(project, "CLAUDE.local.md"), "utf8");
  assert.match(rules, /# Agent mesh \(worker\)/);
  assert.match(rules, /^@.*\/agents\/agent\.md$/m);
  assert.doesNotMatch(rules, /lead\.md/);
  assert.match(r.stdout, /Run `npm run setup` before starting/);
});

test("init-project takes the lead role from config.json, and a rerun changes nothing", () => {
  const project = tmp();
  const home = tmp();
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ work_room: "!w", is_lead: true }));
  assert.equal(run([project, "--home", home]).status, 0);
  const files = [".mcp.json", ".claude/settings.local.json", "CLAUDE.local.md"].map((f) => path.join(project, f));
  assert.match(fs.readFileSync(files[2], "utf8"), /^@.*\/agents\/lead\.md$/m);

  const before = files.map((f) => fs.readFileSync(f, "utf8"));
  const again = run([project, "--home", home]);
  assert.equal(again.status, 0);
  assert.deepEqual(files.map((f) => fs.readFileSync(f, "utf8")), before);
  assert.match(again.stdout, /updated \.mcp\.json/);

  assert.equal(run([project, "--home", home, "--worker"]).status, 0);
  assert.doesNotMatch(fs.readFileSync(files[2], "utf8"), /lead\.md/);
});

test("init-project keeps existing project files and hides new ones from git", () => {
  const project = tmp();
  fs.mkdirSync(path.join(project, ".git/info"), { recursive: true });
  fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
  fs.writeFileSync(path.join(project, "CLAUDE.local.md"), "# My notes\n\nKeep this.\n");
  const r = run([project, "--home", tmp()]);
  assert.equal(r.status, 0, r.stderr);

  assert.deepEqual(Object.keys(readJson(path.join(project, ".mcp.json")).mcpServers), ["other", "matrix"]);
  assert.match(fs.readFileSync(path.join(project, "CLAUDE.local.md"), "utf8"), /^# My notes\n\nKeep this\.\n\n<!-- agent-mesh -->/);
  // Only the files created here are excluded; the two that existed are the user's business.
  const startName = process.platform === "win32" ? "start-agent.cmd" : "start-agent.sh";
  assert.equal(fs.readFileSync(path.join(project, ".git/info/exclude"), "utf8"), `/.claude/settings.local.json\n/${startName}\n`);
  assert.match(r.stdout, /\.mcp\.json existed already/);
});

test("init-project writes a start script, and leaves someone else's alone", () => {
  const project = tmp();
  const startName = process.platform === "win32" ? "start-agent.cmd" : "start-agent.sh";
  const r = run([project, "--home", tmp()]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(project, startName), "utf8"), /--dangerously-load-development-channels server:matrix/);
  assert.match(r.stdout, /start-agent\.(cmd|sh)\n/);

  fs.writeFileSync(path.join(project, startName), "my own script\n");
  assert.match(run([project, "--home", tmp()]).stdout, /kept start-agent/);
  assert.equal(fs.readFileSync(path.join(project, startName), "utf8"), "my own script\n");
});

test("start script per platform, with the claude command that was found", () => {
  const win = startScript("win32", "C:\\Users\\a b\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe");
  assert.equal(win.name, "start-agent.cmd");
  assert.match(win.content, /\r\ncd \/d "%~dp0"\r\ncall "C:\\Users\\a b\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude\.exe" --dangerously-load-development-channels server:matrix %\*\r\n$/);
  const sh = startScript("linux", "claude");
  assert.equal(sh.name, "start-agent.sh");
  assert.match(sh.content, /^#!\/bin\/sh\n.*\ncd "\$\(dirname "\$0"\)" && exec "claude" --dangerously-load-development-channels server:matrix "\$@"\n$/);

  const where = (files: string[]) => (o: { platform: string; pathVar: string }) =>
    findClaude({ ...o, home: o.platform === "win32" ? "C:\\Users\\a" : "/home/a", localAppData: "C:\\Users\\a\\AppData\\Local", exists: (f) => files.includes(f) });
  assert.deepEqual(where(["C:\\npm\\claude.cmd"])({ platform: "win32", pathVar: "C:\\Windows;C:\\npm" }), { command: "claude", found: true });
  assert.deepEqual(where(["C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe"])({ platform: "win32", pathVar: "C:\\Windows" }), {
    command: "C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe",
    found: true,
  });
  assert.deepEqual(where(["/home/a/.local/bin/claude"])({ platform: "linux", pathVar: "/usr/bin" }), { command: "/home/a/.local/bin/claude", found: true });
  assert.deepEqual(where([])({ platform: "linux", pathVar: "/usr/bin:/bin" }), { command: "claude", found: false });
});

test("init-project refuses a missing folder or broken JSON", () => {
  assert.equal(run([]).status, 1);
  assert.equal(run([path.join(tmp(), "nope")]).status, 1);
  const project = tmp();
  fs.writeFileSync(path.join(project, ".mcp.json"), "{ not json");
  const r = run([project]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not valid JSON/);
  assert.equal(fs.readFileSync(path.join(project, ".mcp.json"), "utf8"), "{ not json");
});

test("settings merge keeps other permissions and hooks, and replaces our own from an earlier run", () => {
  const existing = {
    model: "opus",
    permissions: { allow: ["Bash(npm test)", "mcp__matrix__matrix_send"], deny: ["Read(.env)"] },
    statusLine: { type: "command", command: "my-statusline.sh" },
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "lint.sh" }] },
        { matcher: "*", hooks: [{ type: "command", command: 'node "D:/old/channel/src/hook-state.ts" busy' }] },
      ],
      PostToolUse: [{ hooks: [{ type: "command", command: "fmt.sh" }] }],
    },
  };
  const { settings, replacedStatusLine } = mergeSettings(existing, opts);
  assert.equal(settings.model, "opus");
  assert.deepEqual(settings.permissions.allow, ["Bash(npm test)", "mcp__matrix__matrix_send", "mcp__matrix__room_history", "mcp__matrix__agent_status"]);
  assert.deepEqual(settings.permissions.deny, ["Read(.env)"]);
  assert.equal(replacedStatusLine, "my-statusline.sh");
  assert.equal(settings.statusLine.command, 'node "C:/mesh/channel/src/statusline.ts" --home "C:/Users/a b/.agent-mesh"');
  assert.deepEqual(settings.hooks.PreToolUse.map((e: any) => e.hooks[0].command), ["lint.sh", 'node "C:/mesh/channel/src/hook-state.ts" busy --home "C:/Users/a b/.agent-mesh"']);
  assert.equal(settings.hooks.PostToolUse.length, 1);
  assert.equal(settings.hooks.Stop.length, 1);
  assert.equal(mergeSettings(settings, opts).replacedStatusLine, undefined);
});

test("rules block is replaced in place when the role changes", () => {
  const worker = mergeRules("intro\n", opts);
  const lead = mergeRules(worker + "\noutro\n", { ...opts, lead: true });
  assert.match(lead, /^intro\n\n<!-- agent-mesh -->\n# Agent mesh \(lead\)/);
  assert.match(lead, /@C:\/mesh\/agents\/lead\.md\n\nMesh templates folder: C:\/mesh\/agents\/templates\n<!-- agent-mesh -->\n\noutro\n$/);
  assert.equal(lead.match(/<!-- agent-mesh -->/g)?.length, 2);
});
