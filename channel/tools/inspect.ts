// Dev tool: runs the channel the way Claude Code does (MCP over stdio) and prints
// every event it would deliver to Claude. No Claude Code needed. Connects to whichever
// transport config.json names (Matrix or Discord), exactly like the real channel.
//   npm run inspect            (uses ~/.agent-mesh, or AGENT_MESH_HOME)
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/index.ts");
const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env: process.env as Record<string, string>, stderr: "inherit" });
const client = new Client({ name: "agent-mesh-inspect", version: "0" });

client.fallbackNotificationHandler = async (n: any) => {
  if (n.method !== "notifications/claude/channel") return;
  const attrs = Object.entries(n.params.meta ?? {}).map(([k, v]) => `${k}="${v}"`).join(" ");
  console.log(`\n<channel source="mesh" ${attrs}>\n${n.params.content}\n</channel>`);
};

await client.connect(transport);
const caps = client.getServerCapabilities();
console.log(`[inspect] connected to ${client.getServerVersion()?.name} ${client.getServerVersion()?.version}; channel capability: ${Boolean(caps?.experimental?.["claude/channel"])}`);
console.log("[inspect] waiting for events, Ctrl+C to stop");
process.on("SIGINT", async () => {
  await client.close();
  process.exit(0);
});
