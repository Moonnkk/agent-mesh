// agy reads and writes its TEMP folder without asking (A3 live check), so each start gets a fresh, empty one of its
// own instead of the user's Temp, which holds other programs' files. Used by the runner and by issue-task.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The folders are named after our process ID. One whose process is gone (killed, or its terminal closed) is removed
// at the next start; another process's folder is left alone while it runs.
const TEMP_PREFIX = "agent-mesh-acp-";

export function newAgentTemp(): { dir: string; env: Record<string, string>; remove(): void } {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}${process.pid}-`)));
  const env: Record<string, string> = process.platform === "win32" ? { TEMP: dir, TMP: dir } : { TMPDIR: dir };
  return { dir, env, remove: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) };
}

export function removeStaleTemps(dir: string, isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM"; // exists, but another user's
  }
}): string[] {
  const removed: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return removed;
  }
  for (const name of names) {
    const m = new RegExp(`^${TEMP_PREFIX}(\\d+)-`).exec(name);
    if (!m || Number(m[1]) === process.pid || isAlive(Number(m[1]))) continue;
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 3 });
      removed.push(name);
    } catch {
      // still in use: try again next time
    }
  }
  return removed;
}
