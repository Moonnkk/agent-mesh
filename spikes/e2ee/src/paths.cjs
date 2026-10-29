// Shared locations for the spike. Everything secret lives in the state dir,
// outside the repo: ~/.agent-mesh-spike by default (AGENT_MESH_SPIKE_STATE overrides).
// It must stay short: the crypto store adds a 64-char hash folder, and paths over
// 260 chars make SQLite fail on Windows ("unable to open database file").
const os = require("node:os");
const path = require("node:path");

const stateDir = path.resolve(process.env.AGENT_MESH_SPIKE_STATE || path.join(os.homedir(), ".agent-mesh-spike"));

module.exports = {
  stateDir,
  credsFile: path.join(stateDir, "creds.json"),
  syncStoreFile: path.join(stateDir, "bot.json"),
  cryptoDir: path.join(stateDir, "crypto"),
  lockFile: path.join(stateDir, "crypto.lock"),
  recoveryKeyFile: path.join(stateDir, "RECOVERY_KEY.txt"),
};
