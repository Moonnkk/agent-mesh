import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { acquireLock, checkCreds, credsSecret, parseConfig, parseWhoamiSid, restrictToCurrentUser, windowsTool, writePrivateJson } from "../src/state.ts";
import { tempDir } from "./temp-dir.ts";

const tmp = () => tempDir("am-state-");

const base = { work_room: "!w:x", allowed_agents: ["@claude-lead:x"], allowed_humans: ["@monk:x"] };

test("config: transport defaults to matrix, anything else than matrix/discord is fatal", () => {
  assert.equal(parseConfig(base).transport, "matrix");
  assert.equal(parseConfig({ ...base, transport: "matrix" }).transport, "matrix");
  assert.throws(() => parseConfig({ ...base, transport: "slack" }), /"transport" must be "matrix" or "discord", not "slack"/);
  assert.throws(() => parseConfig({ ...base, transport: 1 }), /"transport" must be/);
  const discord = parseConfig({ transport: "discord", guild_id: "111111111111111111", work_room: "222222222222222222", allowed_agents: ["444444444444444444"], allowed_humans: [] });
  assert.equal(discord.transport, "discord");
  assert.equal(discord.guildId, "111111111111111111");
});

test("config: every allowlisted ID must be a user ID of the transport (§3.2)", () => {
  assert.deepEqual(parseConfig(base).allowedAgents, ["@claude-lead:x"]);
  assert.throws(() => parseConfig({ ...base, allowed_humans: ["@monk:x", "monk"] }), /"allowed_humans" contains "monk", which is not valid\. Use Matrix user IDs/);
  assert.throws(() => parseConfig({ ...base, allowed_agents: [42] }), /"allowed_agents" contains 42/);
  assert.throws(() => parseConfig({ ...base, allowed_agents: "@claude-lead:x" }), /"allowed_agents" must be a list/);
  assert.throws(() => parseConfig({ ...base, transport: "discord" }), /contains "@claude-lead:x", which is not valid\. Use Discord user IDs/);
  assert.deepEqual(parseConfig({ work_room: "!w:x" }).allowedHumans, []);
  assert.throws(() => parseConfig({}), /"work_room" is required/);
});

test("config: limits must be whole numbers in range; a bad one is fatal, a missing one keeps its default (review M2)", () => {
  const d = parseConfig(base);
  assert.deepEqual([d.maxHops, d.sendRatePerMin, d.debounceMs, d.maxBacklog, d.heartbeatIntervalS, d.handoffAtPct], [6, 10, 1500, 10, 300, 90]);
  const ranges: [string, number, number][] = [
    ["max_hops", 1, 20],
    ["send_rate_per_min", 1, 120],
    ["debounce_ms", 0, 60_000],
    ["max_backlog", 1, 1000],
    ["heartbeat_interval_s", 30, 3600],
    ["handoff_at_pct", 1, 1000],
  ];
  for (const [key, min, max] of ranges) {
    assert.doesNotThrow(() => parseConfig({ ...base, [key]: min }), key);
    assert.doesNotThrow(() => parseConfig({ ...base, [key]: max }), key);
    for (const bad of ["six", "6", null, true, [], {}, 2.5, Number.NaN, min - 1, max + 1]) {
      assert.throws(
        () => parseConfig({ ...base, [key]: bad }),
        (e: Error) => e.message.includes(`"${key}" must be a whole number from ${min} to ${max}, not ${JSON.stringify(bad)}`),
        `${key}=${JSON.stringify(bad)}`,
      );
    }
  }
  assert.equal(parseConfig({ ...base, handoff_at_pct: 101 }).handoffAtPct, 101); // above 100 turns the warning off
});

test("creds: transport defaults to matrix and must match config.json", () => {
  const matrix = { homeserverUrl: "https://m", userId: "@b:x", deviceId: "D", accessToken: "tok" };
  assert.equal(credsSecret(checkCreds(matrix, "matrix")), "tok");
  assert.equal(checkCreds({ ...matrix, transport: "matrix" }, "matrix").userId, "@b:x");
  assert.throws(() => checkCreds(matrix, "discord"), /is for matrix, but config\.json says "transport": "discord"/);
  const discord = { transport: "discord", token: "t0k", applicationId: "1", userId: "2" };
  assert.equal(credsSecret(checkCreds(discord, "discord")), "t0k");
  assert.throws(() => checkCreds(discord, "matrix"), /is for discord, but config\.json says "transport": "matrix"/);
  assert.throws(() => checkCreds({ ...matrix, transport: "irc" }, "matrix"), /"transport" must be/);
  assert.throws(() => checkCreds(null, "matrix"), /not a JSON object/);
});

