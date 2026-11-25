// One-time setup per bot and machine:  npm run setup
//
// 1. Logs the bot in once (asks for the password, never stores it) → one permanent device.
// 2. Creates the bot's cross-signing identity and recovery key.
// 3. Creates (or reuses) the server-side key backup.
// 4. Writes config.json (work room, allowlists, role).
// 5. Asks you to invite the bot ONLY NOW, after its identity exists (spike finding 2), waits, and joins the rooms.
// 6. Prepares the project the agent works in (runs init-project).
//
// Safe to run again: existing device, identity, backup and config are kept.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import botSdk from "@vector-im/matrix-bot-sdk";
import { ensureBackup } from "./backup.ts";
import { log, routeSdkLogsToStderr } from "./log.ts";
import { createClient } from "./matrix.ts";
import { acquireLock, loadCreds, paths, readJson, restrictToCurrentUser, writePrivateJson, type MatrixCreds } from "./state.ts";
import { isUserId } from "./transport.ts";

const { MatrixAuth } = botSdk;

function ask(question: string, { hidden = false, fallback = "" } = {}): Promise<string> {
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

const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);

async function login(): Promise<MatrixCreds> {
  console.log("No bot device on this machine yet. Logging in once to create it.\n");
  const homeserverUrl = await ask("Homeserver [https://matrix.example.org]: ", { fallback: "https://matrix.example.org" });
  const user = await ask("Bot user (e.g. @claude-backend:example.org): ");
  const password = await ask("Bot password (not shown, not stored): ", { hidden: true });
  if (!user || !password) throw new Error("Bot user and password are required.");
  const deviceName = `agent-mesh (${os.hostname()}, ${process.platform})`;
  const client = await new MatrixAuth(homeserverUrl).passwordLogin(user, password, deviceName);
  const whoami = await client.getWhoAmI();
  const creds: MatrixCreds = { transport: "matrix", homeserverUrl, userId: whoami.user_id, deviceId: whoami.device_id!, accessToken: client.accessToken };
  writePrivateJson(paths.creds, creds);
  console.log(`Logged in as ${creds.userId}, device ${creds.deviceId}. Saved to ${paths.creds}.\n`);
  return creds;
}

async function writeConfig(me: string): Promise<void> {
  console.log("\nNo config.json yet. A few questions:\n");
  const workRoom = await ask("Work room (encrypted; room ID !… or alias #…): ");
  const statusRoom = await ask("Status room (optional, Enter to skip): ");
  const humans = list(await ask("Humans allowed to wake this agent (comma-separated user IDs): "));
  const agents = list(await ask("Agents allowed to wake this agent (comma-separated, Enter for none): "));
  const role = await ask("Role [worker]: ", { fallback: "worker" });
  const isLead = (await ask("Is this the lead agent? [y/N]: ")).toLowerCase().startsWith("y");
  const account = await ask("Whose Claude account does this agent run on (label, e.g. your name): ");
  if (!workRoom) throw new Error("A work room is required.");
  // The channel refuses malformed allowlist IDs at start, so catch typos here.
  const bad = [...humans, ...agents].filter((id) => !isUserId.matrix(id));
  if (bad.length) throw new Error(`Not a Matrix user ID (@name:server): ${bad.join(", ")}`);
  writePrivateJson(paths.config, {
    transport: "matrix",
    homeserver: (loadCreds("matrix") as MatrixCreds).homeserverUrl,
    work_room: workRoom,
    ...(statusRoom ? { status_room: statusRoom } : {}),
    role,
    is_lead: isLead,
    account,
    allowed_agents: agents.filter((a) => a !== me),
    allowed_humans: humans,
    max_hops: 6,
    debounce_ms: 1500,
    max_backlog: 10,
    send_rate_per_min: 10,
    heartbeat_interval_s: 300,
    handoff_at_pct: 90,
  });
  console.log(`Wrote ${paths.config}.`);
}

