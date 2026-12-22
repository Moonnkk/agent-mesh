// init-project --agent antigravity, and the pieces it writes (docs/antigravity.md §5).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { acpStartScript, AGENTS_END, AGENTS_START, findAgy, mergeAgentsRules } from "../src/scaffold-acp.ts";
import { tempDir } from "./temp-dir.ts";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/init-project.ts");
const tmp = () => fs.realpathSync(tempDir("am-acp-"));
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
const exe = process.platform === "win32" ? "agy.exe" : "agy";

// A machine of its own: empty user profile (no ~/.gemini), a fake agy.
function machine(config: Record<string, unknown> | undefined) {
  const project = tmp();
  const home = tmp();
  const profile = tmp();
  const agy = path.join(tmp(), exe);
  fs.writeFileSync(agy, "");
  if (config) fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ acp_command: agy, ...config }));
  const run = (...extra: string[]) =>
    spawnSync(process.execPath, [script, project, "--home", home, ...extra], {
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, AGENT_MESH_HOME: "", HOME: profile, USERPROFILE: profile },
    });
  return { project, home, profile, agy, run };
}

const discord = { transport: "discord", guild_id: "100000000000000001", work_room: "100000000000000002", allowed_humans: ["100000000000000003"] };

test("init-project --agent antigravity: AGENTS.md rules, config keys, start script in the state folder", () => {
  const m = machine(discord);
  fs.mkdirSync(path.join(m.project, ".git", "info"), { recursive: true });
  const r = m.run("--agent", "antigravity");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /would refuse/);

  const rules = fs.readFileSync(path.join(m.project, "AGENTS.md"), "utf8");
  assert.ok(rules.startsWith(AGENTS_START));
  assert.match(rules, /Your final answer of each turn is posted for you/);
  const config = readJson(path.join(m.home, "config.json"));
  assert.equal(config.agent, "antigravity");
  assert.equal(config.acp_command, m.agy);

  // Nothing for Claude Code, and no launcher in the project (AG-H1).
  for (const f of [".mcp.json", ".claude", "CLAUDE.local.md", "start-agent.cmd", "start-agent.sh"]) assert.ok(!fs.existsSync(path.join(m.project, f)), f);
  const start = fs.readFileSync(path.join(m.home, process.platform === "win32" ? "start-agent.cmd" : "start-agent.sh"), "utf8");
  assert.ok(start.includes(m.project) && start.includes(m.home) && start.includes("acp-runner.ts"));
  assert.match(fs.readFileSync(path.join(m.project, ".git", "info", "exclude"), "utf8"), /^\/AGENTS\.md$/m);
  assert.match(fs.readFileSync(path.join(m.project, ".git", "info", "exclude"), "utf8"), /^\/\.agents\/agents\/agent-mesh\.md$/m);
  assert.match(fs.readFileSync(path.join(m.project, ".agents", "agents", "agent-mesh.md"), "utf8"), /^tools: \[read_file, edit_file, write_file\]$/m);

  // A rerun keeps the owner's own AGENTS.md text and replaces only our block; config.json says antigravity now.
  fs.writeFileSync(path.join(m.project, "AGENTS.md"), "# My rules\n\nBe brief.\n\n" + rules.replace("Your final answer", "OLD"));
  assert.equal(m.run().status, 0);
  const again = fs.readFileSync(path.join(m.project, "AGENTS.md"), "utf8");
  assert.ok(again.startsWith("# My rules\n\nBe brief.\n\n"));
  assert.doesNotMatch(again, /OLD/);
  assert.equal(again.split(AGENTS_START).length, 2);
});

test("init-project --agent antigravity shows what the runner would refuse", () => {
  const m = machine({ ...discord, allowed_humans: ["100000000000000003", "100000000000000004"] });
  fs.mkdirSync(path.join(m.profile, ".gemini", "antigravity-cli"), { recursive: true });
  fs.writeFileSync(path.join(m.profile, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ permissions: { allow: ["run_command(*)"] } }));
  const r = m.run("--agent", "antigravity");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /would refuse[\s\S]*exactly one[\s\S]*permissions\.allow/);
});

test("init-project --agent antigravity needs a Discord config; a Claude agent can't reuse it", () => {
  assert.match(machine(undefined).run("--agent", "antigravity").stderr, /Run `npm run setup` first/);
  assert.match(machine({ work_room: "!r:example.org" }).run("--agent", "antigravity").stderr, /Discord only/);
  assert.match(machine({ ...discord, agent: "antigravity" }).run("--agent", "claude-code").stderr, /set up for an Antigravity agent/);
  assert.match(machine(discord).run("--agent", "gemini").stderr, /--agent must be/);
});

