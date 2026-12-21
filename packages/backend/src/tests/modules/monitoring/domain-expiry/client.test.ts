import { describe, it, expect, vi } from 'vitest';
import {
  createRegistryClient,
  LOOKUP_DEADLINE_MS,
  REQUEST_TIMEOUT_MS,
  type RegistryTransport,
} from '../../../../modules/monitoring/domain-expiry/resolve.js';
import { CLAIM_MS } from '../../../../modules/monitoring/domain-expiry/cache.js';
import { fixture } from './fixtures.js';

const NOW = new Date('2026-12-21T12:00:00Z');

/** Fake registries answering with the recorded responses. */
function fakeTransport(overrides: Partial<RegistryTransport> = {}) {
  const transport: RegistryTransport = {
    get: vi.fn(async (url: string) => {
      if (url === 'https://data.iana.org/rdap/dns.json') return { status: 200, body: fixture('rdap-bootstrap.json') };
      if (url.endsWith('/domain/google.com')) return { status: 200, body: fixture('rdap-com.json') };
      if (url.endsWith('/domain/google.co.uk')) return { status: 200, body: fixture('rdap-uk.json') };
      return { status: 404, body: '' };
    }),
    whois: vi.fn(async (server: string, query: string) => {
      if (server === 'whois.iana.org') {
        if (query === 'com') return fixture('iana-com.txt');
        if (query === 'uk') return fixture('iana-uk.txt');
        if (query === 'it') return fixture('iana-it.txt');
        return `domain: ${query.toUpperCase()}\nwhois: whois.nic.${query}\n`;
      }
      return fixture(`whois-${query.split('.').pop()}.txt`);
    }),
    ...overrides,
  };
  return transport;
}

const lookup = (transport: RegistryTransport, domain: string) => createRegistryClient(transport).lookup(domain, NOW);

describe('registry client', () => {
  it('uses RDAP first and does not touch WHOIS', async () => {
    const t = fakeTransport();
    expect(await lookup(t, 'google.com')).toMatchObject({ ok: true, source: 'rdap' });
    expect(t.whois).not.toHaveBeenCalled();
  });

  it('asks WHOIS, at the server IANA names, when there is no RDAP', async () => {
    const t = fakeTransport();
    expect(await lookup(t, 'google.it')).toMatchObject({ ok: true, source: 'whois' });
    expect(t.whois).toHaveBeenCalledWith('whois.nic.it', 'google.it', REQUEST_TIMEOUT_MS);
  });

  it('falls back to WHOIS when RDAP fails', async () => {
    const t = fakeTransport({
      get: vi.fn(async (url: string) =>
        url.includes('dns.json') ? { status: 200, body: fixture('rdap-bootstrap.json') } : { status: 500, body: '' }
      ),
    });
    expect(await lookup(t, 'google.com')).toMatchObject({ ok: true, source: 'whois' });
  });

  it('does not ask registries known to publish no expiry', async () => {
    const t = fakeTransport();
    for (const domain of ['google.de', 'google.eu', 'google.at', 'google.ch', 'google.es']) {
      expect(await lookup(t, domain)).toEqual({ ok: false, reason: 'not_published' });
    }
    expect(t.get).not.toHaveBeenCalled();
    expect(t.whois).not.toHaveBeenCalled();
  });

  it('reports not found', async () => {
    const t = fakeTransport({
      whois: vi.fn(async (server: string) =>
        server === 'whois.iana.org' ? fixture('iana-com.txt') : fixture('whois-notfound-com.txt')
      ),
    });
    expect(await lookup(t, 'qzxv-no-such-domain-7f3a9.com')).toEqual({ ok: false, reason: 'not_found' });
  });

  it('is unavailable, not unpublished, when RDAP fails and WHOIS has no date', async () => {
    const t = fakeTransport({
      get: vi.fn(async (url: string) => {
        if (url.includes('dns.json')) return { status: 200, body: fixture('rdap-bootstrap.json') };
        throw new Error('ECONNRESET');
      }),
      whois: vi.fn(async (server: string) =>
        server === 'whois.iana.org' ? fixture('iana-com.txt') : 'Domain Name: google.com\nStatus: ok\n'
      ),
    });
    expect(await lookup(t, 'google.com')).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('is unavailable when the bootstrap file cannot be read and WHOIS has nothing', async () => {
    const t = fakeTransport({
      get: vi.fn(async () => ({ status: 503, body: '' })),
      whois: vi.fn(async () => {
        throw new Error('timeout');
      }),
    });
    expect(await lookup(t, 'google.com')).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('leaves a server alone for a while after it refuses', async () => {
    const whois = vi.fn(async (server: string, query: string) =>
      server === 'whois.iana.org' ? `domain: ${query}\nwhois: whois.nic.zz\n` : fixture('whois-ch.txt')
    );
    const client = createRegistryClient(fakeTransport({ whois }));
    await client.lookup('google.io', NOW);
    await client.lookup('other.io', NOW);
    expect(whois.mock.calls.filter(([server]) => server === 'whois.nic.zz')).toHaveLength(1);
    await client.lookup('other.io', new Date(NOW.getTime() + 3_600_000));
    expect(whois.mock.calls.filter(([server]) => server === 'whois.nic.zz')).toHaveLength(2);
  });
});

describe('the time one lookup may take', () => {
  const hang = () => new Promise<never>(() => {});

  it('is bounded as a whole, also when no request ever settles', async () => {
    const client = createRegistryClient({ get: hang, whois: hang }, { requestMs: 40, deadlineMs: 90 });
    const started = Date.now();
    expect(await client.lookup('google.com', NOW)).toEqual({ ok: false, reason: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(400);
  });

  it('hands each request no more than what is left', async () => {
    const given: number[] = [];
    const slow = (ms: number) => {
      given.push(ms);
      return new Promise<never>((_, reject) => setTimeout(() => reject(new Error('t')), ms));
    };
    const client = createRegistryClient(
      { get: (_url, ms) => slow(ms), whois: (_server, _query, ms) => slow(ms) },
      { requestMs: 200, deadlineMs: 300 }
    );
    await client.lookup('google.com', NOW);
    expect(given[0]).toBe(200);
    expect(given[1]).toBeGreaterThan(0);
    expect(given[1]).toBeLessThanOrEqual(105);
  });

  it('ends well before the claim on the domain does', () => {
    expect(LOOKUP_DEADLINE_MS).toBeLessThan(CLAIM_MS / 2);
  });
});
