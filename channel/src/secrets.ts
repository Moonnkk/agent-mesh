// Token refusal (docs/discord.md §3.4, review F2): mesh_send and the heartbeat sender never post
// the bot's own token, or anything shaped like a Discord bot token or a Matrix access token.
// Pure, so it can be unit-tested.

// Discord bot token: base64 user ID . timestamp . HMAC.
const DISCORD_TOKEN = /[\w-]{23,28}\.[\w-]{6,7}\.[\w-]{27,40}/;
// Synapse: syt_<base64 localpart>_<20 random>_<6 checksum> (syr_ for refresh tokens).
// Matrix Authentication Service: mat_<30 random>_<6 checksum> (mar_ for refresh tokens).
const MATRIX_TOKEN = /\bsy[tr]_[A-Za-z0-9+/=_-]+_[A-Za-z0-9]{20}_[A-Za-z0-9]{6}\b|\bma[tr]_[A-Za-z0-9]{30}_[A-Za-z0-9]{6}\b/;

// Other credentials an agent could come across in a project (docs/antigravity.md §6.2, review AG-M2).
const OTHER_SECRETS: [RegExp, string][] = [
  [/\bya29\.[\w-]{20,}/, "a Google OAuth access token"],
  [/(^|[^\w/])1\/\/0[\w-]{30,}/, "a Google OAuth refresh token"],
  [/\bAIza[\w-]{35}\b/, "a Google API key"],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_\w{50,}/, "a GitHub token"],
  [/\bsk-(?:proj-|ant-)?[\w-]{20,}/, "an API secret key"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
];

// What kind of token `text` contains, or null. `ownToken` is this bot's token from creds.json.
export function findToken(text: string, ownToken?: string): string | null {
  if (ownToken && ownToken.length >= 8 && text.includes(ownToken)) return "this bot's own access token";
  if (DISCORD_TOKEN.test(text)) return "a Discord bot token";
  if (MATRIX_TOKEN.test(text)) return "a Matrix access token";
  for (const [re, what] of OTHER_SECRETS) if (re.test(text)) return what;
  return null;
}

export const tokenRefusal = (what: string) =>
  `Refused: this contains what looks like ${what}. Never post tokens or other credentials. Nothing was sent.`;
