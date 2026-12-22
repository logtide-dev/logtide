// Notices a reverse proxy that TRUST_PROXY does not name: requests from one
// private address carrying X-Forwarded-For for several different clients. All
// of them then share that address for rate limits, sign-in attempts included.

const CLIENTS_TO_TELL = 5;
const PRIVATE = /^(::ffff:)?(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$|^f[cd][0-9a-f]{2}:/i;

/** Forwarded clients seen behind each private peer, a few of each. */
const peers = new Map<string, Set<string>>();
let found = false;

export function noteIgnoredForwardedFor(peer: string, header: string | string[] | undefined): void {
  if (found || !header || !PRIVATE.test(peer)) return;
  const client = String(header).split(',')[0].trim().slice(0, 64);
  if (!client) return;
  let clients = peers.get(peer);
  if (!clients) {
    if (peers.size >= 8) return;
    peers.set(peer, (clients = new Set()));
  }
  clients.add(client);
  if (clients.size < CLIENTS_TO_TELL) return;
  found = true;
  peers.clear();
  console.warn(
    `[Server] Requests of several clients arrive from ${peer} with X-Forwarded-For, which is ignored because TRUST_PROXY is false. ` +
      'They all share one rate limit, sign-in attempts included. Behind one reverse proxy set TRUST_PROXY=1.'
  );
}

export const hasIgnoredProxy = (): boolean => found;

export function resetIgnoredProxy(): void {
  peers.clear();
  found = false;
}