test("init-project --agent antigravity: the agent file gets the shell only with acp_commands", () => {
  const m = machine({ ...discord, acp_commands: ["git status"] });
  const outsideRepo = m.run("--agent", "antigravity");
  assert.match(outsideRepo.stdout + outsideRepo.stderr, /not the top folder of a git repository/);
  fs.mkdirSync(path.join(m.project, ".git", "info"), { recursive: true });
  const r = m.run("--agent", "antigravity");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /the file tools and 1 shell command\(s\) from acp_commands/);
  const profile = fs.readFileSync(path.join(m.project, ".agents", "agents", "agent-mesh.md"), "utf8");
  assert.match(profile, /^tools: \[read_file, edit_file, write_file, run_command\]$/m);
  assert.match(profile, /^- `git status`$/m);
});

test("AGENTS.md block: appended, replaced between the markers", () => {
  assert.equal(mergeAgentsRules(undefined, "R1\n"), `${AGENTS_START}\nR1\n${AGENTS_END}\n`);
  const once = mergeAgentsRules("# Mine\n", "R1");
  assert.equal(once, `# Mine\n\n${AGENTS_START}\nR1\n${AGENTS_END}\n`);
  assert.equal(mergeAgentsRules(once + "after\n", "R2"), `# Mine\n\n${AGENTS_START}\nR2\n${AGENTS_END}\nafter\n`);
});

test("findAgy resolves the winget link to agy.exe, never a .cmd shim", () => {
  const files = new Set(["C:\\tools\\agy.cmd", "C:\\L\\Microsoft\\WinGet\\Links\\agy.exe", "C:\\L\\Microsoft\\WinGet\\Packages\\Google.AntigravityCLI_x\\agy.exe"]);
  const o = {
    platform: "win32",
    pathVar: "C:\\tools;C:\\L\\Microsoft\\WinGet\\Links",
    home: "C:\\Users\\a",
    localAppData: "C:\\L",
    exists: (f: string) => files.has(f),
    realpath: (f: string) => (f.includes("Links") ? "C:\\L\\Microsoft\\WinGet\\Packages\\Google.AntigravityCLI_x\\agy.exe" : f),
    readdir: () => ["Google.AntigravityCLI_x", "Other.App"],
  };
  assert.equal(findAgy(o), "C:\\L\\Microsoft\\WinGet\\Packages\\Google.AntigravityCLI_x\\agy.exe");
  files.delete("C:\\L\\Microsoft\\WinGet\\Links\\agy.exe");
  assert.equal(findAgy({ ...o, pathVar: "C:\\tools" }), "C:\\L\\Microsoft\\WinGet\\Packages\\Google.AntigravityCLI_x\\agy.exe");
  assert.equal(findAgy({ ...o, pathVar: "C:\\tools", readdir: () => [] }), undefined);
  assert.equal(findAgy({ platform: "linux", pathVar: "/usr/bin", home: "/h", exists: (f) => f === "/h/.local/bin/agy", realpath: (f) => f, readdir: () => [] }), "/h/.local/bin/agy");
});

test("start scripts: absolute node and runner, the project and the state folder, no shell tricks", () => {
  const o = { node: "C:\\node\\node.exe", runner: "C:\\mesh\\channel\\src\\acp-runner.ts", project: "C:\\work\\p", stateDir: "C:\\Users\\a\\.agent-mesh" };
  const win = acpStartScript("win32", o);
  assert.equal(win.name, "start-agent.cmd");
  assert.match(win.content, /\r\nif not defined AGENT_MESH_NO_PROMPT \(\r\n  set "AGENT_MESH_NO_PROMPT=1"\r\n  call "%~f0" %\* <nul\r\n  goto :eof\r\n\)\r\n/);
  assert.match(win.content, /set "AGENT_MESH_HOME=C:\\Users\\a\\\.agent-mesh"\r\n"C:\\node\\node\.exe" "C:\\mesh\\channel\\src\\acp-runner\.ts" --project "C:\\work\\p" %\*\r\n$/);
  const sh = acpStartScript("linux", { node: "/usr/bin/node", runner: "/m/acp-runner.ts", project: "/w/p", stateDir: "/h/.agent-mesh" });
  assert.match(sh.content, /^AGENT_MESH_HOME='\/h\/\.agent-mesh' exec '\/usr\/bin\/node' '\/m\/acp-runner\.ts' --project '\/w\/p' "\$@"$/m);
  assert.throws(() => acpStartScript("win32", { ...o, project: 'C:\\a"&calc&"' }), /quotes/);
});
