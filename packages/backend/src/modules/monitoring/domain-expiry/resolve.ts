/**
 * Where an expiry date comes from: RDAP at the server of IANA's bootstrap file,
 * then WHOIS at the server IANA names. No server ever comes from user input.
 */
import { safeFetch, resolveAndValidateHost } from '../../../utils/ssrf-guard.js';
import { requiresManualDate, topLevel } from './domain.js';
import { parseBootstrap, parseRdapDomain, RDAP_BOOTSTRAP_URL } from './rdap.js';
import { parseIanaWhois, parseWhois, whoisExchange } from './whois.js';
import { UNAVAILABLE, type RegistryVerdict } from './verdict.js';

export type ExpiryLookup =
  | { ok: true; expiresAt: Date; source: 'rdap' | 'whois' }
  | { ok: false; reason: 'not_published' | 'not_found' | 'unavailable' };

export interface RegistryTransport {
  get(url: string, timeoutMs: number): Promise<{ status: number; body: string }>;
  whois(server: string, query: string, timeoutMs: number): Promise<string>;
}

export interface RegistryClient {
  lookup(domain: string, timeoutMs: number, now?: Date): Promise<ExpiryLookup>;
}

const MAX_HTTP_BYTES = 1024 * 1024;
const MAX_WHOIS_BYTES = 64 * 1024;
const WHOIS_PORT = 43;
const IANA_WHOIS = 'whois.iana.org';
const DIRECTORY_TTL_MS = 24 * 3600_000;
const REFUSED_PAUSE_MS = 15 * 60_000;

/** Registries are public: private addresses are refused whatever the monitor settings say. */
export const networkTransport: RegistryTransport = {
  async get(url, timeoutMs) {
    const response = await safeFetch(
      url,
      {
        headers: { 'User-Agent': 'LogTide-Monitor/1.0', Accept: 'application/rdap+json, application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      },
      { allowPrivate: false, maxRedirects: 3 }
    );
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_HTTP_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error('RDAP answer too large');
      }
      chunks.push(value);
    }
    return { status: response.status, body: Buffer.concat(chunks).toString('utf8') };
  },

  async whois(server, query, timeoutMs) {
    const [address] = await resolveAndValidateHost(server, false);
    return whoisExchange(address, WHOIS_PORT, query, { timeoutMs, maxBytes: MAX_WHOIS_BYTES });
  },
};

export function createRegistryClient(transport: RegistryTransport = networkTransport): RegistryClient {
  let bootstrap: { map: Map<string, string>; at: number } | null = null;
  const whoisServers = new Map<string, { server: string | null; at: number }>();
  const pausedUntil = new Map<string, number>();

  const paused = (host: string, now: number) => (pausedUntil.get(host) ?? 0) > now;
  const pause = (host: string, now: number) => pausedUntil.set(host, now + REFUSED_PAUSE_MS);

  /** undefined: the bootstrap file could not be read, so RDAP may or may not exist. */
  async function rdapBase(tld: string, timeoutMs: number, now: number): Promise<string | null | undefined> {
    if (!bootstrap || now - bootstrap.at > DIRECTORY_TTL_MS) {
      try {
        const res = await transport.get(RDAP_BOOTSTRAP_URL, timeoutMs);
        const map = res.status === 200 ? parseBootstrap(res.body) : null;
        if (map) bootstrap = { map, at: now };
      } catch {
        // A stale copy still serves; with none, RDAP counts as failed.
      }
    }
    return bootstrap ? (bootstrap.map.get(tld) ?? null) : undefined;
  }

  /** null: this extension has no RDAP server. */
  async function rdap(domain: string, timeoutMs: number, now: number): Promise<RegistryVerdict | null> {
    const base = await rdapBase(topLevel(domain), timeoutMs, now);
    if (base === null) return null;
    if (base === undefined) return UNAVAILABLE;
    const host = new URL(base).host;
    if (paused(host, now)) return UNAVAILABLE;
    try {
      const res = await transport.get(`${base}domain/${domain}`, timeoutMs);
      if (res.status === 200) return parseRdapDomain(res.body, domain);
      if (res.status === 404) return { kind: 'not_found' };
      if (res.status === 429) pause(host, now);
    } catch {
      // unreachable
    }
    return UNAVAILABLE;
  }

  /** null: IANA lists no WHOIS server for this extension. */
  async function whois(domain: string, timeoutMs: number, now: number): Promise<RegistryVerdict | null> {
    try {
      const tld = topLevel(domain);
      let known = whoisServers.get(tld);
      if (!known || now - known.at > DIRECTORY_TTL_MS) {
        const server = parseIanaWhois(await transport.whois(IANA_WHOIS, tld, timeoutMs));
        if (server === undefined) return UNAVAILABLE;
        known = { server, at: now };
        whoisServers.set(tld, known);
      }
      if (known.server === null) return null;
      if (paused(known.server, now)) return UNAVAILABLE;
      const verdict = parseWhois(await transport.whois(known.server, domain, timeoutMs), domain);
      if (verdict.kind === 'unavailable' && verdict.refused) pause(known.server, now);
      return verdict;
    } catch {
      return UNAVAILABLE;
    }
  }

  return {
    async lookup(domain, timeoutMs, now = new Date()) {
      if (requiresManualDate(domain)) return { ok: false, reason: 'not_published' };

      const first = await rdap(domain, timeoutMs, now.getTime());
      if (first?.kind === 'ok') return { ok: true, expiresAt: first.expiresAt, source: 'rdap' };
      const second = await whois(domain, timeoutMs, now.getTime());
      if (second?.kind === 'ok') return { ok: true, expiresAt: second.expiresAt, source: 'whois' };

      // A failed source could have held the date: that is "unknown", not "no date".
      const kinds = [first?.kind, second?.kind];
      if (kinds.includes('unavailable')) return { ok: false, reason: 'unavailable' };
      if (kinds.includes('not_found')) return { ok: false, reason: 'not_found' };
      return { ok: false, reason: 'not_published' };
    },
  };
}
