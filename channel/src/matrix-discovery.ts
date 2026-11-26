// Finds a homeserver's client URL from a user ID, as Element does (Matrix spec, client-server API "Server Discovery"):
// @bot:example.org → https://example.org/.well-known/matrix/client → m.homeserver.base_url.
// setup offers the result as the default, so nobody has to know the URL and no server is hard-coded.

type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

// The host part of the server name, without a port: "@a:example.org:8448" → "example.org".
export function serverHost(userId: string): string | undefined {
  const server = /^@[^:]+:(.+)$/.exec(userId.trim())?.[1];
  if (!server) return undefined;
  const host = server.replace(/:\d+$/, "");
  return /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)$/.test(host) ? host : undefined;
}

// Only an https URL is taken from .well-known; the password is sent there.
export function baseUrlFrom(wellKnown: unknown): string | undefined {
  const url = (wellKnown as any)?.["m.homeserver"]?.base_url;
  if (typeof url !== "string") return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? url.replace(/\/+$/, "") : undefined;
  } catch {
    return undefined;
  }
}

// The discovered URL, or https://<host> when the server publishes none. undefined if the user ID has no valid server.
export async function discoverHomeserver(userId: string, fetchFn: Fetch = fetch as unknown as Fetch): Promise<string | undefined> {
  const host = serverHost(userId);
  if (!host) return undefined;
  try {
    const res = await fetchFn(`https://${host}/.well-known/matrix/client`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const url = baseUrlFrom(await res.json());
      if (url) return url;
    }
  } catch {
    // No .well-known (or not reachable): fall back to the server itself.
  }
  return `https://${host}`;
}
