// One-time setup per bot and machine:  npm run setup
//
// 1. Logs the bot in once (asks for the password, never stores it) → one permanent device.
// 2. Creates the bot's cross-signing identity and recovery key.
// 3. Creates (or reuses) the server-side key backup.
// 4. Writes config.json (work room, allowlists, role).
// 5. Tells you to invite the bot ONLY NOW, after its identity exists (spike finding 2).
//
// Safe to run again: existing device, identity, backup and config are kept.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import botSdk from "@vector-im/matrix-bot-sdk";
import { ensureBackup } from "./backup.ts";
import { log, routeSdkLogsToStderr } from "./log.ts";
import { createClient } from "./matrix.ts";
import { acquireLock, loadCreds, paths, readJson, writePrivateJson, type Creds } from "./state.ts";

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

async function login(): Promise<Creds> {
  console.log("No bot device on this machine yet. Logging in once to create it.\n");
  const homeserverUrl = await ask("Homeserver [https://matrix.goelden.dev]: ", { fallback: "https://matrix.goelden.dev" });
  const user = await ask("Bot user (e.g. @claude-backend:goelden.dev): ");
  const password = await ask("Bot password (not shown, not stored): ", { hidden: true });
  if (!user || !password) throw new Error("Bot user and password are required.");
  const deviceName = `agent-mesh (${os.hostname()}, ${process.platform})`;
  const client = await new MatrixAuth(homeserverUrl).passwordLogin(user, password, deviceName);
  const whoami = await client.getWhoAmI();
  const creds: Creds = { homeserverUrl, userId: whoami.user_id, deviceId: whoami.device_id!, accessToken: client.accessToken };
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
  writePrivateJson(paths.config, {
    homeserver: loadCreds().homeserverUrl,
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
  const creds = fs.existsSync(paths.creds) ? loadCreds() : await login();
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
    const joined: string[] = await client.getJoinedRooms();
    const missing: string[] = [];
    for (const room of rooms) {
      const roomId = await client.resolveRoom(room).catch(() => room);
      if (!joined.includes(roomId)) missing.push(room);
    }

    const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "index.ts");
    console.log("\nSetup done.");
    if (missing.length) {
      console.log(`\n1. Now invite ${whoami.user_id} to: ${missing.join(", ")}`);
      console.log("   (Only now: its identity exists, so other clients will share room keys with it.)");
    }
    console.log(`\n${missing.length ? "2" : "1"}. Add this to the .mcp.json of the project the agent works in:\n`);
    console.log(JSON.stringify({ mcpServers: { matrix: { command: "node", args: [entry.replaceAll("\\", "/")] } } }, null, 2));
    console.log(`\n${missing.length ? "3" : "2"}. Start the agent there with:\n\n   claude --dangerously-load-development-channels server:matrix\n`);
  } finally {
    release();
  }
  process.exit(0);
}

main().catch((e) => {
  log("Setup failed:", e?.body?.error ?? e?.message ?? e);
  process.exit(1);
});
