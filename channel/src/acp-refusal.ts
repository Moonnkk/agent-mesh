// Google refused access: maybe a suspended account, and a second suspension is reported to be permanent. Every way
// of driving agy (issue-task.ts, acp-runner.ts) stops then, and nothing starts before the owner looked at it. We
// don't know agy's exact words for it, so the patterns are wide where nothing else would use such words.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const tasksHome = (): string => path.join(os.homedir(), ".agent-mesh-tasks");
export const pausedFile = (home = tasksHome()): string => path.join(home, "PAUSED.txt");

// Certain enough even in the summary of a run that changed files, where a ticket may be about such errors itself.
const IN_SUMMARY = [
  /PERMISSION_DENIED|PermissionDenied|TOS_VIOLATION/,
  /terms of service/i,
  /\b(this|your) (service|account)\b[^.\n]{0,60}(disabled|suspended|banned|terminated|blocked)/i,
  /\b403\b[^\n]{0,80}(google|gemini|antigravity|cloudcode)|(google|gemini|antigravity|cloudcode)[^\n]{0,80}\b403\b/i,
];
// An answer without any work, or a turn that stopped early. Not "server.go:403]", a place in the source.
const IN_ANSWER = [...IN_SUMMARY, /(?<!\.(?:go|cc|cpp|h|py|ts|js|rs|java):)\b403\b/, /(service|account)[^.\n]{0,40}(disabled|suspended|banned|terminated)/i];
// Errors and what agy prints when it fails. "EACCES: permission denied, open ..." is Node about a local file.
const IN_ERROR = [
  ...IN_ANSWER,
  /permission[ _-]?denied(?!,)/i,
  /\bforbidden\b|tos.?violation|policy violation|violat\w+ (of )?[^.\n]{0,40}(terms|polic)/i,
  /\b(account|access|user|project)\b[^.\n]{0,40}(banned|restricted|blocked|suspended|disabled|revoked|terminated)/i,
];
const PATTERNS = { summary: IN_SUMMARY, answer: IN_ANSWER, error: IN_ERROR };

// The refusal with some text around it, or undefined. `where` says how much the text can be trusted to be an error.
export function findRefusal(text: string, where: keyof typeof PATTERNS): string | undefined {
  for (const re of PATTERNS[where]) {
    const m = re.exec(text);
    if (m) return text.slice(Math.max(0, m.index - 200), m.index + m[0].length + 300).trim();
  }
  return undefined;
}

const SIGNED_OUT = /\b401\b|UNAUTHENTICATED|not (signed|logged) in|sign ?in (again|to|first)|login required/i;
const QUOTA = /\b429\b|RESOURCE_EXHAUSTED|quota|rate limit/i;
const TIMEOUT = /timed out after \d+ s/;
export function classifyFailure(text: string): "access" | "signed_out" | "quota" | "timeout" | "other" {
  if (findRefusal(text, "error")) return "access";
  if (SIGNED_OUT.test(text)) return "signed_out";
  if (QUOTA.test(text)) return "quota";
  return TIMEOUT.test(text) ? "timeout" : "other";
}

// Sure, or only a suspicion? The known message says all of it ("403 PERMISSION_DENIED: This service has been disabled
// in this account for violation of Terms of Service"). Less than that counts only in a real error, not in an answer,
// whose subject it may be.
export const isCertain = (what: string, inError: boolean): boolean =>
  (IN_SUMMARY[2].test(what) && /\b403\b|PERMISSION_DENIED|terms of service/i.test(what)) || (inError && findRefusal(what, "answer") !== undefined);

// Sure: only the owner ends the pause, by deleting the file. A suspicion ends by itself, so that a false alarm doesn't
// stop the work for weeks while the owner is away.
export const SUSPICION_MS = 24 * 3600_000;
export type Pause = { text: string; until?: string };
const ENDS = "Ends by itself: ";
export function writePause(file: string, reason: string, o: { certain: boolean; now?: number }): Pause {
  const now = o.now ?? Date.now();
  const old = readPause(file, now);
  if (o.certain || !old || old.until) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${new Date(now).toISOString()} ${reason.replace(/\s+/g, " ")}\n${o.certain ? "" : `${ENDS}${new Date(now + SUSPICION_MS).toISOString()}\n`}`);
  }
  return readPause(file, now)!;
}
export function readPause(file: string, now = Date.now()): Pause | undefined {
  if (!fs.existsSync(file)) return undefined;
  const text = fs.readFileSync(file, "utf8").trim() || "no reason given";
  const last = text.split("\n").at(-1)!;
  const until = last.startsWith(ENDS) ? last.slice(ENDS.length).trim() : undefined;
  if (until === undefined || Number.isNaN(Date.parse(until))) return { text };
  if (now < Date.parse(until)) return { text, until };
  fs.rmSync(file, { force: true });
  return undefined;
}
