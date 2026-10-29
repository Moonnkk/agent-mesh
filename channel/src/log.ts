// All logging goes to stderr: stdout carries the MCP protocol to Claude Code.
import botSdk from "@vector-im/matrix-bot-sdk";

const { LogLevel, LogService } = botSdk;

const debug = Boolean(process.env.AGENT_MESH_DEBUG);

export function log(...args: unknown[]): void {
  console.error("[matrix-channel]", ...args);
}

export function logDebug(...args: unknown[]): void {
  if (debug) log(...args);
}

// Expected SDK "errors" that we handle ourselves: undecryptable history from before the bot
// joined (tracked and retried in matrix.ts) and missing account data lookups.
function isExpectedNoise(module: string, parts: unknown[]): boolean {
  const first = String(parts[0] ?? "");
  if (module === "MatrixClientLite" && first.startsWith("Decryption error")) return true;
  return module === "MatrixHttpClient" && parts.some((p) => (p as any)?.errcode === "M_NOT_FOUND");
}

export function routeSdkLogsToStderr(): void {
  const write = (level: string) => (module: string, ...parts: unknown[]) => {
    if (!debug && isExpectedNoise(module, parts)) return;
    console.error(`[matrix-sdk ${level}] ${module}:`, ...parts);
  };
  LogService.setLogger({
    info: write("info"),
    warn: write("warn"),
    error: write("error"),
    debug: write("debug"),
    trace: write("trace"),
  });
  LogService.setLevel(debug ? LogLevel.DEBUG : LogLevel.WARN);
  LogService.muteModule("Metrics");
}
