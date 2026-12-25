/**
 * Bytes, addresses and ids without Node's Buffer and node:net, so the engine also
 * runs in a browser. portable.test.ts compares every function with Node's.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** Length of a text in UTF-8, without writing it out. */
export function byteLength(text: string): number {
  let bytes = text.length;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) continue;
    if (code < 0x800) bytes += 1;
    else {
      bytes += 2;
      // A pair is four bytes for its two units; half a pair is written as U+FFFD.
      if (code >= 0xd800 && code < 0xdc00) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next < 0xe000) i++;
      }
    }
  }
  return bytes;
}

export const utf8 = (text: string): Uint8Array => encoder.encode(text);
export const fromUtf8 = (bytes: Uint8Array): string => decoder.decode(bytes);

export function utf16le(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes[i * 2] = code & 0xff;
    bytes[i * 2 + 1] = code >> 8;
  }
  return bytes;
}

export function utf16be(text: string): Uint8Array {
  const bytes = utf16le(text);
  for (let i = 0; i < bytes.length; i += 2) [bytes[i], bytes[i + 1]] = [bytes[i + 1], bytes[i]];
  return bytes;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

/** One character per byte. */
export function latin1(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return text;
}

export const base64 = (bytes: Uint8Array): string => btoa(latin1(bytes));

function parseV4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) < 256)) return null;
  return parts.map(Number);
}

function parseV6(address: string): number[] | null {
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const read = (half: string, last: boolean): number[] | null => {
    if (half === '') return [];
    const bytes: number[] = [];
    const groups = half.split(':');
    for (const [i, group] of groups.entries()) {
      if (last && i === groups.length - 1 && group.includes('.')) {
        const v4 = parseV4(group);
        if (!v4) return null;
        bytes.push(...v4);
      } else if (/^[\da-f]{1,4}$/i.test(group)) {
        const value = parseInt(group, 16);
        bytes.push(value >> 8, value & 0xff);
      } else return null;
    }
    return bytes;
  };
  const head = read(halves[0], halves.length === 1);
  const tail = halves.length === 2 ? read(halves[1], true) : [];
  if (!head || !tail) return null;
  const missing = 16 - head.length - tail.length;
  // "::" stands for at least one group.
  if (halves.length === 1 ? missing !== 0 : missing < 2) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

const parse = (address: string) => (address.includes(':') ? parseV6(address) : parseV4(address));

/** 4 or 6, or 0 when it is not an address. */
export function ipFamily(address: string): 0 | 4 | 6 {
  const bytes = parse(address);
  return bytes ? (bytes.length === 4 ? 4 : 6) : 0;
}

/** Tells whether an address is in a range. An IPv4 address is also `::ffff:` followed by it. */
export type IpRange = (address: string) => boolean;

const MAPPED = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff];
const asV6 = (bytes: number[]) => (bytes.length === 4 ? [...MAPPED, ...bytes] : bytes);

/** The first `bits` bits of `network`, or null when it is not an address. */
export function ipRange(network: string, bits: number): IpRange | null {
  const parsed = parse(network);
  if (!parsed) return null;
  const start = asV6(parsed);
  const length = parsed.length === 4 ? bits + 96 : bits;
  const whole = length >> 3;
  const mask = (0xff00 >> (length & 7)) & 0xff;
  return (address) => {
    const own = parse(address);
    if (!own) return false;
    const bytes = asV6(own);
    for (let i = 0; i < whole; i++) if (bytes[i] !== start[i]) return false;
    return mask === 0 || (bytes[whole] & mask) === (start[whole] & mask);
  };
}

/** The first and last address of a range such as "10.0.0.0/8", as IPv6, or null when it is not one. */
export function ipBounds(network: string, bits: number): [string, string] | null {
  const parsed = parse(network);
  if (!parsed) return null;
  const length = parsed.length === 4 ? bits + 96 : bits;
  const edge = (fill: number) => {
    const bytes = asV6(parsed).map((b, i) => {
      const mask = (0xff00 >> Math.min(8, Math.max(0, length - i * 8))) & 0xff;
      return (b & mask) | (fill & ~mask & 0xff);
    });
    return Array.from({ length: 8 }, (_, i) => ((bytes[i * 2] << 8) | bytes[i * 2 + 1]).toString(16)).join(':');
  };
  return [edge(0), edge(0xff)];
}

/** A random UUID. `crypto.randomUUID` is missing on pages served without https. */
export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
