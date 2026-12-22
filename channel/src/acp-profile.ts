// The runner's own Antigravity agent (docs/antigravity.md §3.5): `agy acp --agent agent-mesh` with only the file
// tools (and the shell, if the owner allows commands). Without it agy also offers web search, subagents, timers, workflows and the shell, and runs most of them
// without asking the client (A4 tool check). The file lives in the project's `.agents/agents/`, which the policy
// protects and which takes precedence over the global config; the runner writes it again at every start.
import fs from "node:fs";
import path from "node:path";

export const AGENT_NAME = "agent-mesh";
export const PROFILE_TOOLS = ["read_file", "edit_file", "write_file"] as const;
export const PROFILE_REL = [".agents", "agents", `${AGENT_NAME}.md`] as const;

// Slash commands only agy's normal agent offers. If agy announces one of them, it ignored `--agent` (an unknown
// agent name falls back to the normal agent without an error).
export const FULL_AGENT_COMMANDS = new Set(["schedule", "browser", "goal", "compact"]);

export const profilePath = (project: string): string => path.join(project, ...PROFILE_REL);

// "chat": woken from Discord by the runner. "ticket": one GitHub issue, started by issue-task.
export type ProfileOptions = { commands?: readonly string[]; purpose?: "chat" | "ticket" };

export function profileContent(o: ProfileOptions = {}): string {
  const commands = o.commands ?? [];
  const tools = commands.length ? [...PROFILE_TOOLS, "run_command"] : [...PROFILE_TOOLS];
  return [
    "---",
    `name: ${AGENT_NAME}`,
    "description: The agent-mesh runner's agent. Written by agent-mesh; replaced at every start.",
    "mainAgent: true",
    "subagent: false",
    `tools: [${tools.join(", ")}]`,
    "---",
    ...(o.purpose === "ticket"
      ? ["You work on one ticket in this project folder. You can read and edit files in it. Nobody can answer questions while you work."]
      : ["You work in this project folder for the person who woke you on Discord. You can read and edit files in it.", "Follow the agent-mesh rules in AGENTS.md."]),
    ...(commands.length
      ? [
          "",
          "You may run only these shell commands, each exactly as written, in the project folder. The runner refuses any other",
          "command line, also one with added arguments or a second command:",
          ...commands.map((c) => `- \`${c}\``),
        ]
      : ["You can't run shell commands."]),
    "",
  ].join("\n");
}

// Writes the profile if it is missing or differs. Returns true if it wrote the file.
export function writeAgentProfile(project: string, o: ProfileOptions = {}): boolean {
  const file = profilePath(project);
  const content = profileContent(o);
  try {
    if (fs.readFileSync(file, "utf8") === content) return false;
  } catch {
    // missing: write it
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return true;
}
