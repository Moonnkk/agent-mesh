// Tool bridge between the mesh-tools proxy (started by the agent) and the runner, which owns the Discord
// connection (docs/antigravity.md §3.4). A named pipe (Windows) or Unix socket with a random name; each
// call is one connection carrying one JSON line each way, with a per-run key (review AG-L2).
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export type ToolCallResult = { content: { type: "text"; text: string }[]; isError?: boolean };
export type BridgeRequest = { key: string; name: string; arguments: Record<string, unknown> };

const MAX_LINE = 1_000_000;

export function newPipePath(stateDir: string, platform: NodeJS.Platform = process.platform): string {
  const id = crypto.randomBytes(8).toString("hex");
  return platform === "win32" ? `\\\\.\\pipe\\agent-mesh-${id}` : path.join(stateDir, `acp-${id}.sock`);
}

export async function startBridge(o: {
  pipePath: string;
  key: string;
  call(name: string, args: Record<string, unknown>): Promise<ToolCallResult>;
  log?: (...a: unknown[]) => void;
}): Promise<{ close(): Promise<void> }> {
  // No squatting: on Unix a leftover socket file is an error, not something to replace; on Windows listen()
  // fails if the pipe exists.
  if (process.platform !== "win32" && fs.existsSync(o.pipePath)) throw new Error(`${o.pipePath} already exists.`);
  const want = Buffer.from(o.key);
  const server = net.createServer((sock) => {
    let buf = "";
    sock.setEncoding("utf8");
    sock.setTimeout(10 * 60_000, () => sock.destroy());
    sock.on("error", () => {});
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_LINE) return sock.destroy();
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl);
      sock.removeAllListeners("data");
      void answer(line).then((r) => sock.end(JSON.stringify(r) + "\n"));
    });
  });
  async function answer(line: string): Promise<ToolCallResult> {
    let req: BridgeRequest;
    try {
      req = JSON.parse(line);
    } catch {
      return { content: [{ type: "text", text: "bad request" }], isError: true };
    }
    const got = Buffer.from(typeof req?.key === "string" ? req.key : "");
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
      o.log?.("Tool bridge: a call with a wrong key was refused.");
      return { content: [{ type: "text", text: "refused" }], isError: true };
    }
    try {
      return await o.call(String(req.name), req.arguments && typeof req.arguments === "object" ? req.arguments : {});
    } catch (e: any) {
      return { content: [{ type: "text", text: `Error: ${e?.message ?? e}` }], isError: true };
    }
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.pipePath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  if (process.platform !== "win32") fs.chmodSync(o.pipePath, 0o600);
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (process.platform !== "win32") fs.rmSync(o.pipePath, { force: true });
      }),
  };
}

// Client side, used by the proxy.
export function callBridge(pipePath: string, req: BridgeRequest, timeoutMs = 10 * 60_000): Promise<ToolCallResult> {
  return new Promise((resolve) => {
    const fail = (text: string) => resolve({ content: [{ type: "text", text }], isError: true });
    const sock = net.connect(pipePath);
    let buf = "";
    const timer = setTimeout(() => (sock.destroy(), fail("The agent-mesh runner didn't answer.")), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
    sock.on("data", (c: string) => {
      buf += c;
      if (buf.length > MAX_LINE) sock.destroy();
    });
    sock.on("error", () => (clearTimeout(timer), fail("The agent-mesh runner isn't reachable.")));
    sock.on("end", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buf.trim()));
      } catch {
        fail("The agent-mesh runner sent a bad answer.");
      }
    });
  });
}
