// Offline check: does the native Rust crypto library load on this OS/arch?
// Needs no Matrix account and no network.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

async function main() {
  console.log(`node ${process.version} on ${process.platform}-${process.arch}`);

  let crypto;
  try {
    crypto = require("@matrix-org/matrix-sdk-crypto-nodejs");
  } catch (e) {
    console.error("FAIL: could not load @matrix-org/matrix-sdk-crypto-nodejs:", e.message);
    process.exit(1);
  }

  const { OlmMachine, UserId, DeviceId, StoreType } = crypto;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mesh-check-"));
  try {
    const machine = await OlmMachine.initialize(
      new UserId("@check:example.org"),
      new DeviceId("CHECKDEVICE"),
      dir,
      undefined,
      StoreType.Sqlite,
    );
    console.log("OK: native crypto loaded, SQLite crypto store created");
    console.log("    test device:", machine.userId.toString(), machine.deviceId.toString());
    machine.close();
  } catch (e) {
    console.error("FAIL: OlmMachine could not be initialized:", e);
    process.exitCode = 1;
  } finally {
    // On Windows the SQLite files can stay locked for a moment after close().
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      console.log(`    (could not remove temp store ${dir}; safe to delete later)`);
    }
  }

  try {
    require("@vector-im/matrix-bot-sdk");
    console.log("OK: @vector-im/matrix-bot-sdk loaded");
  } catch (e) {
    console.error("FAIL: could not load @vector-im/matrix-bot-sdk:", e.message);
    process.exitCode = 1;
  }
}

main();
