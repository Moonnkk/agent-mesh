// init-project, run as a user runs it, against temp folders.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./temp-dir.ts";
import {
  findClaude,
  isOldMeshServer,
  mergeMcp,
  mergeRules,
  mergeSettings,
  OLD_TOOL_PERMISSIONS,
  oldPermissionsIn,
  permissionPath,
  startScript,
  startsOldServer,
  stateDenyRules,
  TOOL_PERMISSIONS,
  type ScaffoldOptions,
} from "../src/scaffold.ts";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/init-project.ts");
const tmp = () => tempDir("am-init-");
const run = (args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10_000, env: { ...process.env, AGENT_MESH_HOME: "" } });
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

const opts: ScaffoldOptions = { channelDir: "C:\\mesh\\channel", agentsDir: "C:\\mesh\\agents", home: "C:\\Users\\a b\\.agent-mesh", stateDir: "C:\\Users\\a b\\.agent-mesh", lead: false };

test("init-project writes the server, settings and worker rules", () => {
  const project = tmp();
  const home = tmp();
  const r = run([project, "--home", home]);
  assert.equal(r.status, 0, r.stderr);

  const mcp = readJson(path.join(project, ".mcp.json"));
  assert.equal(mcp.mcpServers.mesh.command, "node");
  assert.match(mcp.mcpServers.mesh.args[0], /\/channel\/src\/index\.ts$/);
  assert.ok(fs.existsSync(mcp.mcpServers.mesh.args[0]));
  assert.equal(mcp.mcpServers.mesh.env.AGENT_MESH_HOME, home.replaceAll("\\", "/"));

  const settings = readJson(path.join(project, ".claude/settings.local.json"));
  assert.deepEqual(settings.permissions.allow, TOOL_PERMISSIONS);
  assert.deepEqual(settings.permissions.deny, stateDenyRules(path.resolve(home)));
  assert.match(settings.permissions.deny[0], /^Read\(\/\/.*\/\*\*\)$/);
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

  assert.deepEqual(Object.keys(readJson(path.join(project, ".mcp.json")).mcpServers), ["other", "mesh"]);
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
  assert.match(fs.readFileSync(path.join(project, startName), "utf8"), /--dangerously-load-development-channels server:mesh/);
  assert.match(r.stdout, /start-agent\.(cmd|sh)\n/);

  fs.writeFileSync(path.join(project, startName), "my own script\n");
  assert.match(run([project, "--home", tmp()]).stdout, /kept start-agent/);
  assert.equal(fs.readFileSync(path.join(project, startName), "utf8"), "my own script\n");
});

