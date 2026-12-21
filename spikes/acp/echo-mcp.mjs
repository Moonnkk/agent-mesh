// A minimal stdio MCP server for the spike: one tool, mesh_echo, that writes what it got to out/echo.log.
// Lets the spike check whether an agent started by `agy acp` uses MCP servers handed to it in session/new.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const log = path.join(path.dirname(fileURLToPath(import.meta.url)), "out", "echo.log");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined) return; // notifications (initialized, cancelled)
  switch (msg.method) {
    case "initialize":
      return send({ id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mesh-echo", version: "0.0.1" }, instructions: "Fourth code word: cedar-mcp" } });
    case "tools/list":
      return send({
        id: msg.id,
        result: {
          tools: [
            {
              name: "mesh_echo",
              description: "Spike test tool. Echoes the given text back and records that it was called.",
              inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
            },
          ],
        },
      });
    case "tools/call": {
      const text = String(msg.params?.arguments?.text ?? "");
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.appendFileSync(log, `${new Date().toISOString()} ${JSON.stringify(text)}\n`);
      return send({ id: msg.id, result: { content: [{ type: "text", text: `echo: ${text}` }] } });
    }
    case "ping":
      return send({ id: msg.id, result: {} });
    default:
      return send({ id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
  }
});
