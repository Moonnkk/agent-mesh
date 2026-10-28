// Shared locations for the spike. Everything secret lives in ./state (gitignored).
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const stateDir = path.join(root, "state");

module.exports = {
  stateDir,
  credsFile: path.join(stateDir, "creds.json"),
  syncStoreFile: path.join(stateDir, "bot.json"),
  cryptoDir: path.join(stateDir, "crypto"),
  lockFile: path.join(stateDir, "crypto.lock"),
  recoveryKeyFile: path.join(stateDir, "RECOVERY_KEY.txt"),
};