test("start script per platform, with the claude command that was found", () => {
  const win = startScript("win32", "C:\\Users\\a b\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe");
  assert.equal(win.name, "start-agent.cmd");
  assert.match(win.content, /\r\nset "NoDefaultCurrentDirectoryInExePath=1"\r\ncd /, "a claude.vbs in the project isn't started");
  assert.match(win.content, /\r\ncd \/d "%~dp0"\r\ncall "C:\\Users\\a b\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude\.exe" --dangerously-load-development-channels server:mesh %\*\r\n$/);
  const sh = startScript("linux", "claude");
  assert.equal(sh.name, "start-agent.sh");
  assert.match(sh.content, /^#!\/bin\/sh\n.*\ncd "\$\(dirname "\$0"\)" && exec "claude" --dangerously-load-development-channels server:mesh "\$@"\n$/);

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
  const r = run([project, "--home", tmp()]); // not the real ~/.agent-mesh, whose config may be anything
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
  const { settings, replacedStatusLine, removedPermissions } = mergeSettings(existing, opts);
  assert.equal(settings.model, "opus");
  assert.deepEqual(settings.permissions.allow, ["Bash(npm test)", "mcp__mesh__mesh_send", "mcp__mesh__mesh_history", "mcp__mesh__agent_status"]);
  assert.deepEqual(removedPermissions, ["mcp__matrix__matrix_send"]);
  assert.deepEqual(settings.permissions.deny, ["Read(.env)", "Read(//c/Users/a b/.agent-mesh/**)", "Edit(//c/Users/a b/.agent-mesh/**)"]);
  assert.deepEqual(mergeSettings(settings, opts).settings.permissions, settings.permissions); // rerun: no duplicates
  assert.equal(replacedStatusLine, "my-statusline.sh");
  assert.equal(settings.statusLine.command, 'node "C:/mesh/channel/src/statusline.ts" --home "C:/Users/a b/.agent-mesh"');
  assert.deepEqual(settings.hooks.PreToolUse.map((e: any) => e.hooks[0].command), ["lint.sh", 'node "C:/mesh/channel/src/hook-state.ts" busy --home "C:/Users/a b/.agent-mesh"']);
  assert.equal(settings.hooks.PostToolUse.length, 1);
  assert.equal(settings.hooks.Stop.length, 1);
  assert.equal(mergeSettings(settings, opts).replacedStatusLine, undefined);
});

test("deny rules use Claude Code's absolute path syntax for the bot state folder (§3.5)", () => {
  assert.equal(permissionPath("C:\\Users\\a b\\.agent-mesh"), "//c/Users/a b/.agent-mesh");
  assert.equal(permissionPath("D:/state/"), "//d/state");
  assert.equal(permissionPath("/home/anna/.agent-mesh-lead"), "//home/anna/.agent-mesh-lead");
  assert.equal(permissionPath("/home/anna/odd[1]*"), "//home/anna/odd\\[1\\]\\*");
  assert.deepEqual(stateDenyRules("/home/anna/.agent-mesh"), ["Read(//home/anna/.agent-mesh/**)", "Edit(//home/anna/.agent-mesh/**)"]);
});

test("migration: only our old `matrix` server and the three old permissions are removed (§3.6)", () => {
  assert.ok(isOldMeshServer({ command: "node", args: ["C:/x/agent-mesh/channel/src/index.ts"] }));
  assert.ok(isOldMeshServer({ command: "node", args: ["D:\\other\\channel\\src\\index.ts"] }));
  assert.ok(isOldMeshServer({ command: "node", args: ["elsewhere.js"], env: { AGENT_MESH_HOME: "/s" } }));
  assert.ok(!isOldMeshServer({ command: "npx", args: ["some-matrix-mcp"] }));
  assert.ok(!isOldMeshServer({ command: "node", args: ["channel/src/index.ts.bak"] }));

  const ours = mergeMcp({ mcpServers: { matrix: { command: "node", args: ["C:/x/channel/src/index.ts"] }, other: { command: "x" } } }, opts);
  assert.deepEqual(Object.keys(ours.mcp.mcpServers), ["other", "mesh"]);
  assert.deepEqual([ours.removedOld, ours.foreignOld], [true, false]);
  const foreign = mergeMcp({ mcpServers: { matrix: { command: "npx", args: ["some-matrix-mcp"] } } }, opts);
  assert.deepEqual(Object.keys(foreign.mcp.mcpServers), ["matrix", "mesh"]);
  assert.deepEqual([foreign.removedOld, foreign.foreignOld], [false, true]);

  const before = {
    permissions: { allow: ["mcp__matrix__*", ...OLD_TOOL_PERMISSIONS, "mcp__matrix__other_tool"] },
    enabledMcpjsonServers: ["matrix", "github"],
  };
  const migrated = mergeSettings(before, opts, { dropOldApproval: true });
  assert.deepEqual(migrated.settings.permissions.allow, ["mcp__matrix__*", "mcp__matrix__other_tool", ...TOOL_PERMISSIONS]);
  assert.deepEqual(migrated.removedPermissions, OLD_TOOL_PERMISSIONS);
  assert.deepEqual(migrated.settings.enabledMcpjsonServers, ["github"]);
  assert.equal(migrated.droppedApproval, true);
  assert.deepEqual(mergeSettings(before, opts).settings.enabledMcpjsonServers, ["matrix", "github"]); // a foreign matrix server keeps it

  assert.deepEqual(oldPermissionsIn({ permissions: { allow: ["Bash(ls)", "mcp__matrix__room_history"] } }), ["mcp__matrix__room_history"]);
  assert.deepEqual(oldPermissionsIn(undefined), []);
  assert.ok(startsOldServer("claude --dangerously-load-development-channels server:matrix"));
  assert.ok(!startsOldServer("claude --dangerously-load-development-channels server:mesh"));
});

test("init-project migrates a project set up with the `matrix` names", () => {
  const project = tmp();
  const home = tmp();
  fs.mkdirSync(path.join(project, ".claude"));
  fs.writeFileSync(
    path.join(project, ".mcp.json"),
    JSON.stringify({ mcpServers: { matrix: { command: "node", args: ["D:/old/agent-mesh/channel/src/index.ts"], env: { AGENT_MESH_HOME: "D:/s" } } } }),
  );
  fs.writeFileSync(
    path.join(project, ".claude/settings.local.json"),
    JSON.stringify({ permissions: { allow: ["Bash(npm test)", ...OLD_TOOL_PERMISSIONS] }, enabledMcpjsonServers: ["matrix"] }),
  );
  fs.writeFileSync(path.join(project, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["mcp__matrix__agent_status"] } }));
  const sharedBefore = fs.readFileSync(path.join(project, ".claude/settings.json"), "utf8");

  const r = run([project, "--home", home]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(Object.keys(readJson(path.join(project, ".mcp.json")).mcpServers), ["mesh"]);
  const settings = readJson(path.join(project, ".claude/settings.local.json"));
  assert.deepEqual(settings.permissions.allow, ["Bash(npm test)", ...TOOL_PERMISSIONS]);
  assert.deepEqual(settings.enabledMcpjsonServers, []);
  assert.match(r.stdout, /removed the old `matrix` server/);
  assert.match(r.stdout, /removed the old permissions mcp__matrix__matrix_send, mcp__matrix__room_history, mcp__matrix__agent_status/);
  assert.match(r.stdout, /\.claude\/settings\.json still allows mcp__matrix__agent_status/);
  assert.match(r.stdout, /~\/\.claude\.json may still hold an approval for a server named `matrix`/);
  assert.equal(fs.readFileSync(path.join(project, ".claude/settings.json"), "utf8"), sharedBefore, "only read, never written");

  // A second run has nothing left to migrate.
  const again = run([project, "--home", home]);
  assert.doesNotMatch(again.stdout, /Migrated/);
});