test("lock: takes channel.lock and the old crypto.lock, releases both", () => {
  const dir = tmp();
  const files = [path.join(dir, "channel.lock"), path.join(dir, "crypto.lock")];
  const release = acquireLock(files);
  for (const f of files) assert.equal(fs.readFileSync(f, "utf8"), String(process.pid));
  assert.throws(() => acquireLock(files), /in use by process/); // this process is alive
  release();
  for (const f of files) assert.equal(fs.existsSync(f), false);
});

test("lock: an old channel holding only crypto.lock keeps a new one out; stale locks are taken over", () => {
  const dir = tmp();
  const files = [path.join(dir, "channel.lock"), path.join(dir, "crypto.lock")];
  fs.writeFileSync(files[1], String(process.pid)); // an old (0.5) process: alive, only the old lock
  assert.throws(() => acquireLock(files), /in use by process/);
  assert.equal(fs.existsSync(files[0]), false, "the new lock isn't left behind");

  fs.writeFileSync(files[0], "999999999"); // no such process
  fs.writeFileSync(files[1], "not a pid");
  const release = acquireLock(files);
  for (const f of files) assert.equal(fs.readFileSync(f, "utf8"), String(process.pid));
  release();
});

test("whoami output gives the user's SID", () => {
  assert.equal(parseWhoamiSid('"desktop-1\\\\alice","S-1-5-21-1111111111-2222222222-3333333333-1001"\r\n'), "S-1-5-21-1111111111-2222222222-3333333333-1001");
  assert.equal(parseWhoamiSid(""), undefined);
});

test("private files are restricted to the current user after every write (§3.5)", () => {
  const file = path.join(tmp(), "creds.json");
  writePrivateJson(file, { accessToken: "a" });
  writePrivateJson(file, { accessToken: "b" }); // rewritten: still restricted
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { accessToken: "b" });
  if (process.platform === "win32") {
    // The ACL as SDDL (SIDs, not localized names). Protected (no inheritance), no inherited entries, and nobody
    // besides this user, SYSTEM and Administrators. The last two can appear as explicit entries when the process
    // runs elevated (the token's default ACL, e.g. on CI runners); like OpenSSH for private keys, that's accepted.
    const saved = path.join(tmp(), "acl.txt");
    assert.equal(spawnSync(windowsTool("icacls.exe"), [file, "/save", saved], { encoding: "utf8" }).status, 0);
    const sddl = fs.readFileSync(saved, "utf16le");
    const me = parseWhoamiSid(spawnSync(windowsTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).stdout);
    assert.match(sddl, /D:P/, `protected DACL:\n${sddl}`);
    const aces = [...sddl.matchAll(/\(([^;()]*);([^;()]*);[^;()]*;[^;()]*;[^;()]*;([^;()]+)\)/g)];
    // SDDL writes the built-in Administrator account (RID 500, the CI runner's user) as "LA".
    const isMe = (sid: string) => sid === me || (sid === "LA" && Boolean(me?.endsWith("-500")));
    assert.ok(aces.some((a) => isMe(a[3])), `an entry for the current user:\n${sddl}`);
    for (const [ace, , flags, sid] of aces) {
      assert.doesNotMatch(flags, /ID/, `not inherited: ${ace}`);
      assert.ok(isMe(sid) || ["SY", "BA", "S-1-5-18", "S-1-5-32-544"].includes(sid), `only the user, SYSTEM, Administrators: ${ace}`);
    }
  } else {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

test("failing to restrict a file warns instead of crashing", () => {
  const missing = path.join(tmp(), "nope.json");
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    assert.equal(restrictToCurrentUser(missing, "linux"), false);
  } finally {
    console.error = original;
  }
  assert.match(String(errors[0]), /couldn't restrict .*nope\.json/);
});

test("lock: of several processes that find a stale lock, one gets it", async () => {
  const dir = tmp();
  const script = path.join(dir, "take.mjs");
  const url = new URL("../src/state.ts", import.meta.url).href;
  // All wait for the same moment, then hold the lock until the end.
  fs.writeFileSync(script, `import { acquireLock } from ${JSON.stringify(url)};
const [file, at] = process.argv.slice(2);
while (Date.now() < Number(at));
try { acquireLock([file]); console.log("got"); } catch { console.log("no"); }
await new Promise((r) => setTimeout(r, 1500));`);
  const lock = path.join(dir, "x.lock");
  fs.writeFileSync(lock, "999999999");
  const at = String(Date.now() + 2500);
  const out = await Promise.all(Array.from({ length: 4 }, () => new Promise<string>((resolve) => execFile(process.execPath, [script, lock, at], (_e, stdout) => resolve(stdout.trim())))));
  assert.equal(out.filter((o) => o === "got").length, 1, out.join());
  assert.equal(fs.existsSync(`${lock}.takeover`), false);
});