async function main(): Promise<void> {
  routeSdkLogsToStderr();
  const creds = fs.existsSync(paths.creds) ? (loadCreds("matrix") as MatrixCreds) : await login();
  const release = acquireLock();
  try {
    const client = createClient(creds);
    const whoami = await client.getWhoAmI();
    if (whoami.device_id !== creds.deviceId) throw new Error(`Token belongs to device ${whoami.device_id}, expected ${creds.deviceId}.`);
    await client.crypto.prepare();

    let recoveryKey = process.env.AGENT_MESH_RECOVERY_KEY?.trim() || (fs.existsSync(paths.recoveryKey) ? fs.readFileSync(paths.recoveryKey, "utf8").trim() : "");
    if (!(await client.crypto.isRecoveryAvailable())) {
      recoveryKey = await client.crypto.createIdentity();
      fs.writeFileSync(paths.recoveryKey, recoveryKey + "\n", { mode: 0o600 });
      restrictToCurrentUser(paths.recoveryKey);
      console.log(`Created the bot's cross-signing identity. Recovery key written to ${paths.recoveryKey}`);
      console.log("→ Move it into your password manager, then delete that file.\n");
    } else {
      console.log("Cross-signing identity: already set up.");
    }

    if (recoveryKey) {
      const backup = await ensureBackup(client, recoveryKey);
      console.log(`Key backup: version ${backup.version} (${backup.created ? "created" : "already set up"}).`);
    } else if (await client.getKeyBackupVersion()) {
      console.log("Key backup: exists (recovery key not available here, not re-checked).");
    } else {
      console.log("Key backup: none. Rerun with AGENT_MESH_RECOVERY_KEY set to create one.");
    }

    if (!fs.existsSync(paths.config)) await writeConfig(whoami.user_id);
    const config = readJson<Record<string, any>>(paths.config);

    const rooms = [config.work_room, config.status_room].filter(Boolean) as string[];
    const notJoined = await joinRooms(client, whoami.user_id, rooms);
    const projectReady = await prepareProject();

    const todo = [
      ...(fs.existsSync(paths.recoveryKey) ? [`Move the recovery key from ${paths.recoveryKey} into your password manager, then delete the file.`] : []),
      ...(notJoined.length ? [`Invite ${whoami.user_id} to ${notJoined.join(" and ")}, then run \`npm run setup\` again to check.`] : []),
      ...(projectReady ? [] : [`Prepare the agent's project: npm run init-project -- <project folder>${homeFlag()}`]),
    ];
    console.log(todo.length ? "\nSetup done, except for:\n" : "\nSetup done. Start the agent with the command shown above.");
    todo.forEach((t, i) => console.log(`${i + 1}. ${t}`));
    console.log("");
  } finally {
    release();
  }
  process.exit(0);
}

const homeFlag = () => (process.env.AGENT_MESH_HOME ? ` --home "${paths.home.replaceAll("\\", "/")}"` : "");

// Waits for the invite and joins right here, so one run of setup ends with a bot that is in its rooms.
// Returns the rooms the bot is still not in.
async function joinRooms(client: any, me: string, rooms: string[]): Promise<string[]> {
  const resolve = (room: string): Promise<string> => client.resolveRoom(room).catch(() => room);
  const notJoined = async () => {
    const joined: string[] = await client.getJoinedRooms();
    const out: string[] = [];
    for (const room of rooms) if (!joined.includes(await resolve(room))) out.push(room);
    return out;
  };

  let missing = await notJoined();
  for (let asked = false; missing.length; asked = true) {
    // Joining works as soon as the invite is there (also one from before this run).
    for (const room of missing) {
      try {
        await client.joinRoom(await resolve(room));
        console.log(`Joined ${room}.`);
      } catch (e: any) {
        if (asked) console.log(`Can't join ${room} yet: ${e?.body?.error ?? e?.message ?? e}`);
      }
    }
    missing = await notJoined();
    if (!missing.length) break;
    if (!process.stdin.isTTY) return missing;
    console.log(`\nNow invite ${me} to: ${missing.join(", ")}`);
    console.log("(Only now: its identity exists, so other clients will share room keys with it.)");
    const answer = await ask("Press Enter when the bot is invited, or type 'later' to skip: ");
    if (answer.toLowerCase() === "later") return missing;
  }

  for (const room of rooms) {
    const roomId = await resolve(room);
    const encrypted = await client.crypto.isRoomEncrypted(roomId).catch(() => false);
    console.log(encrypted ? `Room ${room}: joined, encrypted.` : `⚠ Room ${room} is NOT encrypted. The channel refuses unencrypted rooms: create a new room with encryption on.`);
  }
  return [];
}

// Runs init-project for the folder the user names. Returns false if they skipped it or it failed.
async function prepareProject(): Promise<boolean> {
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

main().catch((e) => {
  log("Setup failed:", e?.body?.error ?? e?.message ?? e);
  process.exit(1);
});
