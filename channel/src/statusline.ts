// Claude Code statusline command (architecture §4.5). Claude Code pipes session JSON
// into it on every refresh; for Pro/Max accounts that JSON has rate_limits.
// We save the usage for the channel's heartbeat and print a short status line.
//
//   "statusLine": { "type": "command", "command": "node /path/to/channel/src/statusline.ts [--home <dir>]" }
//
// --home overrides AGENT_MESH_HOME, because the statusline doesn't get the MCP server's env.
const homeIndex = process.argv.indexOf("--home");
if (homeIndex > 0 && process.argv[homeIndex + 1]) process.env.AGENT_MESH_HOME = process.argv[homeIndex + 1];

const { paths, readJsonOrUndefined, writeJsonAtomic } = await import("./state.ts");
const { keepResetWindow } = await import("./status.ts");

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

const window = (w: any) =>
  w && typeof w.used_percentage === "number" && typeof w.resets_at === "number"
    ? { used_percentage: w.used_percentage, resets_at: w.resets_at }
    : undefined;

let input: any = {};
try {
  input = JSON.parse(await readStdin());
} catch {}

const fiveHour = window(input.rate_limits?.five_hour);
const sevenDay = window(input.rate_limits?.seven_day);
const context = typeof input.context_window?.used_percentage === "number" ? Math.round(input.context_window.used_percentage) : undefined;
const model = input.model?.display_name;

// Only overwrite when Claude Code actually sent limits; otherwise keep the last known values (with their old ts).
if (fiveHour || sevenDay) {
  try {
    const now = Date.now();
    const saved = readJsonOrUndefined<Record<string, unknown>>(paths.usage);
    writeJsonAtomic(paths.usage, {
      five_hour: keepResetWindow(fiveHour, saved?.five_hour, now),
      seven_day: keepResetWindow(sevenDay, saved?.seven_day, now),
      context_used_pct: context,
      model,
      ts: now,
    });
  } catch {}
}

const parts = [model ?? "Claude", context !== undefined ? `ctx ${context}%` : null, fiveHour ? `5h ${Math.round(fiveHour.used_percentage)}%` : null, sevenDay ? `7d ${Math.round(sevenDay.used_percentage)}%` : null];
console.log(parts.filter(Boolean).join(" · "));
