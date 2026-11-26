// One-time login for the spike bot. Run this yourself in a terminal:
//   npm run login
// It asks for the bot's password (not echoed), creates ONE device and stores
// the access token + device ID in state/creds.json. The password is never saved.
// Run it once per bot and machine; logging in again would create a new device.
const fs = require("node:fs");
const os = require("node:os");
const readline = require("node:readline");
const { MatrixAuth } = require("@vector-im/matrix-bot-sdk");
const { stateDir, credsFile } = require("./paths.cjs");

function ask(question, { hidden = false, fallback = "" } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Print the prompt once, then swallow the echoed characters.
      rl._writeToOutput = (s) => {
        if (s.startsWith(question)) rl.output.write(question);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(answer.trim() || fallback);
    });
  });
}

// Finds the homeserver from the user's server name via .well-known, as Element does; else https://<server>.
async function discoverHomeserver(userId) {
  const host = /^@[^:]+:(.+)$/.exec(userId)?.[1]?.replace(/:\d+$/, "");
  if (!host || !/^[A-Za-z0-9.-]+$/.test(host)) return "";
  try {
    const res = await fetch(`https://${host}/.well-known/matrix/client`, { signal: AbortSignal.timeout(5000) });
    const url = res.ok ? (await res.json())?.["m.homeserver"]?.base_url : undefined;
    if (typeof url === "string" && url.startsWith("https://")) return url.replace(/\/+$/, "");
  } catch {}
  return `https://${host}`;
}

async function main() {
  if (fs.existsSync(credsFile)) {
    console.error(`${credsFile} already exists. This bot already has a device.`);
    console.error("Delete the whole state/ folder only if you really want a NEW device (old keys are lost).");
    process.exit(1);
  }

  const user = await ask("Bot user (e.g. @claude-spike:example.org): ");
  const found = await discoverHomeserver(user);
  const homeserverUrl = await ask(found ? `Homeserver [${found}]: ` : "Homeserver URL (https://…): ", { fallback: found });
  const room = await ask("Encrypted test room (alias or ID, e.g. #agents-test:example.org): ");
  const password = await ask("Bot password (not shown): ", { hidden: true });
  if (!user || !homeserverUrl || !room || !password) {
    console.error("User, homeserver, room and password are required.");
    process.exit(1);
  }

  const deviceName = `agent-mesh-spike (${os.hostname()}, ${process.platform})`;
  const client = await new MatrixAuth(homeserverUrl).passwordLogin(user, password, deviceName);
  const whoami = await client.getWhoAmI();

  fs.mkdirSync(stateDir, { recursive: true });
  const creds = {
    homeserverUrl,
    userId: whoami.user_id,
    deviceId: whoami.device_id,
    accessToken: client.accessToken,
    room,
  };
  fs.writeFileSync(credsFile, JSON.stringify(creds, null, 2), { mode: 0o600 });

  console.log(`Logged in as ${whoami.user_id}, device ${whoami.device_id}.`);
  console.log(`Saved token and device to ${credsFile} (keep it private).`);
}

main().catch((e) => {
  console.error("Login failed:", e.body?.error || e.message || e);
  process.exit(1);
});
