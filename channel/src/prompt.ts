// Terminal prompts and the project step, shared by the Matrix and Discord setup.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { paths, readJsonOrUndefined } from "./state.ts";

export function ask(question: string, { hidden = false, fallback = "" } = {}): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      (rl as any)._writeToOutput = (s: string) => {
        if (s.startsWith(question)) (rl as any).output.write(question);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer.trim() || fallback);
    });
  });
}

export const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

// "2" → index 1; undefined if it is not a listed number. An empty answer gives `fallback`.
export function parseChoice(answer: string, count: number, fallback?: number): number | undefined {
  const a = answer.trim();
  if (!a) return fallback;
  const n = /^\d+$/.test(a) ? Number(a) : NaN;
  return n >= 1 && n <= count ? n - 1 : undefined;
}

export const formatChoices = (labels: string[]): string => labels.map((l, i) => `  ${i + 1}. ${l}`).join("\n");

// Shows a numbered list and asks until the answer is a listed number. `skippable`: Enter picks nothing.
// `confirmOnly`: with a single entry, Enter picks it.
export async function choose(title: string, labels: string[], { skippable = false, confirmOnly = false } = {}): Promise<number | undefined> {
  console.log(`\n${title}\n${formatChoices(labels)}`);
  const fallback = skippable ? -1 : confirmOnly && labels.length === 1 ? 0 : undefined;
  const hint = skippable ? "Number, or Enter to skip: " : fallback === 0 ? "Press Enter to use it: " : `Number (1-${labels.length}): `;
  for (let tries = 0; tries < 5; tries++) {
    const index = parseChoice(await ask(hint), labels.length, fallback);
    if (index === -1) return undefined;
    if (index !== undefined) return index;
    console.log(`Type a number from 1 to ${labels.length}.`);
  }
  throw new Error("No valid choice given.");
}

export const homeFlag = () => (process.env.AGENT_MESH_HOME ? ` --home "${paths.home.replaceAll("\\", "/")}"` : "");

// Runs init-project for the folder the user names. Returns false if they skipped it or it failed.
// With a `defaultFolder`, Enter takes it and "skip" skips.
export async function prepareProject(defaultFolder?: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  // `npm run setup -- --agent antigravity` (or a config.json that says so): init-project prepares an Antigravity agent.
  const agentFlag = process.argv.indexOf("--agent");
  const antigravity = (agentFlag >= 0 && process.argv[agentFlag + 1] === "antigravity") || readJsonOrUndefined<{ agent?: string }>(paths.config)?.agent === "antigravity";
  // The default (a sandbox inside this repository) is refused for Antigravity: the agent can write its project,
  // so the project may not contain agent-mesh itself (AG-H2).
  if (antigravity) defaultFolder = undefined;
  console.log(
    antigravity
      ? "\nWhich project folder does this Antigravity agent work in? It gets the rules in AGENTS.md; the start script goes into the bot's state folder."
      : "\nWhich project folder does this agent work in? It gets the channel, statusline, hooks, rules and a start script.",
  );
  const folder = defaultFolder
    ? await ask(`Project folder [${defaultFolder}] ("skip" to skip): `, { fallback: defaultFolder })
    : await ask("Project folder (Enter to skip): ");
  if (!folder || folder.toLowerCase() === "skip") return false;
  const projectDir = path.resolve(folder);
  if (!fs.existsSync(projectDir)) {
    if ((await ask(`${projectDir} doesn't exist. Create it? [Y/n]: `)).toLowerCase().startsWith("n")) return false;
    fs.mkdirSync(projectDir, { recursive: true });
  }
  console.log("");
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "init-project.ts");
  const result = spawnSync(
    process.execPath,
    [script, projectDir, ...(process.env.AGENT_MESH_HOME ? ["--home", paths.home] : []), ...(antigravity ? ["--agent", "antigravity"] : [])],
    { stdio: "inherit" },
  );
  return result.status === 0;
}
