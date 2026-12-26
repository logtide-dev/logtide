import { BlockList, isIP } from 'node:net';
import { describe, expect, it } from 'vitest';
import { base64, byteLength, fromUtf8, ipFamily, ipRange, latin1, randomId, utf16be, utf16le, utf8 } from './portable.js';

// Node's own functions are the reference: what runs in a browser has to agree with them.
let seed = 7;
const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const pick = <T>(items: T[]) => items[random(items.length)];

describe('text as bytes', () => {
  const alphabet = ['a', '-', ' ', 'é', '€', '漢', '😀', '\ud800', '\udc00', '\u0000', '\ufeff', 'ß'];
  const texts = ['', ...Array.from({ length: 2000 }, () => Array.from({ length: random(9) }, () => pick(alphabet)).join(''))];

  it('agrees with Buffer', () => {
    for (const text of texts) {
      const buffer = Buffer.from(text, 'utf8');
      expect(byteLength(text)).toBe(buffer.length);
      expect([...utf8(text)]).toEqual([...buffer]);
      expect(fromUtf8(buffer)).toBe(buffer.toString('utf8'));
      expect([...utf16le(text)]).toEqual([...Buffer.from(text, 'utf16le')]);
      expect([...utf16be(text)]).toEqual([...Buffer.from(text, 'utf16le').swap16()]);
      expect(base64(buffer)).toBe(buffer.toString('base64'));
      expect(latin1(buffer)).toBe(buffer.toString('latin1'));
      const wide = Buffer.from(text, 'utf16le');
      expect(fromUtf8(wide)).toBe(wide.toString('utf8'));
    }
  });

  it('handles a long value', () => {
    const long = Buffer.from('x€'.repeat(200_000));
    expect(base64(long)).toBe(long.toString('base64'));
  });
});

describe('addresses', () => {
  const v4 = () => Array.from({ length: 4 }, () => pick([0, 1, 10, 127, 128, 192, 255])).join('.');
  const group = () => pick(['0', '1', 'ffff', 'FE80', '2001', 'db8', '00ab']);
  const v6 = () => {
    const kind = random(5);
    if (kind === 0) return Array.from({ length: 8 }, group).join(':');
    if (kind === 1) return `::ffff:${v4()}`;
    if (kind === 2) return `::${v4()}`;
    const head = Array.from({ length: random(4) }, group).join(':');
    return `${head}::${Array.from({ length: random(4) }, group).join(':')}`;
  };
  const odd = [
    '', ':', '::', ':::', '1::2::3', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '1.2.3.4 ', '::1.2.3', '::1.2.3.256',
    '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7::', '::2:3:4:5:6:7:8', '1::3:4:5:6:7:8', '12345::', 'g::', ':1::', '1:',
    '1:2:3:4:5:6:1.2.3.4', '1:2:3:4:5:6:7:1.2.3.4', '1.2.3.4::', '::1.2.3.4:5', '::ffff:01.2.3.4', '1..2.3', '-1.2.3.4', '1e1.2.3.4',
  ];
  const addresses = [...odd, ...Array.from({ length: 600 }, () => (random(2) ? v4() : v6()))];

  it('knows the same addresses as node:net', () => {
    for (const address of addresses) expect([address, ipFamily(address)]).toEqual([address, isIP(address)]);
  });

  it('puts them in the same ranges as BlockList', () => {
    const valid = addresses.filter((a) => isIP(a));
    let inside = 0;
    for (let i = 0; i < 40_000; i++) {
      const network = pick(valid);
      const address = pick(valid);
      const family = isIP(network);
      const bits = pick(family === 4 ? [0, 1, 7, 8, 9, 24, 31, 32] : [0, 1, 7, 8, 16, 64, 95, 96, 97, 104, 127, 128]);
      const list = new BlockList();
      list.addSubnet(network, bits, family === 4 ? 'ipv4' : 'ipv6');
      const expected = list.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');
      if (expected) inside++;
      expect([address, network, bits, ipRange(network, bits)!(address)]).toEqual([address, network, bits, expected]);
    }
    expect(inside).toBeGreaterThan(1000);
  });
});

it('makes version 4 ids', () => {
  const ids = Array.from({ length: 100 }, randomId);
  for (const id of ids) expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  expect(new Set(ids).size).toBe(100);
});
