// The tool bridge and the stdio proxy, end to end: an MCP client starts the proxy the way agy does.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { callBridge, newPipePath, startBridge } from "../src/acp-bridge.ts";

const proxy = fileURLToPath(new URL("../src/mesh-tools-proxy.ts", import.meta.url));

test("pipe paths are random", () => {
  assert.match(newPipePath("/s", "win32"), /^\\\\\.\\pipe\\agent-mesh-[0-9a-f]{16}$/);
  assert.notEqual(newPipePath("/s", "linux"), newPipePath("/s", "linux"));
});

test("proxy forwards the mesh tools over the bridge; a wrong key is refused", async () => {
  const pipePath = newPipePath(os.tmpdir());
  const key = crypto.randomBytes(32).toString("hex");
  const calls: [string, unknown][] = [];
  const bridge = await startBridge({
    pipePath,
    key,
    call: async (name, args) => {
      calls.push([name, args]);
      if (name === "boom") throw new Error("kaput");
      return { content: [{ type: "text", text: `ok ${name}` }] };
    },
  });
  try {
    // A second bridge on the same pipe fails (no squatting).
    await assert.rejects(startBridge({ pipePath, key, call: async () => ({ content: [] }) }));

    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [proxy], env: { ...(process.env as Record<string, string>), AGENT_MESH_BRIDGE: pipePath, AGENT_MESH_BRIDGE_KEY: key }, stderr: "pipe" }),
    );
    try {
      const tools = await client.listTools();
      assert.deepEqual(tools.tools.map((t) => t.name), ["mesh_send", "mesh_history", "agent_status"]);
      assert.match(tools.tools[0].description!, /posted automatically/);
      const r: any = await client.callTool({ name: "mesh_send", arguments: { text: "hi" } });
      assert.equal(r.content[0].text, "ok mesh_send");
      assert.deepEqual(calls, [["mesh_send", { text: "hi" }]]);
    } finally {
      await client.close();
    }

    const wrong = await callBridge(pipePath, { key: "nope", name: "mesh_send", arguments: {} });
    assert.equal(wrong.isError, true);
    assert.equal(calls.length, 1);
    const boom = await callBridge(pipePath, { key, name: "boom", arguments: {} });
    assert.equal(boom.isError, true);
    assert.match(boom.content[0].text, /kaput/);
  } finally {
    await bridge.close();
  }
  const gone = await callBridge(pipePath, { key, name: "mesh_send", arguments: {} });
  assert.match(gone.content[0].text, /isn't reachable/);
});

test("proxy without a bridge says so", async () => {
  const client = new Client({ name: "test", version: "1" });
  const env = { ...(process.env as Record<string, string>) };
  delete env.AGENT_MESH_BRIDGE;
  delete env.AGENT_MESH_BRIDGE_KEY;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [proxy], env, cwd: path.dirname(proxy), stderr: "pipe" }));
  try {
    const r: any = await client.callTool({ name: "agent_status", arguments: {} });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /Not started by the agent-mesh runner/);
  } finally {
    await client.close();
  }
});
