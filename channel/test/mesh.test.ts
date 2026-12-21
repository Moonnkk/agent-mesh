// startMesh (docs/antigravity.md §3.1, A1): the shared core of both entry points, with a fake transport.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { tempDir } from "./temp-dir.ts";

const home = tempDir("mesh-test-");
process.env.AGENT_MESH_HOME = home;
const { startMesh, ConfigError } = await import("../src/mesh.ts");
const { paths } = await import("../src/state.ts");

const ME = "111111111111111111";
const OWNER = "222222222222222222";
const STRANGER = "333333333333333333";
const ROOM = "444444444444444444";

fs.writeFileSync(paths.config, JSON.stringify({ transport: "discord", guild_id: "555555555555555555", work_room: ROOM, allowed_humans: [OWNER], debounce_ms: 0 }));
fs.writeFileSync(paths.creds, JSON.stringify({ transport: "discord", token: "fake-token-for-tests", applicationId: ME, userId: ME }));

function fakeFactories(opts: { failStart?: boolean } = {}) {
  const made: { handlers?: any; stopped: boolean; sent: any[] } = { stopped: false, sent: [] };
  const transport = {
    kind: "discord" as const,
    me: ME,
    workRoomId: ROOM,
    maxText: 2000,
    async start(h: any) {
      if (opts.failStart) throw new Error("gateway refused");
      made.handlers = h;
    },
    async send(req: any) {
      made.sent.push(req);
      return "666666666666666666";
    },
    async sendHeartbeat() {},
    async history() {
      return "";
    },
    stop() {
      made.stopped = true;
    },
  };
  return { made, factories: { matrix: async () => transport as any, discord: async () => transport as any } };
}

const msg = (eventId: string, sender: string, body: string, mentions: string[]) => ({ roomId: ROOM, eventId, sender, body, ts: Date.now(), encrypted: false, mentions });

test("delivers allowlisted mentions, drops the rest, and cleans up on stop", async () => {
  const { made, factories } = fakeFactories();
  const delivered: any[] = [];
  const mesh = await startMesh({ version: "test", deliver: async (p) => void delivered.push(p), onFatal: () => {}, factories });
  assert.ok(fs.existsSync(paths.lock), "takes the lock");
  assert.equal(made.handlers.onMessage(msg("700000000000000001", STRANGER, "hi", [ME])), undefined);
  const done = made.handlers.onMessage(msg("700000000000000002", OWNER, "<@111111111111111111> hi", [ME]));
  assert.equal(await done, true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].meta.sender, OWNER);
  assert.equal(mesh.conversation.last?.eventId, "700000000000000002");
  await mesh.stop();
  assert.ok(made.stopped);
  assert.ok(!fs.existsSync(paths.lock), "releases the lock");
});

test("checkConfig can refuse before anything connects", async () => {
  const { made, factories } = fakeFactories();
  await assert.rejects(
    startMesh({
      version: "test",
      deliver: async () => {},
      onFatal: () => {},
      factories,
      checkConfig: () => {
        throw new ConfigError("not for this agent");
      },
    }),
    /not for this agent/,
  );
  assert.equal(made.handlers, undefined);
  assert.ok(!fs.existsSync(paths.lock));
});

test("a transport that fails to start releases the lock", async () => {
  const { made, factories } = fakeFactories({ failStart: true });
  await assert.rejects(startMesh({ version: "test", deliver: async () => {}, onFatal: () => {}, factories }), /gateway refused/);
  assert.ok(made.stopped);
  assert.ok(!fs.existsSync(paths.lock));
});

test("a broken config is a ConfigError", async () => {
  const saved = fs.readFileSync(paths.config, "utf8");
  fs.writeFileSync(paths.config, JSON.stringify({ transport: "discord" }));
  try {
    await assert.rejects(startMesh({ version: "test", deliver: async () => {}, onFatal: () => {} }), (e) => e instanceof ConfigError && /work_room/.test(e.message));
  } finally {
    fs.writeFileSync(paths.config, saved);
  }
});

test.after(() => fs.rmSync(home, { recursive: true, force: true }));
