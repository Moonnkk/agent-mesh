// Claude Code hook command that records whether the agent is busy or idle (architecture §4.6).
// Approximate by design: PreToolUse → busy, Stop → idle.
//
//   node /path/to/channel/src/hook-state.ts busy|idle [--home <dir>]
const homeIndex = process.argv.indexOf("--home");
if (homeIndex > 0 && process.argv[homeIndex + 1]) process.env.AGENT_MESH_HOME = process.argv[homeIndex + 1];

const { paths, writeJsonAtomic } = await import("./state.ts");

const state = process.argv[2];
if (state === "busy" || state === "idle") {
  try {
    writeJsonAtomic(paths.state, { state, ts: Date.now() });
  } catch {}
}
// Hooks must never block Claude: always exit 0 and print nothing.
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
setTimeout(() => process.exit(0), 200);
