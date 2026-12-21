// What `init-project --agent antigravity` writes (docs/antigravity.md §5). Pure functions; init-project does the I/O.
import path from "node:path";

export const AGENTS_START = "<!-- agent-mesh rules: start. Written by agent-mesh init-project; replaced on a rerun. -->";
export const AGENTS_END = "<!-- agent-mesh rules: end -->";
export const ACP_START_MARKER = "Written by agent-mesh init-project --agent antigravity";

// The rules go into AGENTS.md between markers: agy reads AGENTS.md, but not MCP instructions or .agents/rules (T9).
export function mergeAgentsRules(existing: string | undefined, rules: string): string {
  const block = `${AGENTS_START}\n${rules.trim()}\n${AGENTS_END}`;
  if (!existing?.trim()) return block + "\n";
  const start = existing.indexOf(AGENTS_START);
  const end = existing.indexOf(AGENTS_END);
  if (start >= 0 && end > start) return existing.slice(0, start) + block + existing.slice(end + AGENTS_END.length);
  return existing.trimEnd() + "\n\n" + block + "\n";
}

// agy.exe itself, never a .cmd shim (AG-H2). winget puts a link to it on PATH (WinGet\Links) and the exe in
// WinGet\Packages\Google.AntigravityCLI_*; links are resolved, so config.json holds the real file.
export function findAgy(o: {
  platform: string;
  pathVar: string;
  home: string;
  localAppData?: string;
  exists: (file: string) => boolean;
  realpath: (file: string) => string;
  readdir: (dir: string) => string[];
}): string | undefined {
  const p = o.platform === "win32" ? path.win32 : path.posix;
  const name = o.platform === "win32" ? "agy.exe" : "agy";
  const candidates = o.pathVar.split(p.delimiter).filter(Boolean).map((dir) => p.join(dir, name));
  if (o.platform === "win32" && o.localAppData) {
    const pkgs = p.join(o.localAppData, "Microsoft", "WinGet", "Packages");
    let dirs: string[] = [];
    try {
      dirs = o.readdir(pkgs).filter((d) => d.startsWith("Google.AntigravityCLI_"));
    } catch {
      // no winget packages folder
    }
    candidates.push(p.join(o.localAppData, "Microsoft", "WinGet", "Links", name), ...dirs.map((d) => p.join(pkgs, d, name)));
  }
  candidates.push(p.join(o.home, ".local", "bin", name));
  for (const c of candidates) {
    if (!o.exists(c)) continue;
    try {
      const real = o.realpath(c);
      if (p.isAbsolute(real) && p.basename(real).toLowerCase() === name) return real;
    } catch {
      // a broken link: try the next one
    }
  }
  return undefined;
}

// The launcher lives in the bot's state folder, not in the project, which the agent can write (AG-H1).
export function acpStartScript(platform: string, o: { node: string; runner: string; project: string; stateDir: string }): { name: string; content: string } {
  for (const v of Object.values(o)) {
    if (/["%'\r\n]/.test(v)) throw new Error(`Can't write a start script for a path with quotes, % or line breaks: ${v}`);
  }
  if (platform === "win32") {
    const lines = [
      "@echo off",
      `rem Starts this bot's Antigravity agent for ${o.project}. ${ACP_START_MARKER}.`,
      // On Ctrl+C cmd asks "Terminate batch job (Y/N)?" and waits. Run the rest again with input from NUL, so the
      // question answers itself. The runner doesn't read its input.
      "if not defined AGENT_MESH_NO_PROMPT (",
      '  set "AGENT_MESH_NO_PROMPT=1"',
      '  call "%~f0" %* <nul',
      "  goto :eof",
      ")",
      `set "AGENT_MESH_HOME=${o.stateDir}"`,
      `"${o.node}" "${o.runner}" --project "${o.project}" %*`,
    ];
    return { name: "start-agent.cmd", content: lines.join("\r\n") + "\r\n" };
  }
  const lines = [
    "#!/bin/sh",
    `# Starts this bot's Antigravity agent for ${o.project}. ${ACP_START_MARKER}.`,
    `AGENT_MESH_HOME='${o.stateDir}' exec '${o.node}' '${o.runner}' --project '${o.project}' "$@"`,
  ];
  return { name: "start-agent.sh", content: lines.join("\n") + "\n" };
}
