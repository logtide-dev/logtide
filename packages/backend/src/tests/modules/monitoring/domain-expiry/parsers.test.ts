import { describe, it, expect } from 'vitest';
import { createServer } from 'node:net';
import {
  parseWhois,
  parseIanaWhois,
  whoisExchange,
} from '../../../../modules/monitoring/domain-expiry/whois.js';
import { parseBootstrap, parseRdapDomain } from '../../../../modules/monitoring/domain-expiry/rdap.js';
import { fixture } from './fixtures.js';

const iso = (v: { kind: string; expiresAt?: Date }) => v.expiresAt?.toISOString();

describe('parseWhois on recorded answers', () => {
  it.each([
    ['com', 'google.com', '2028-09-14T04:00:00.000Z'],
    ['it', 'google.it', '2027-04-21T23:59:59.000Z'],
    ['io', 'google.io', '2027-09-30T01:00:00.000Z'],
    ['us', 'google.us', '2027-04-18T23:59:59.000Z'],
    ['fr', 'google.fr', '2027-12-30T17:16:48.000Z'],
    ['uk', 'google.co.uk', '2027-02-14T23:59:59.000Z'],
  ])('.%s gives the expiry', (tld, domain, expected) => {
    const verdict = parseWhois(fixture(`whois-${tld}.txt`), domain);
    expect(verdict.kind).toBe('ok');
    expect(iso(verdict)).toBe(expected);
  });

  it.each([
    ['jp', 'google.jp', '2027-05-31T23:59:59.000Z'],
    ['cojp', 'google.co.jp', '2027-03-31T23:59:59.000Z'],
    ['tr', 'google.com.tr', '2027-08-22T23:59:59.000Z'],
  ])('.%s prints its own format', (file, domain, expected) => {
    expect(iso(parseWhois(fixture(`whois-${file}.txt`), domain))).toBe(expected);
  });

  it.each(['nl', 'be'])('.%s answers without an expiry', (tld) => {
    expect(parseWhois(fixture(`whois-${tld}.txt`), `google.${tld}`)).toEqual({ kind: 'not_published' });
  });

  it('.au answers without an expiry', () => {
    expect(parseWhois(fixture('whois-au.txt'), 'google.com.au')).toEqual({ kind: 'not_published' });
  });

  it.each([
    ['newlines', '\n'.repeat(65_000)],
    ['spaces', ' '.repeat(65_000)],
    ['blank indented lines', ' \n'.repeat(32_000)],
    ['a label then newlines', `Domain: google.com\nstatus:${'\n'.repeat(65_000)}x`],
  ])('reads 64 KB of %s quickly', (_name, text) => {
    const started = performance.now();
    parseWhois(text, 'google.com');
    parseIanaWhois(text);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it.each(['de', 'eu', 'at'])('.%s answers without an expiry', (tld) => {
    expect(parseWhois(fixture(`whois-${tld}.txt`), `google.${tld}`)).toEqual({ kind: 'not_published' });
  });

  it.each(['com', 'it', 'io'])('.%s unregistered name is not found', (tld) => {
    const verdict = parseWhois(fixture(`whois-notfound-${tld}.txt`), `qzxv-no-such-domain-7f3a9.${tld}`);
    expect(verdict).toEqual({ kind: 'not_found' });
  });

  it('reads a refusal as unavailable and flags it', () => {
    expect(parseWhois(fixture('whois-ch.txt'), 'google.ch')).toEqual({ kind: 'unavailable', refused: true });
  });

  it.each([
    ['empty answer', ''],
    ['an error page', '<html><body>503 Service Unavailable</body></html>'],
    ['a rate limit message', 'Query rate limit exceeded. Try again later.'],
    ['the record of another domain', 'Domain Name: other.com\nRegistry Expiry Date: 2020-01-01T00:00:00Z\n'],
    ['an ambiguous date', 'Domain Name: google.com\nRegistry Expiry Date: 03/04/2027\n'],
    ['an impossible date', 'Domain Name: google.com\nRegistry Expiry Date: 2027-02-30\n'],
    ['an empty date', 'Domain Name: google.com\nRegistry Expiry Date:\nStatus: ok\n'],
    ['a record cut short', 'Domain Name: google.com\n'],
  ])('never guesses from %s', (_name, text) => {
    expect(parseWhois(text, 'google.com').kind).toBe('unavailable');
  });
});

describe('parseIanaWhois', () => {
  it('returns the server IANA names', () => {
    expect(parseIanaWhois(fixture('iana-it.txt'))).toBe('whois.nic.it');
    expect(parseIanaWhois(fixture('iana-com.txt'))).toBe('whois.verisign-grs.com');
  });

  it('returns null when IANA lists none', () => {
    expect(parseIanaWhois(fixture('iana-uk.txt'))).toBeNull();
  });

  it('returns undefined for an unreadable answer', () => {
    expect(parseIanaWhois('garbage')).toBeUndefined();
    expect(parseIanaWhois('')).toBeUndefined();
  });

  it('refuses a server that is not a plain hostname', () => {
    expect(parseIanaWhois('domain: X\nwhois: 127.0.0.1\n')).toBeUndefined();
    expect(parseIanaWhois('domain: X\nwhois: localhost\n')).toBeUndefined();
  });
});

describe('parseRdapDomain on recorded answers', () => {
  it.each([
    ['com', 'google.com', '2028-09-14T04:00:00.000Z'],
    ['uk', 'google.co.uk', '2027-02-14T11:29:16.000Z'],
    ['fr', 'google.fr', '2027-12-30T17:16:48.000Z'],
  ])('.%s gives the expiry', (tld, domain, expected) => {
    expect(iso(parseRdapDomain(fixture(`rdap-${tld}.json`), domain))).toBe(expected);
  });

  it('reports a record without expiration as not published', () => {
    const body = JSON.stringify({ objectClassName: 'domain', ldhName: 'google.com', events: [] });
    expect(parseRdapDomain(body, 'google.com')).toEqual({ kind: 'not_published' });
  });

  it.each([
    'not json',
    '{}',
    'null',
    JSON.stringify({ objectClassName: 'domain', ldhName: 'other.com', events: [] }),
    JSON.stringify({
      objectClassName: 'domain',
      ldhName: 'google.com',
      events: [{ eventAction: 'expiration', eventDate: 'soon' }],
    }),
  ])('reads %s as unavailable', (body) => {
    expect(parseRdapDomain(body, 'google.com').kind).toBe('unavailable');
  });

  it('keeps only https servers from the bootstrap file', () => {
    const map = parseBootstrap(fixture('rdap-bootstrap.json'));
    expect(map?.get('com')).toBe('https://rdap.verisign.com/com/v1/');
    expect(map?.get('it')).toBeUndefined();
    expect(parseBootstrap('{"services":[[["zz"],["http://rdap.example/"]]]}')).toBeNull();
    expect(parseBootstrap('oops')).toBeNull();
  });
});

describe('whoisExchange', () => {
  async function serve(handler: (socket: import('node:net').Socket, query: string) => void) {
    const server = createServer((socket) => socket.once('data', (d) => handler(socket, d.toString())));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return { port, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  it('sends the query and returns the whole answer', async () => {
    const s = await serve((socket, query) => socket.end(`you asked ${query.trim()}`));
    await expect(whoisExchange('127.0.0.1', s.port, 'google.it', { timeoutMs: 2000, maxBytes: 1000 })).resolves.toBe(
      'you asked google.it'
    );
    await s.close();
  });

  it('gives up on a silent server', async () => {
    const s = await serve((socket) => socket.on('error', () => {}));
    await expect(whoisExchange('127.0.0.1', s.port, 'x', { timeoutMs: 100, maxBytes: 1000 })).rejects.toThrow(/timed out/);
    void s.close();
  });

  it('refuses an oversized answer', async () => {
    const s = await serve((socket) => {
      socket.on('error', () => {});
      socket.end('x'.repeat(5000));
    });
    await expect(whoisExchange('127.0.0.1', s.port, 'x', { timeoutMs: 2000, maxBytes: 100 })).rejects.toThrow(/too large/);
    await s.close();
  });
});
