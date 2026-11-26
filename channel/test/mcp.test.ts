// End-to-end over stdio, the way Claude Code talks to the server: handshake, channel
// capability, `notifications/claude/channel` events and the tools (selftest mode, no Matrix).
import assert from "node:assert/strict";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/index.ts");
const client = new Client({ name: "test", version: "0" });
const received: any[] = [];

const text = (r: any) => r.content.map((c: any) => c.text).join("");

before(async () => {
  client.fallbackNotificationHandler = async (n) => void received.push(n);
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { ...(process.env as Record<string, string>), AGENT_MESH_SELFTEST: "1" },
      stderr: "pipe",
    }),
  );
  for (let i = 0; i < 40 && !received.length; i++) await sleep(50);
});

after(async () => {
  await client.close();
});

test("declares claude/channel and tools", async () => {
  const caps = client.getServerCapabilities();
  assert.deepEqual(caps?.experimental?.["claude/channel"], {});
  assert.ok(caps?.tools);
  assert.match(client.getInstructions() ?? "", /mesh_send/);
  assert.match(client.getInstructions() ?? "", /source="mesh"/);
  assert.equal(client.getServerVersion()?.name, "mesh");
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["agent_status", "mesh_history", "mesh_send"]);
});

test("agent_status shows agents and account pools", async () => {
  const r = text(await client.callTool({ name: "agent_status", arguments: {} }));
  assert.match(r, /@agent:example.org \[worker, account alice\]: idle/);
  assert.match(r, /@other-agent:example.org \[lead, lead, account bob\]: busy/);
  assert.match(r, /- alice: 5h 20%, 7d 30% → can take work/);
  assert.match(r, /- bob: 5h 85%, 7d 40% → not eligible \(5h window at 85%\)/);
});

test("pushes only addressed messages, batched", () => {
  assert.equal(received.length, 1);
  assert.equal(received[0].method, "notifications/claude/channel");
  assert.equal(received[0].params.meta.count, "2");
  assert.match(received[0].params.content, /@human:example.org: @agent selftest ping/);
  assert.match(received[0].params.content, /@other-agent:example.org: @agent please review/);
  assert.equal(received[0].params.meta.payload, "{&quot;branch&quot;:&quot;task/review&quot;}");
  assert.doesNotMatch(received[0].params.content, /task\/review/);
});

test("mesh_send defaults to the last message: its sender, thread and hops + 1", async () => {
  const r = await client.callTool({ name: "mesh_send", arguments: { text: "looking at it" } });
  assert.equal(r.isError, undefined);
  assert.equal(text(r), "Sent $sent1 (thread: $task1, reply to: $fromagent, to: @other-agent:example.org, hops: 3)");
});

test("mesh_send to a human message restarts hops at 1", async () => {
  const r = await client.callTool({ name: "mesh_send", arguments: { text: "pong", reply_to: "$selftest" } });
  assert.equal(text(r), "Sent $sent2 (thread: none, reply to: $selftest, to: @human:example.org, hops: 1)");
});

test("mesh_send only addresses allowlisted users, and refuses tokens and big payloads", async () => {
  const stranger = await client.callTool({ name: "mesh_send", arguments: { text: "hi", to: ["@ceo:corp.example"] } });
  assert.equal(stranger.isError, true);
  assert.match(text(stranger), /not allowlisted: @ceo:corp\.example/);

  const own = await client.callTool({ name: "mesh_send", arguments: { text: "my token is selftest-own-token-0123456789" } });
  assert.equal(own.isError, true);
  assert.match(text(own), /this bot's own access token.*Nothing was sent/);
  const inPayload = await client.callTool({
    name: "mesh_send",
    arguments: { text: "see payload", payload: { t: "syt_Y2xhdWRl_AbCdEfGhIjKlMnOpQrSt_0a1B2c" } },
  });
  assert.match(text(inPayload), /a Matrix access token/);

  const big = await client.callTool({ name: "mesh_send", arguments: { text: "x", payload: { notes: "x".repeat(1000) } } });
  assert.match(text(big), /payload is longer than 1000/);
});

test("mesh_send validates input and enforces the rate limit", async () => {
  const bad = await client.callTool({ name: "mesh_send", arguments: { text: "x", to: ["not-a-user"] } });
  assert.equal(bad.isError, true);
  await client.callTool({ name: "mesh_send", arguments: { text: "third" } });
  const limited = await client.callTool({ name: "mesh_send", arguments: { text: "fourth" } });
  assert.equal(limited.isError, true);
  assert.match(text(limited), /Rate limit/);
});

test("mesh_history clamps the limit", async () => {
  const r = await client.callTool({ name: "mesh_history", arguments: { task_id: "$task1", limit: 500 } });
  assert.equal(text(r), "(selftest history: task $task1, limit 50)");
});
