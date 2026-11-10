// What an agent's project needs to use the channel (README "Run it", architecture §10.2/§10.3):
// the MCP server, tool permissions, statusline, busy/idle hooks and the agent rules.
// Pure merge functions, so existing project files keep everything that isn't ours.
import path from "node:path";

export type ScaffoldOptions = {
  channelDir: string; // .../agent-mesh/channel
  agentsDir: string; // .../agent-mesh/agents
  home?: string; // bot state folder; undefined = the default ~/.agent-mesh
  lead: boolean;
};

type Json = Record<string, any>;

export const TOOL_PERMISSIONS = ["mcp__matrix__matrix_send", "mcp__matrix__room_history", "mcp__matrix__agent_status"];
const RULES_MARKER = "<!-- agent-mesh -->";

const slash = (p: string) => p.replaceAll("\\", "/");
const quote = (p: string) => `"${slash(p)}"`;

function command(o: ScaffoldOptions, script: string, arg = ""): string {
  return `node ${quote(`${o.channelDir}/src/${script}`)}${arg ? ` ${arg}` : ""}${o.home ? ` --home ${quote(o.home)}` : ""}`;
}

export function mergeMcp(existing: Json | undefined, o: ScaffoldOptions): Json {
  const out: Json = { ...existing };
  out.mcpServers = {
    ...out.mcpServers,
    matrix: {
      command: "node",
      args: [slash(`${o.channelDir}/src/index.ts`)],
      ...(o.home ? { env: { AGENT_MESH_HOME: slash(o.home) } } : {}),
    },
  };
  return out;
}

// Replaces our own hook from an earlier run (it may point at another path) and keeps everyone else's.
function withHook(entries: any[] | undefined, script: string, entry: Json): any[] {
  const others = (entries ?? []).filter((e) => !(e?.hooks ?? []).some((h: any) => String(h?.command ?? "").includes(script)));
  return [...others, entry];
}

export function mergeSettings(existing: Json | undefined, o: ScaffoldOptions): { settings: Json; replacedStatusLine?: string } {
  const out: Json = { ...existing };
  const allow: string[] = Array.isArray(out.permissions?.allow) ? out.permissions.allow : [];
  out.permissions = { ...out.permissions, allow: [...allow, ...TOOL_PERMISSIONS.filter((p) => !allow.includes(p))] };

  const statusLine = { type: "command", command: command(o, "statusline.ts") };
  const previous: string | undefined = out.statusLine?.command;
  const replacedStatusLine = previous && !previous.includes("statusline.ts") ? previous : undefined;
  out.statusLine = statusLine;

  out.hooks = {
    ...out.hooks,
    PreToolUse: withHook(out.hooks?.PreToolUse, "hook-state.ts", { matcher: "*", hooks: [{ type: "command", command: command(o, "hook-state.ts", "busy") }] }),
    Stop: withHook(out.hooks?.Stop, "hook-state.ts", { hooks: [{ type: "command", command: command(o, "hook-state.ts", "idle") }] }),
  };
  return { settings: out, replacedStatusLine };
}

// Where the Claude Code CLI is, for the start script. Installers don't always put it on PATH (e.g. winget on Windows).
export function findClaude(o: { platform: string; pathVar: string; home: string; localAppData?: string; exists: (file: string) => boolean }): { command: string; found: boolean } {
  const p = o.platform === "win32" ? path.win32 : path.posix;
  const names = o.platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
  const onPath = o.pathVar.split(p.delimiter).filter(Boolean).some((dir) => names.some((n) => o.exists(p.join(dir, n))));
  if (onPath) return { command: "claude", found: true };
  const elsewhere = [
    ...(o.platform === "win32" && o.localAppData ? [p.join(o.localAppData, "Microsoft", "WinGet", "Links", "claude.exe")] : []),
    p.join(o.home, ".local", "bin", names[0]),
  ].find(o.exists);
  return elsewhere ? { command: elsewhere, found: true } : { command: "claude", found: false };
}

export const START_MARKER = "Written by agent-mesh init-project";
const START_ARGS = "--dangerously-load-development-channels server:matrix";

// One short command instead of the long flag: start-agent.cmd on Windows, start-agent.sh elsewhere.
export function startScript(platform: string, claude: string): { name: string; content: string } {
  if (platform === "win32") {
    const lines = ["@echo off", `rem Starts this project's agent with the Matrix channel. ${START_MARKER}.`, 'cd /d "%~dp0"', `call "${claude}" ${START_ARGS} %*`];
    return { name: "start-agent.cmd", content: lines.join("\r\n") + "\r\n" };
  }
  const lines = ["#!/bin/sh", `# Starts this project's agent with the Matrix channel. ${START_MARKER}.`, `cd "$(dirname "$0")" && exec "${claude}" ${START_ARGS} "$@"`];
  return { name: "start-agent.sh", content: lines.join("\n") + "\n" };
}

// The rules block for CLAUDE.local.md. Everything between the two markers is ours and gets replaced on a rerun.
export function mergeRules(existing: string | undefined, o: ScaffoldOptions): string {
  const block = [
    RULES_MARKER,
    `# Agent mesh (${o.lead ? "lead" : "worker"})`,
    "",
    `@${slash(o.agentsDir)}/agent.md`,
    ...(o.lead ? [`@${slash(o.agentsDir)}/lead.md`] : []),
    "",
    `Mesh templates folder: ${slash(o.agentsDir)}/templates`,
    RULES_MARKER,
  ].join("\n");
  if (!existing?.trim()) return block + "\n";
  const start = existing.indexOf(RULES_MARKER);
  const end = existing.lastIndexOf(RULES_MARKER);
  if (start >= 0 && end > start) return existing.slice(0, start) + block + existing.slice(end + RULES_MARKER.length);
  return existing.trimEnd() + "\n\n" + block + "\n";
}
