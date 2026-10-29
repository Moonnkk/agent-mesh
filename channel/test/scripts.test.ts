// The statusline and hook commands, run as Claude Code runs them: JSON on stdin, a temp --home.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const run = (script: string, args: string[], input = "") =>
  spawnSync(process.execPath, [path.join(src, script), ...args], { input, encoding: "utf8", timeout: 10_000 });

test("statusline saves rate limits and prints a short line", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-"));
  const input = JSON.stringify({
    model: { display_name: "Opus 5.5" },
    context_window: { used_percentage: 12.4 },
    rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 1738425600 }, seven_day: { used_percentage: 41.2, resets_at: 1738857600 } },
  });
  const r = run("statusline.ts", ["--home", home], input);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "Opus 5.5 · ctx 12% · 5h 24% · 7d 41%");
  const usage = JSON.parse(fs.readFileSync(path.join(home, "usage.json"), "utf8"));
  assert.deepEqual(usage.five_hour, { used_percentage: 23.5, resets_at: 1738425600 });
  assert.equal(usage.model, "Opus 5.5");
  assert.ok(Date.now() - usage.ts < 60_000);
});

test("statusline keeps the last usage when limits are missing", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-"));
  fs.writeFileSync(path.join(home, "usage.json"), JSON.stringify({ ts: 1 }));
  const r = run("statusline.ts", ["--home", home], JSON.stringify({ model: { display_name: "Sonnet" } }));
  assert.equal(r.stdout.trim(), "Sonnet");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "usage.json"), "utf8")), { ts: 1 });
  assert.equal(run("statusline.ts", ["--home", home], "not json").status, 0);
});

test("hook records busy/idle and never fails", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "am-"));
  assert.equal(run("hook-state.ts", ["busy", "--home", home], "{}").status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "state.json"), "utf8")).state, "busy");
  assert.equal(run("hook-state.ts", ["idle", "--home", home], "{}").status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "state.json"), "utf8")).state, "idle");
  const r = run("hook-state.ts", ["bogus", "--home", home], "{}");
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});
