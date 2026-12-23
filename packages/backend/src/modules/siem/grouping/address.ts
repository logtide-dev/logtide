import { BlockList, isIP } from 'node:net';

/** What the hash action of masking writes in place of a value. */
const HASHED = /^\[HASH:[0-9a-f]{16}\]/;

const MAPPED_V4 = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;
const NAT64_V4 = /^64:ff9b::(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/;

function hexToV4(high: string | undefined, low: string): string {
  const h = parseInt(high || '0', 16);
  const l = parseInt(low, 16);
  return `${h >> 8}.${h & 255}.${l >> 8}.${l & 255}`;
}

/** Shortest lowercase form; an IPv4 written inside an IPv6 becomes the IPv4. */
function canonical(ip: string, family: number): string {
  if (family === 4) return ip;
  const v6 = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const inner = MAPPED_V4.exec(v6) ?? NAT64_V4.exec(v6);
  return inner ? hexToV4(inner[1], inner[2]) : v6;
}

/**
 * The address in a log value, in one canonical form: without port, brackets,
 * zone or quotes. A hashed value is returned as it is. Null when the value is
 * not one address (hidden by masking, a host name, garbage).
 */
export function parseAddress(raw: string): string | null {
  let text = raw.trim();
  if (text.length > 200) return null;
  // Forwarded: for="[2001:db8::1]:443";proto=https
  const forwarded = /(?:^|;)\s*for=([^;]+)/i.exec(text);
  if (forwarded) text = forwarded[1].trim();
  text = text.replace(/^["']|["']$/g, '').replace(/^\//, '');

  const hashed = HASHED.exec(text);
  if (hashed) return /^(?::\d{1,5})?$/.test(text.slice(hashed[0].length)) ? hashed[0] : null;

  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(text);
  if (bracketed) text = bracketed[1];
  else if (/^[\d.]+:\d{1,5}$/.test(text)) text = text.slice(0, text.indexOf(':'));
  text = text.replace(/%.*$/, '').replace(/^([\d.]+)\/32$|^([\da-fA-F:.]+)\/128$/, '$1$2');

  const family = isIP(text);
  return family === 0 ? null : canonical(text, family);
}

export function isHashedValue(value: string): boolean {
  return HASHED.test(value);
}

function blockList(ranges: [string, number][]): BlockList {
  const list = new BlockList();
  for (const [address, prefix] of ranges) {
    list.addSubnet(address, prefix, isIP(address) === 6 ? 'ipv6' : 'ipv4');
  }
  return list;
}

function listed(list: BlockList, address: string): boolean {
  const family = isIP(address);
  return family !== 0 && list.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

// Never somebody: loopback, unspecified, multicast, reserved and broadcast.
const NOBODY = blockList([
  ['0.0.0.0', 8], ['127.0.0.0', 8], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ['::', 128], ['::1', 128], ['ff00::', 8],
]);

const PRIVATE = blockList([
  ['10.0.0.0', 8], ['100.64.0.0', 10], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['fc00::', 7], ['fe80::', 10],
]);

export type AddressKind = 'public' | 'private' | 'nobody';

/** `address` comes from parseAddress. A hashed one counts as public. */
export function addressKind(address: string): AddressKind {
  if (isHashedValue(address)) return 'public';
  if (listed(NOBODY, address)) return 'nobody';
  return listed(PRIVATE, address) ? 'private' : 'public';
}

export interface AddressMatcher {
  has(address: string): boolean;
}

/** An address or a range as people type it, or null when it is neither. */
export function parseRange(entry: string): { address: string; prefix: number } | null {
  const [head, bits, ...rest] = entry.trim().split('/');
  if (rest.length > 0) return null;
  const typed = head.trim();
  if (isIP(typed) === 0) return null;
  const address = canonical(typed, isIP(typed));
  const width = isIP(address) === 6 ? 128 : 32;
  if (bits === undefined) return { address, prefix: width };
  if (!/^\d{1,3}$/.test(bits)) return null;
  // 10.0.0.0/8 written as ::ffff:10.0.0.0/104.
  const prefix = Number(bits) - (isIP(typed) === 6 && width === 32 ? 96 : 0);
  return prefix < 0 || prefix > width ? null : { address, prefix };
}

const matchers = new WeakMap<readonly string[], AddressMatcher>();

/** Matches addresses, ranges and hashed values; entries that are none of these match nothing. */
export function addressMatcher(entries: readonly string[]): AddressMatcher {
  const known = matchers.get(entries);
  if (known) return known;
  const hashed = new Set<string>();
  const ranges: [string, number][] = [];
  for (const entry of entries) {
    if (isHashedValue(entry)) {
      hashed.add(entry);
      continue;
    }
    const range = parseRange(entry);
    if (range) ranges.push([range.address, range.prefix]);
  }
  const list = blockList(ranges);
  const matcher = {
    has: (address: string) => (isHashedValue(address) ? hashed.has(address) : listed(list, address)),
  };
  matchers.set(entries, matcher);
  return matcher;
}

// An address masked in a text ("81.2.***.***") means the text held one more.
const HIDDEN_IN_TEXT = /\d{1,3}\.\d{1,3}\.\*{3}\.\*{3}|\[REDACTED_IP\]/;
const V4_IN_TEXT = /(?<![\w.-]|\w\/)\d{1,3}(?:\.\d{1,3}){3}(?![\w-]|\.\w)/g;
const V6_IN_TEXT = /(?<![\w:.])[0-9a-fA-F]{0,4}(?::[0-9a-fA-F]{0,4}){2,7}(?::?\d{1,3}(?:\.\d{1,3}){3})?(?![\w:]|\.\d)/g;
const MAX_TEXT = 65_536;

/**
 * Addresses written in a free text, canonical and without repetitions. Empty
 * when the text cannot be read whole (too long, or one was masked), because
 * callers rely on knowing them all.
 */
export function addressesInText(text: string): string[] {
  if (text.length > MAX_TEXT || HIDDEN_IN_TEXT.test(text)) return [];
  const found = new Set<string>();
  const rest = text.replace(V6_IN_TEXT, (candidate) => {
    // "::" and "a::b" are more often code than addresses.
    const groups = candidate.split(':').filter(Boolean).length;
    const address = groups >= 3 || /^::ffff:/i.test(candidate) ? parseAddress(candidate) : null;
    if (!address) return candidate;
    found.add(address);
    return ' ';
  });
  for (const candidate of rest.match(V4_IN_TEXT) ?? []) {
    const address = parseAddress(candidate);
    if (address) found.add(address);
  }
  return [...found];
}
