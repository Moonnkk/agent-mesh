// What an agent's project needs to use the channel (README "Run it", architecture §10.2/§10.3):
// the MCP server, tool permissions, deny rules for the bot's secrets, statusline, busy/idle hooks
// and the agent rules. Also migrates projects from before the rename to `mesh` (discord.md §3.6).
// Pure merge functions, so existing project files keep everything that isn't ours.
import path from "node:path";

export type ScaffoldOptions = {
  channelDir: string; // .../agent-mesh/channel
  agentsDir: string; // .../agent-mesh/agents
  home?: string; // bot state folder for --home; undefined = the default ~/.agent-mesh
  stateDir: string; // the bot state folder actually used (home, or the default), for the deny rules
  lead: boolean;
};

type Json = Record<string, any>;

export const SERVER_NAME = "mesh";
export const TOOL_PERMISSIONS = ["mcp__mesh__mesh_send", "mcp__mesh__mesh_history", "mcp__mesh__agent_status"];
// Before the rename (channel 0.5 and older). Removed exactly, never by wildcard.
export const OLD_SERVER_NAME = "matrix";
export const OLD_TOOL_PERMISSIONS = ["mcp__matrix__matrix_send", "mcp__matrix__room_history", "mcp__matrix__agent_status"];
const RULES_MARKER = "<!-- agent-mesh -->";

const slash = (p: string) => p.replaceAll("\\", "/");
const quote = (p: string) => `"${slash(p)}"`;

function command(o: ScaffoldOptions, script: string, arg = ""): string {
  return `node ${quote(`${o.channelDir}/src/${script}`)}${arg ? ` ${arg}` : ""}${o.home ? ` --home ${quote(o.home)}` : ""}`;
}

// Our own server from before the rename: it runs channel/src/index.ts (any path), or carries our env variable.
export function isOldMeshServer(entry: any): boolean {
  const arg = slash(String(entry?.args?.[0] ?? ""));
  const env = entry?.env;
  return arg.endsWith("channel/src/index.ts") || Boolean(env && typeof env === "object" && Object.hasOwn(env, "AGENT_MESH_HOME"));
}

export function mergeMcp(existing: Json | undefined, o: ScaffoldOptions): { mcp: Json; removedOld: boolean; foreignOld: boolean } {
  const out: Json = { ...existing };
  const servers: Json = { ...out.mcpServers };
  const old = servers[OLD_SERVER_NAME];
  const removedOld = old !== undefined && isOldMeshServer(old);
  if (removedOld) delete servers[OLD_SERVER_NAME];
  out.mcpServers = {
    ...servers,
    [SERVER_NAME]: {
      command: "node",
      args: [slash(`${o.channelDir}/src/index.ts`)],
      ...(o.home ? { env: { AGENT_MESH_HOME: slash(o.home) } } : {}),
    },
  };
  return { mcp: out, removedOld, foreignOld: old !== undefined && !removedOld };
}

// Claude Code's permission-rule path for an absolute path: `//` + the POSIX form.
// On Windows Claude Code matches `C:\Users\a` as `/c/Users/a`, so the rule is `//c/Users/a`.
// Gitignore pattern characters in the path are escaped, so the rule matches only this folder.
export function permissionPath(absolute: string): string {
  let p = slash(absolute).replace(/\/+$/, "");
  const drive = /^([A-Za-z]):(\/|$)/.exec(p);
  if (drive) p = `/${drive[1].toLowerCase()}${p.slice(2)}`;
  return "/" + p.replace(/[*?[\]\\]/g, "\\$&");
}

// Keeps Claude's file tools out of the bot's state folder (creds.json holds its token) (discord.md §3.5).
// A Read deny rule also covers Grep and Glob, and blocks Edit and Write on the same path; the Edit rule adds
// NotebookEdit. Write(…), Grep(…) and Glob(…) path rules are never matched by Claude Code, so they aren't added.
export function stateDenyRules(stateDir: string): string[] {
  const p = permissionPath(stateDir);
  return [`Read(${p}/**)`, `Edit(${p}/**)`];
}