test("init-project warns about someone else's `matrix` server and fails on a kept start script with server:matrix", () => {
  const project = tmp();
  const startName = process.platform === "win32" ? "start-agent.cmd" : "start-agent.sh";
  fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { matrix: { command: "npx", args: ["some-matrix-mcp"] } } }));
  fs.writeFileSync(path.join(project, startName), "claude --dangerously-load-development-channels server:matrix\n");
  const r = run([project, "--home", tmp()]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /server named `matrix` that isn't this channel/);
  assert.match(r.stderr, /still starts `server:matrix`\. Change it to `--dangerously-load-development-channels server:mesh`/);
  assert.deepEqual(Object.keys(readJson(path.join(project, ".mcp.json")).mcpServers), ["matrix", "mesh"]);
  assert.equal(fs.readFileSync(path.join(project, startName), "utf8"), "claude --dangerously-load-development-channels server:matrix\n");
});

test("rules block is replaced in place when the role changes", () => {
  const worker = mergeRules("intro\n", opts);
  const lead = mergeRules(worker + "\noutro\n", { ...opts, lead: true });
  assert.match(lead, /^intro\n\n<!-- agent-mesh -->\n# Agent mesh \(lead\)/);
  assert.match(lead, /@C:\/mesh\/agents\/lead\.md\n\nMesh templates folder: C:\/mesh\/agents\/templates\n<!-- agent-mesh -->\n\noutro\n$/);
  assert.equal(lead.match(/<!-- agent-mesh -->/g)?.length, 2);
});
