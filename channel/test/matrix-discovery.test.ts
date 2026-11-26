import assert from "node:assert/strict";
import { test } from "node:test";
import { baseUrlFrom, discoverHomeserver, serverHost } from "../src/matrix-discovery.ts";

test("serverHost: the server name without port; nothing for a malformed ID", () => {
  assert.equal(serverHost("@claude-backend:example.org"), "example.org");
  assert.equal(serverHost(" @a:example.org:8448 "), "example.org");
  for (const bad of ["", "claude-backend", "@a", "@a:", "@a:evil.org/x", "@a:evil.org@x"]) assert.equal(serverHost(bad), undefined, bad);
});

test("baseUrlFrom: only an https base_url, without trailing slash", () => {
  assert.equal(baseUrlFrom({ "m.homeserver": { base_url: "https://matrix.example.org/" } }), "https://matrix.example.org");
  for (const bad of [{ "m.homeserver": { base_url: "http://matrix.example.org" } }, { "m.homeserver": {} }, null, "x", { "m.homeserver": { base_url: "not a url" } }])
    assert.equal(baseUrlFrom(bad), undefined, JSON.stringify(bad));
});

test("discoverHomeserver: .well-known first, else https://<server>", async () => {
  const urls: string[] = [];
  const ok = async (url: string) => (urls.push(url), { ok: true, json: async () => ({ "m.homeserver": { base_url: "https://matrix.example.org" } }) });
  assert.equal(await discoverHomeserver("@bot:example.org", ok), "https://matrix.example.org");
  assert.deepEqual(urls, ["https://example.org/.well-known/matrix/client"]);
  const missing = async () => ({ ok: false, json: async () => ({}) });
  assert.equal(await discoverHomeserver("@bot:example.org", missing), "https://example.org");
  const offline = async () => { throw new Error("ENOTFOUND"); };
  assert.equal(await discoverHomeserver("@bot:example.org", offline), "https://example.org");
  assert.equal(await discoverHomeserver("bot", ok), undefined);
});
