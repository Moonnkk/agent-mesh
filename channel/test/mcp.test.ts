// End-to-end over stdio, the way Claude Code talks to the server: handshake,
// channel capability, and a `notifications/claude/channel` event (selftest mode, no Matrix).
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/index.ts");

test("declares claude/channel and pushes only the addressed message", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...(process.env as Record<string, string>), AGENT_MESH_SELFTEST: "1" },
    stderr: "pipe",
  });
  const client = new Client({ name: "test", version: "0" });
  const received: any[] = [];
  client.fallbackNotificationHandler = async (n) => void received.push(n);

  await client.connect(transport);
  try {
    assert.deepEqual(client.getServerCapabilities()?.experimental?.["claude/channel"], {});
    assert.match(client.getInstructions() ?? "", /<channel source="matrix"/);

    for (let i = 0; i < 40 && !received.length; i++) await sleep(50);
    assert.equal(received.length, 1);
    assert.equal(received[0].method, "notifications/claude/channel");
    assert.equal(received[0].params.content, "@agent selftest ping");
    assert.equal(received[0].params.meta.sender, "@human:example.org");
  } finally {
    await client.close();
  }
});
