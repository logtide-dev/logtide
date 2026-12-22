import { BlockList, isIP } from 'node:net';
import { normalizeIp } from '../../../auth/origin-allowlist.js';
import type { IpUse, SignIn, SkipReason } from './types.js';

export const MAX_RADIUS_KM = 500;
export const EXIT_USERS = 3;
export const EXIT_WINDOW_MS = 7 * 86_400_000;
/** A sender time further ahead of the server than this is wrong. */
export const CLOCK_TOLERANCE_MS = 5 * 60_000;

/**
 * One key for the ways of writing a user that certainly mean the same one.
 *
 * - surrounding spaces never matter
 * - `name@domain` and `DOMAIN\name` ignore case, their systems do
 * - a bare name keeps its case (Unix names are case sensitive)
 * - `mario`, `mario@acme.com` and `ACME\mario` stay three users: nothing in the
 *   log says they are one person
 */
export function userKey(raw: string): string {
  const user = raw.trim();
  return user.includes('@') || user.includes('\\') ? user.toLowerCase() : user;
}

/** A matcher for addresses and CIDR ranges. Malformed entries match nothing. */
export function ipMatcher(entries: string[]): (ip: string) => boolean {
  const list = new BlockList();
  for (const entry of entries) {
    const [address, prefix, ...rest] = entry.trim().split('/');
    const ip = normalizeIp(address);
    const family = isIP(ip);
    if (!family || rest.length) continue;
    const type = family === 6 ? 'ipv6' : 'ipv4';
    if (prefix === undefined) list.addAddress(ip, type);
    else if (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 6 ? 128 : 32)) {
      list.addSubnet(ip, Number(prefix), type);
    }
  }
  return (raw) => {
    const ip = normalizeIp(raw);
    const family = isIP(ip);
    return family !== 0 && list.check(ip, family === 6 ? 'ipv6' : 'ipv4');
  };
}

/** Private, shared, loopback, link local, multicast and reserved addresses. */
export const isNotPublic = ipMatcher([
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/3',
  '::/127',
  'fc00::/7',
  'fe80::/10',
  'ff00::/8',
]);

const HASH_LABEL = /^\[HASH:[0-9a-f]{16}\]$/;

/**
 * The form of an address that two uses can be compared by, or null. A hashed
 * address still tells two users apart; a redacted one is the same for everyone.
 */
export function comparableIp(ip: string | null): string | null {
  if (!ip) return null;
  if (HASH_LABEL.test(ip)) return ip;
  const normal = normalizeIp(ip);
  return isIP(normal) ? normal : null;
}

/**
 * Tells whether an address was a company exit at a given time: used by at least
 * three users within one span of seven days that includes that time.
 */
export function companyExits(uses: IpUse[]): (ip: string, at: Date) => boolean {
  const byIp = new Map<string, { user: string; t: number }[]>();
  for (const use of uses) {
    const ip = comparableIp(use.ip);
    if (!ip) continue;
    const list = byIp.get(ip) ?? [];
    list.push({ user: use.userKey, t: use.at.getTime() });
    byIp.set(ip, list);
  }

  const busy = new Map<string, [number, number][]>();
  for (const [ip, list] of byIp) {
    list.sort((a, b) => a.t - b.t);
    const inWindow = new Map<string, number>();
    const spans: [number, number][] = [];
    let end = 0;
    for (const first of list) {
      while (end < list.length && list[end].t <= first.t + EXIT_WINDOW_MS) {
        inWindow.set(list[end].user, (inWindow.get(list[end].user) ?? 0) + 1);
        end++;
      }
      if (inWindow.size >= EXIT_USERS) spans.push([first.t, first.t + EXIT_WINDOW_MS]);
      const left = inWindow.get(first.user)! - 1;
      if (left) inWindow.set(first.user, left);
      else inWindow.delete(first.user);
    }
    if (spans.length) busy.set(ip, spans);
  }

  return (raw, at) => {
    const ip = comparableIp(raw);
    const t = at.getTime();
    return ip !== null && (busy.get(ip)?.some(([from, to]) => t >= from && t <= to) ?? false);
  };
}

export interface PlaceFilters {
  isListed: (ip: string) => boolean;
  isProxy: (ip: string) => boolean;
  isExit: (ip: string, at: Date) => boolean;
}

/** Why a sign-in cannot be used to measure a speed, or null when it can. */
export function skipReason(signIn: SignIn, filters: PlaceFilters): SkipReason | null {
  const { ip, at, place } = signIn;
  if (at.getTime() > signIn.recordedAt.getTime() + CLOCK_TOLERANCE_MS) return 'clock_ahead';
  if (ip) {
    if (isNotPublic(ip)) return 'private_ip';
    if (filters.isProxy(ip)) return 'proxy_ip';
    if (filters.isListed(ip)) return 'listed_ip';
    if (filters.isExit(ip, at)) return 'company_exit';
  }
  if (!place?.city?.trim() || !(Math.abs(place.lat) <= 90) || !(Math.abs(place.lon) <= 180)) return 'no_city';
  if ((place.accuracyKm ?? 0) > MAX_RADIUS_KM) return 'wide_radius';
  return null;
}

export function placeKey(place: { countryCode: string; city: string | null }): string {
  return `${place.countryCode}/${place.city ?? ''}`.trim().toLowerCase();
}

/** The same whichever place comes first. */
export function pairKey(a: string, b: string): string {
  return a < b ? `${a}~${b}` : `${b}~${a}`;
}
