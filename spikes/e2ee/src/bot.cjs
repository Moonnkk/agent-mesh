// Shared bot setup for the spike scripts: logging, the crypto store lock and the client.
const fs = require("node:fs");
const { StoreType } = require("@matrix-org/matrix-sdk-crypto-nodejs");
const {
  AutojoinRoomsMixin,
  LogLevel,
  LogService,
  MatrixClient,
  RichConsoleLogger,
  RustSdkCryptoStorageProvider,
  SimpleFsStorageProvider,
} = require("@vector-im/matrix-bot-sdk");
const paths = require("./paths.cjs");

LogService.setLogger(new RichConsoleLogger());
LogService.setLevel(process.env.SPIKE_DEBUG ? LogLevel.DEBUG : LogLevel.WARN);
LogService.muteModule("Metrics");

function log(...args) {
  console.log("[spike]", ...args);
}

function loadCreds() {
  if (!fs.existsSync(paths.credsFile)) {
    console.error(`No ${paths.credsFile} yet. Run \`npm run login\` first.`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(paths.credsFile, "utf8"));
}

// Only one process may open the crypto store (architecture §4.8).
function acquireLock() {
  try {
    fs.writeFileSync(paths.lockFile, String(process.pid), { flag: "wx" });
  } catch {
    const pid = Number(fs.readFileSync(paths.lockFile, "utf8"));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {}
    if (alive) {
      console.error(`Crypto store is locked by running process ${pid}. Stop it first.`);
      process.exit(1);
    }
    fs.writeFileSync(paths.lockFile, String(process.pid));
  }
  const release = () => fs.rmSync(paths.lockFile, { force: true });
  process.on("exit", release);
  process.on("SIGINT", () => process.exit(130));
  process.on("SIGTERM", () => process.exit(143));
}

// Creates the client on the bot's one permanent device and prepares crypto.
async function createClient(creds, { autojoin = true } = {}) {
  const storage = new SimpleFsStorageProvider(paths.syncStoreFile);
  const cryptoStore = new RustSdkCryptoStorageProvider(paths.cryptoDir, StoreType.Sqlite);
  const client = new MatrixClient(creds.homeserverUrl, creds.accessToken, storage, cryptoStore);
  if (autojoin) AutojoinRoomsMixin.setupOnClient(client);

  const whoami = await client.getWhoAmI();
  if (whoami.device_id !== creds.deviceId) {
    console.error(`Token belongs to device ${whoami.device_id}, expected ${creds.deviceId}.`);
    process.exit(1);
  }
  await client.crypto.prepare();
  return { client, whoami };
}

module.exports = { log, loadCreds, acquireLock, createClient };
