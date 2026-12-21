// MCP server (stdio) that an ACP agent such as agy starts from the runner's session/new: it offers the mesh
// tools and forwards each call to the runner over the tool bridge (docs/antigravity.md §3.4).
// Env: AGENT_MESH_BRIDGE (pipe or socket path), AGENT_MESH_BRIDGE_KEY (per-run key). No Discord token here.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { callBridge } from "./acp-bridge.ts";
import { TOOLS } from "./tools.ts";

const pipe = process.env.AGENT_MESH_BRIDGE ?? "";
const key = process.env.AGENT_MESH_BRIDGE_KEY ?? "";

// For Antigravity the final answer is posted automatically (§3.3); mesh_send is for anything else.
const tools = TOOLS.map((t) =>
  t.name === "mesh_send"
    ? { ...t, description: "Post a message in the work room now. Your final answer is posted automatically as a reply; use this only to answer an earlier message, mention someone else, or post while you are still working. " + t.description }
    : t,
);

const server = new Server({ name: "agent-mesh", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools as any }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (!pipe || !key) return { content: [{ type: "text", text: "Not started by the agent-mesh runner." }], isError: true };
  return (await callBridge(pipe, { key, name: req.params.name, arguments: (req.params.arguments ?? {}) as Record<string, unknown> })) as any;
});
await server.connect(new StdioServerTransport());
