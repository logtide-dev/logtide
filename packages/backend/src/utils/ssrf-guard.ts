/**
 * SSRF guard for outbound requests (HTTP monitors, TCP monitors, webhooks).
 *
 * Centralizes outbound target validation so an authenticated user can't point
 * the backend at internal services. It resolves hostnames and rejects loopback,
 * private, link-local (incl. cloud metadata), CGNAT, multicast, and reserved
 * IPv4/IPv6 ranges. HTTP redirects are followed manually and every hop is
 * revalidated. TCP connects are pinned to the validated address. A redirect to
 * another origin takes no credential and no body with it, except the upgrade
 * from http to https on the same host.
 *
 * Private/internal targets are blocked by default. Self-hosted deployments that
 * legitimately monitor internal services can opt back in with
 * MONITOR_ALLOW_PRIVATE_TARGETS=true (see config). The same flag governs webhook
 * delivery.
 */

import { lookup } from 'dns/promises';
import { isIP } from 'net';
import { Agent, fetch as undiciFetch } from 'undici';

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

/**
 * A request this server will not make although the address is allowed. The
 * message is written for the owner of the address and quotes no secret.
 */
export class RequestRefusedError extends Error {
  constructor(
    message: string,
    /** Status of the redirect that was not followed. */
    readonly status?: number,
  ) {
    super(message);
    this.name = 'RequestRefusedError';
  }
}

/** The address redirected more times than are followed. */
export class TooManyRedirectsError extends SsrfBlockedError {
  constructor() {
    super('Too many redirects');
  }
}

/** True if an IPv4 dotted-quad falls in a loopback/private/reserved range. */
function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true; // malformed - fail closed
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10.0.0.0/8 private
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved + broadcast
  return false;
}

