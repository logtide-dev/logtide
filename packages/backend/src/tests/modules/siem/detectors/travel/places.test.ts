import { describe, it, expect } from 'vitest';
import { distanceKm } from '../../../../../modules/siem/detectors/travel/distance.js';
import {
  sharedAddresses,
  comparableIp,
  ipMatcher,
  isNotPublic,
  pairKey,
  placeKey,
  userKey,
} from '../../../../../modules/siem/detectors/travel/places.js';

const day = (n: number) => new Date(Date.parse('2026-03-01T00:00:00Z') + n * 86_400_000);
const use = (userKey: string, n: number, ip = '81.2.69.1') => ({ userKey, ip, at: day(n) });

describe('distanceKm', () => {
  it('measures Milan to London', () => {
    const km = distanceKm({ lat: 45.46, lon: 9.19 }, { lat: 51.51, lon: -0.13 });
    expect(km).toBeGreaterThan(950);
    expect(km).toBeLessThan(965);
  });

  it('crosses the antimeridian the short way', () => {
    expect(distanceKm({ lat: 0, lon: 179.5 }, { lat: 0, lon: -179.5 })).toBeCloseTo(111.19, 1);
  });

  it('ignores longitude at a pole and survives antipodes', () => {
    expect(distanceKm({ lat: 90, lon: 0 }, { lat: 90, lon: 135 })).toBeCloseTo(0, 6);
    expect(distanceKm({ lat: 89.5, lon: 0 }, { lat: 89.5, lon: 180 })).toBeCloseTo(111.19, 1);
    expect(distanceKm({ lat: 45, lon: 10 }, { lat: -45, lon: -170 })).toBeCloseTo(20015, 0);
  });
});

describe('userKey', () => {
  it('ignores case only where the system does', () => {
    expect(userKey(' Mario@ACME.com ')).toBe('mario@acme.com');
    expect(userKey('ACME\\Mario')).toBe('acme\\mario');
    expect(userKey(' Mario ')).toBe('Mario');
  });

  it('does not merge different ways of writing that may be different people', () => {
    const keys = ['mario', 'Mario', 'mario@acme.com', 'ACME\\mario', 'mario@acme.it'].map(userKey);
    expect(new Set(keys).size).toBe(5);
  });
});

describe('addresses', () => {
  it('recognises what is not public', () => {
    for (const ip of ['10.1.2.3', '172.31.0.1', '192.168.1.1', '127.0.0.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1%eth0', '::ffff:10.0.0.1']) {
      expect(isNotPublic(ip), ip).toBe(true);
    }
    for (const ip of ['81.2.69.1', '172.32.0.1', '2a00:1450::1', '[HASH:0123456789abcdef]', '']) {
      expect(isNotPublic(ip), ip).toBe(false);
    }
  });

  it('matches listed addresses and ranges, skipping malformed entries', () => {
    const listed = ipMatcher(['81.2.69.0/24', '2a00:1450::/32', '5.6.7.8', 'nonsense', '1.2.3.4/99']);
    expect(['81.2.69.200', '2a00:1450::5', '5.6.7.8', '::ffff:5.6.7.8'].every(listed)).toBe(true);
    expect(['81.2.70.1', '1.2.3.4'].some(listed)).toBe(false);
  });

  it('compares hashed addresses but not redacted ones', () => {
    expect(comparableIp('[HASH:0123456789abcdef]')).toBe('[HASH:0123456789abcdef]');
    expect(comparableIp('[REDACTED]')).toBeNull();
    expect(comparableIp('[REDACTED_IPV4]')).toBeNull();
    expect(comparableIp('::FFFF:5.6.7.8')).toBe('5.6.7.8');
  });
});

describe('sharedAddresses', () => {
  it('needs three different users within seven days of each other', () => {
    expect(sharedAddresses([use('a', 0), use('b', 1), use('a', 2)])('81.2.69.1', day(2))).toBe(false);
    expect(sharedAddresses([use('a', 0), use('b', 4), use('c', 8)])('81.2.69.1', day(4))).toBe(false);
    const exit = sharedAddresses([use('a', 0), use('b', 3), use('c', 7)]);
    expect([0, 3, 7].every((n) => exit('81.2.69.1', day(n)))).toBe(true);
    expect(exit('81.2.69.1', day(20))).toBe(false);
    expect(exit('81.2.69.2', day(3))).toBe(false);
  });

  it('does not depend on the order of the uses', () => {
    const uses = [use('c', 7), use('a', 0), use('b', 3)];
    expect(sharedAddresses(uses)('81.2.69.1', day(0))).toBe(true);
  });

  it('never counts a redacted address', () => {
    const uses = ['a', 'b', 'c'].map((u) => use(u, 0, '[REDACTED]'));
    expect(sharedAddresses(uses)('[REDACTED]', day(0))).toBe(false);
  });
});

describe('keys', () => {
  it('builds the same pair in both directions', () => {
    const milan = placeKey({ countryCode: 'IT', city: 'Milan' });
    const london = placeKey({ countryCode: 'GB', city: 'London' });
    expect(pairKey(milan, london)).toBe(pairKey(london, milan));
    expect(pairKey(milan, london)).toBe('gb/london~it/milan');
  });
});
