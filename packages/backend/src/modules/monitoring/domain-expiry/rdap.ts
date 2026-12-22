import { parseRegistryDate, UNAVAILABLE, type RegistryVerdict } from './verdict.js';

export const RDAP_BOOTSTRAP_URL = 'https://data.iana.org/rdap/dns.json';

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Extension to RDAP base URL from IANA's bootstrap file; null when the file is unreadable. */
export function parseBootstrap(text: string): Map<string, string> | null {
  const services = parseJson(text)?.services;
  if (!Array.isArray(services)) return null;
  const map = new Map<string, string>();
  for (const service of services) {
    if (!Array.isArray(service) || !Array.isArray(service[0]) || !Array.isArray(service[1])) continue;
    const base = service[1].find((u): u is string => typeof u === 'string' && u.startsWith('https://'));
    if (!base) continue;
    for (const tld of service[0]) {
      if (typeof tld === 'string') map.set(tld.toLowerCase(), base.endsWith('/') ? base : `${base}/`);
    }
  }
  return map.size > 0 ? map : null;
}

export function parseRdapDomain(body: string, domain: string): RegistryVerdict {
  const record = parseJson(body);
  const name = typeof record?.ldhName === 'string' ? record.ldhName.toLowerCase().replace(/\.$/, '') : null;
  if (!record || record.objectClassName !== 'domain' || name !== domain) return UNAVAILABLE;
  if (!Array.isArray(record.events)) return UNAVAILABLE;
  const expiration = (record.events as Array<{ eventAction?: unknown; eventDate?: unknown } | null>).find(
    (e) => e?.eventAction === 'expiration'
  );
  if (!expiration) return { kind: 'not_published' };
  const expiresAt = typeof expiration.eventDate === 'string' ? parseRegistryDate(expiration.eventDate) : null;
  return expiresAt ? { kind: 'ok', expiresAt } : UNAVAILABLE;
}
