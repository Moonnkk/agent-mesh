import assert from "node:assert/strict";
import { test } from "node:test";
import { REQUIRED_PERMISSIONS, inviteUrl } from "../src/discord-codec.ts";
import { isSharedAnswer } from "../src/setup-discord.ts";

test("'only for you and the bots?': yes or Enter means a dedicated server, only no means shared", () => {
  for (const a of ["", "y", "Y", "yes", " Ja "]) assert.equal(isSharedAnswer(a), false, JSON.stringify(a));
  for (const a of ["n", "N", "no", " nein"]) assert.equal(isSharedAnswer(a), true, JSON.stringify(a));
  // A dedicated server gets the invite with exactly the required permissions.
  assert.match(inviteUrl("1", { sharedServer: isSharedAnswer("Y") }), new RegExp(`permissions=${REQUIRED_PERMISSIONS}$`));
});