// Which of the old tool permissions a settings file still allows (for files we only read).
export function oldPermissionsIn(settings: Json | undefined): string[] {
  const allow: unknown = settings?.permissions?.allow;
  return Array.isArray(allow) ? OLD_TOOL_PERMISSIONS.filter((p) => allow.includes(p)) : [];
}

// Replaces our own hook from an earlier run (it may point at another path) and keeps everyone else's.
function withHook(entries: any[] | undefined, script: string, entry: Json): any[] {
  const others = (entries ?? []).filter((e) => !(e?.hooks ?? []).some((h: any) => String(h?.command ?? "").includes(script)));
  return [...others, entry];
}

const addMissing = (list: string[], add: string[]) => [...list, ...add.filter((x) => !list.includes(x))];

// `dropOldApproval`: .mcp.json no longer has a server named matrix, so an approval for that name is stale.
export function mergeSettings(
  existing: Json | undefined,
  o: ScaffoldOptions,
  migration: { dropOldApproval?: boolean } = {},
): { settings: Json; replacedStatusLine?: string; removedPermissions: string[]; droppedApproval: boolean } {
  const out: Json = { ...existing };
  const allow: string[] = Array.isArray(out.permissions?.allow) ? out.permissions.allow : [];
  const deny: string[] = Array.isArray(out.permissions?.deny) ? out.permissions.deny : [];
  const removedPermissions = allow.filter((p) => OLD_TOOL_PERMISSIONS.includes(p));
  out.permissions = {
    ...out.permissions,
    allow: addMissing(allow.filter((p) => !OLD_TOOL_PERMISSIONS.includes(p)), TOOL_PERMISSIONS),
    deny: addMissing(deny, stateDenyRules(o.stateDir)),
  };

  let droppedApproval = false;
  if (migration.dropOldApproval && Array.isArray(out.enabledMcpjsonServers) && out.enabledMcpjsonServers.includes(OLD_SERVER_NAME)) {
    out.enabledMcpjsonServers = out.enabledMcpjsonServers.filter((s: unknown) => s !== OLD_SERVER_NAME);
    droppedApproval = true;
  }

  const statusLine = { type: "command", command: command(o, "statusline.ts") };
  const previous: string | undefined = out.statusLine?.command;
  const replacedStatusLine = previous && !previous.includes("statusline.ts") ? previous : undefined;
  out.statusLine = statusLine;

  out.hooks = {
    ...out.hooks,
    PreToolUse: withHook(out.hooks?.PreToolUse, "hook-state.ts", { matcher: "*", hooks: [{ type: "command", command: command(o, "hook-state.ts", "busy") }] }),
    Stop: withHook(out.hooks?.Stop, "hook-state.ts", { hooks: [{ type: "command", command: command(o, "hook-state.ts", "idle") }] }),
  };
  return { settings: out, replacedStatusLine, removedPermissions, droppedApproval };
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
export const START_ARGS = `--dangerously-load-development-channels server:${SERVER_NAME}`;

// A start script someone else wrote that still loads the old server name: it must be changed by hand.
export const startsOldServer = (content: string) => /server:matrix\b/.test(content);

// One short command instead of the long flag: start-agent.cmd on Windows, start-agent.sh elsewhere.
export function startScript(platform: string, claude: string): { name: string; content: string } {
  if (platform === "win32") {
    const lines = ["@echo off", `rem Starts this project's agent with the agent-mesh channel. ${START_MARKER}.`, "rem Look for claude on the PATH only, not in this folder, which the agent can write.", 'set "NoDefaultCurrentDirectoryInExePath=1"', 'cd /d "%~dp0"', `call "${claude}" ${START_ARGS} %*`];
    return { name: "start-agent.cmd", content: lines.join("\r\n") + "\r\n" };
  }
  const lines = ["#!/bin/sh", `# Starts this project's agent with the agent-mesh channel. ${START_MARKER}.`, `cd "$(dirname "$0")" && exec "${claude}" ${START_ARGS} "$@"`];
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
