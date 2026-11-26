import assert from "node:assert/strict";
import { test } from "node:test";
import { findToken, tokenRefusal } from "../src/secrets.ts";

// Made-up values in the real shapes, not real tokens.
const discordToken = ["MTIzNDU2Nzg5MDEyMzQ1Njc4OQ", "GaBcDe", "abcdefghijklmnopqrstuvwxyz0123456789AB"].join(".");
const synapseToken = "syt_Y2xhdWRlLXRlc3Qy_" + "AbCdEfGhIjKlMnOpQrSt" + "_0a1B2c";
const masToken = "mat_" + "A".repeat(30) + "_0a1B2c";
const own = "conduit-style-random-token-0123456789";

test("refuses the bot's own token anywhere in the text", () => {
  assert.equal(findToken(`here it is: ${own}.`, own), "this bot's own access token");
  assert.equal(findToken("nothing secret here", own), null);
  assert.equal(findToken("x", ""), null); // no own token known: only the patterns apply
});

test("refuses anything shaped like a Discord bot token or a Matrix access token", () => {
  assert.equal(findToken(`token=${discordToken}`), "a Discord bot token");
  assert.equal(findToken(`Authorization: Bearer ${synapseToken}`), "a Matrix access token");
  assert.equal(findToken(synapseToken.replace("syt_", "syr_")), "a Matrix access token");
  assert.equal(findToken(masToken), "a Matrix access token");
  assert.equal(findToken(JSON.stringify({ branch: "task/x", secret: synapseToken })), "a Matrix access token");
});

test("doesn't refuse ordinary text, IDs and code", () => {
  for (const text of [
    "The syt_ prefix marks Synapse tokens; never post one.",
    "Branch task/invoices at commit 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f, event $abc:example.org",
    "see https://github.com/Moonnkk/agent-mesh/pull/4 and file channel/src/matrix-codec.ts",
    "Discord user 123456789012345678, version 1.2.3",
    "const x = a.b.c; my_snake_case_variable_name_here",
  ]) {
    assert.equal(findToken(text, own), null, text);
  }
});

test("the refusal says nothing was sent", () => {
  assert.match(tokenRefusal("a Discord bot token"), /^Refused: .*a Discord bot token\..*Nothing was sent\.$/);
});
