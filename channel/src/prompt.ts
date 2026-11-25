// Terminal prompts and the project step, shared by the Matrix and Discord setup.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { paths } from "./state.ts";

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

export const homeFlag = () => (process.env.AGENT_MESH_HOME ? ` --home "${paths.home.replaceAll("\\", "/")}"` : "");

// Runs init-project for the folder the user names. Returns false if they skipped it or it failed.
export async function prepareProject(): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  console.log("\nWhich project folder does this agent work in? It gets the channel, statusline, hooks, rules and a start script.");
  const folder = await ask("Project folder (Enter to skip): ");
  if (!folder) return false;
  const projectDir = path.resolve(folder);
  if (!fs.existsSync(projectDir)) {
    if ((await ask(`${projectDir} doesn't exist. Create it? [Y/n]: `)).toLowerCase().startsWith("n")) return false;
    fs.mkdirSync(projectDir, { recursive: true });
  }
  console.log("");
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "init-project.ts");
  const result = spawnSync(process.execPath, [script, projectDir, ...(process.env.AGENT_MESH_HOME ? ["--home", paths.home] : [])], { stdio: "inherit" });
  return result.status === 0;
}
