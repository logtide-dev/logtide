import { describe, it, expect } from 'vitest';
import { normalizeDomain, requiresManualDate } from '../../../../modules/monitoring/domain-expiry/domain.js';

describe('normalizeDomain', () => {
  it.each([
    ['google.com', 'google.com', false],
    ['  GOOGLE.com. ', 'google.com', false],
    ['www.shop.google.co.uk', 'google.co.uk', true],
    ['foo.github.io', 'github.io', true],
    ['_dmarc.google.com', 'google.com', true],
  ])('%s becomes %s', (input, domain, reduced) => {
    expect(normalizeDomain(input)).toMatchObject({ ok: true, domain, reduced });
  });

  it('gives one punycode form for unicode, capitals and punycode input', () => {
    const forms = ['città.it', 'CITTÀ.IT', 'www.Città.it', 'xn--citt-3na.it', 'XN--CITT-3NA.IT'];
    for (const input of forms) {
      expect(normalizeDomain(input)).toMatchObject({ ok: true, domain: 'xn--citt-3na.it', unicode: 'città.it' });
    }
    expect(normalizeDomain('сайт.рф')).toMatchObject({ ok: true, domain: 'xn--80aswg.xn--p1ai' });
  });

  it.each([
    '', 'localhost', 'co.uk', 'com', '192.168.1.1', '0x7f.1', '[::1]', 'server.local', 'db.internal',
    'https://google.com', 'google.com/path', 'google.com:443', 'user@google.com', 'goo gle.com',
    'google.com\r\nfoo', '-bad.com', 'bad_.com', 'a%2eb.com', `${'a'.repeat(64)}.com`,
  ])('refuses %j', (input) => {
    expect(normalizeDomain(input).ok).toBe(false);
  });
});

describe('requiresManualDate', () => {
  it('is true for the registries that publish no expiry', () => {
    for (const d of ['google.de', 'google.eu', 'google.at', 'google.ch', 'google.es', 'google.nl', 'google.be', 'google.com.au']) {
      expect(requiresManualDate(d)).toBe(true);
    }
    expect(requiresManualDate('google.it')).toBe(false);
    expect(requiresManualDate('google.com')).toBe(false);
  });
});