/** The eight 16-bit groups of a valid IPv6 literal, however it is written. A zone id is dropped. */
function ipv6Groups(ip: string): number[] {
  let addr = ip.split('%')[0];
  const dotted = addr.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    addr = `${addr.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = addr.split('::');
  const parse = (part: string) => (part ? part.split(':').map((group) => parseInt(group, 16)) : []);
  const left = parse(head);
  if (tail === undefined) return left;
  const right = parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

const dottedQuad = (hi: number, lo: number): string => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

/**
 * True if an IPv6 address is not a public one. Forms that carry an IPv4 address
 * to a translator or tunnel (mapped, translated, NAT64, 6to4) are judged by
 * that address, so a public one stays reachable.
 */
function isBlockedIpv6(ip: string): boolean {
  const g = ipv6Groups(ip);
  const zero = (from: number, to: number) => g.slice(from, to).every((group) => group === 0);

  // ::/96: unspecified, loopback and the deprecated IPv4-compatible form
  if (zero(0, 6)) return true;
  // ::ffff:a.b.c.d (mapped) and ::ffff:0:a.b.c.d (translated)
  if (zero(0, 4) && ((g[4] === 0 && g[5] === 0xffff) || (g[4] === 0xffff && g[5] === 0))) {
    return isBlockedIpv4(dottedQuad(g[6], g[7]));
  }
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    if (zero(2, 6)) return isBlockedIpv4(dottedQuad(g[6], g[7])); // 64:ff9b::/96 NAT64
    if (g[2] === 1) return true; // 64:ff9b:1::/48 local-use NAT64
  }
  if (g[0] === 0x2002) return isBlockedIpv4(dottedQuad(g[1], g[2])); // 2002::/16 6to4

  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/** True if a literal IP address is in a blocked range. Non-IP input fails closed. */
export function isBlockedAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version === 6) return isBlockedIpv6(ip);
  return true; // not a valid IP literal - fail closed
}

/**
 * Resolve a hostname (or accept an IP literal) and return the validated
 * addresses. Throws SsrfBlockedError if any resolved address is blocked, unless
 * allowPrivate is set. Brackets around IPv6 literals are accepted.
 */
export async function resolveAndValidateHost(host: string, allowPrivate: boolean): Promise<string[]> {
  const cleaned = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;

  if (isIP(cleaned)) {
    if (!allowPrivate && isBlockedAddress(cleaned)) {
      throw new SsrfBlockedError(`Target address ${cleaned} is in a blocked range`);
    }
    return [cleaned];
  }

  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookup(cleaned, { all: true });
  } catch {
    throw new SsrfBlockedError(`Could not resolve host ${cleaned}`);
  }

  const addresses = resolved.map((r) => r.address);
  if (addresses.length === 0) {
    throw new SsrfBlockedError(`Host ${cleaned} did not resolve to any address`);
  }

  if (!allowPrivate) {
    for (const address of addresses) {
      if (isBlockedAddress(address)) {
        throw new SsrfBlockedError(`Host ${cleaned} resolves to a blocked address (${address})`);
      }
    }
  }

  return addresses;
}

/** Validate that a URL is http(s) and its host resolves to an allowed address. */
export async function assertHttpTargetAllowed(rawUrl: string, allowPrivate: boolean): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfBlockedError('Only http and https targets are allowed');
  }
  await resolveAndValidateHost(url.hostname, allowPrivate);
}

interface SafeFetchOptions {
  allowPrivate: boolean;
  maxRedirects?: number;
  /** false hands a redirect back to the caller, for requests that carry a credential. */
  followRedirects?: boolean;
  /** Refuses any hop, redirects included, that is not https. */
  httpsOnly?: boolean;
  /**
   * 301 and 302 leave a POST as it is instead of turning it into a GET, which
   * would report a message as delivered without sending it.
   */
  keepPost?: boolean;
}

/** The only headers that follow a redirect to another origin. Any other one may be a credential. */
const CROSS_ORIGIN_HEADERS = ['accept', 'user-agent'];

/** The same origin, or http turned into https on the same host, both on their default ports. */
function isSameDestination(from: URL, to: URL): boolean {
  if (from.origin === to.origin) return true;
  // URL leaves port empty when it is the default of the scheme.
  return (
    from.protocol === 'http:' && to.protocol === 'https:' && from.hostname === to.hostname && !from.port && !to.port
  );
}

/**
 * fetch quotes a header it cannot send, secret and all, in its error. Refuse it
 * first, naming the header only when the name itself is well formed.
 */
function assertSendableHeaders(init: HeadersInit | undefined): void {
  if (!init || init instanceof Headers) return;
  for (const [name, value] of Array.isArray(init) ? init : Object.entries(init)) {
    try {
      new Headers([[name, value]]);
    } catch {
      const named = /^[A-Za-z0-9-]{1,64}$/.test(name) ? `The header "${name}"` : 'A header';
      throw new RequestRefusedError(
        `${named} cannot be sent. Check its name and value for line breaks or special characters`,
      );
    }
  }
}

/** The request for the next hop, with method and body as the Fetch standard has them. */
function redirectedInit(init: RequestInit, status: number, keepPost: boolean): RequestInit {
  const method = (init.method ?? 'GET').toUpperCase();
  const toGet =
    (status === 303 && method !== 'GET' && method !== 'HEAD') ||
    ((status === 301 || status === 302) && method === 'POST' && !keepPost);
  if (!toGet) return init;
  const headers = new Headers(init.headers);
  for (const name of ['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length']) {
    headers.delete(name);
  }
  return { ...init, method: 'GET', body: undefined, headers };
}

/**
 * Build a DNS lookup function that always resolves to the already-validated
 * `address`, regardless of the hostname asked. Handed to an undici Agent so the
 * socket connects to the exact IP we checked, closing the resolve-then-connect
 * (DNS rebinding) window. TLS SNI and certificate validation still use the
 * original hostname; only the destination IP is pinned.
 */
export function createPinnedLookup(address: string) {
  const family = isIP(address); // 4 or 6 (0 is rejected upstream as not-an-IP)
  return (
    _hostname: string,
    options: { all?: boolean } | undefined,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | Array<{ address: string; family: number }>,
      family?: number,
    ) => void,
  ): void => {
    if (options && options.all) {
      callback(null, [{ address, family }]);
    } else {
      callback(null, address, family);
    }
  };
}

// Fetch implementation seam. Defaults to undici's fetch so we can attach a
// per-request dispatcher; overridable in tests via __setSafeFetchImpl.
type FetchImpl = (url: string | URL, init: Record<string, unknown>) => Promise<Response>;
let fetchImpl: FetchImpl = undiciFetch as unknown as FetchImpl;

/** @internal Test hook to stub the underlying fetch. Pass null to reset. */
export function __setSafeFetchImpl(fn: FetchImpl | null): void {
  fetchImpl = fn ?? (undiciFetch as unknown as FetchImpl);
}

/**
 * fetch() wrapper that validates the target before connecting and revalidates
 * every redirect hop instead of blindly following them. Each hop is resolved
 * and checked, and the connection is PINNED to the validated IP via a custom
 * undici dispatcher, which closes the resolve-then-connect (DNS rebinding)
 * window for both HTTP and HTTPS. TLS still uses the original hostname for SNI
 * and certificate validation.
 *
 * A redirect to another origin (scheme, host or port) drops every header but
 * Accept and User-Agent, and is refused when there is a body to send. Going
 * from http to https on the same host counts as the same origin.
 */
export async function safeFetch(
  rawUrl: string,
  init: RequestInit,
  options: SafeFetchOptions
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? 5;
  let currentUrl = rawUrl;
  let currentInit = init;
  assertSendableHeaders(init.headers);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let url: URL;
    try {
      url = new URL(currentUrl);
    } catch {
      throw new SsrfBlockedError('Invalid URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new SsrfBlockedError('Only http and https targets are allowed');
    }
    if (options.httpsOnly && url.protocol !== 'https:') {
      throw new SsrfBlockedError('Only https targets are allowed');
    }
    // fetch refuses these too, with a message that quotes the password.
    if (url.username || url.password) {
      throw new RequestRefusedError(
        'A user name or password inside the address is not supported; send them in an Authorization header',
      );
    }
    const addresses = await resolveAndValidateHost(url.hostname, options.allowPrivate);

    // Pin the socket to the validated address so a hostname that re-resolves to
    // an internal IP between validation and connect cannot be reached.
    const dispatcher = new Agent({ connect: { lookup: createPinnedLookup(addresses[0]) } });

    let response: Response;
    try {
      response = await fetchImpl(url, { ...currentInit, redirect: 'manual', dispatcher });
    } catch (err) {
      void dispatcher.close().catch(() => {});
      throw err;
    }
    // Gracefully close the per-hop dispatcher once the request completes; this
    // does not abort the body the caller is about to read.
    void dispatcher.close().catch(() => {});

    if (options.followRedirects === false) return response;

    const isRedirect = response.status >= 300 && response.status < 400;
    const location = isRedirect ? response.headers?.get('location') ?? null : null;
    if (isRedirect && location) {
      // Discard the redirect body and revalidate the next hop.
      await response.body?.cancel?.().catch(() => {});
      if (hop === maxRedirects) break;
      const next = new URL(location, url);
      currentInit = redirectedInit(currentInit, response.status, options.keepPost === true);
      if (!isSameDestination(url, next)) {
        if (currentInit.body != null) {
          throw new RequestRefusedError(
            `The address answered with a redirect (HTTP ${response.status}) to another site, ${next.protocol}//${next.host}. ` +
              'The message was not sent there. If that is the right destination, use its address instead',
            response.status,
          );
        }
        const configured = new Headers(currentInit.headers);
        const headers: Record<string, string> = {};
        for (const name of CROSS_ORIGIN_HEADERS) {
          const value = configured.get(name);
          if (value !== null) headers[name] = value;
        }
        currentInit = { ...currentInit, headers };
      }
      currentUrl = next.toString();
      continue;
    }

    return response;
  }

  throw new TooManyRedirectsError();
}
