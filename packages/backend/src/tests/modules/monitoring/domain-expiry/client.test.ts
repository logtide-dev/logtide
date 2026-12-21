import { describe, it, expect, vi } from 'vitest';
import { createRegistryClient, type RegistryTransport } from '../../../../modules/monitoring/domain-expiry/resolve.js';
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

const lookup = (transport: RegistryTransport, domain: string) => createRegistryClient(transport).lookup(domain, 5000, NOW);

describe('registry client', () => {
  it('uses RDAP first and does not touch WHOIS', async () => {
    const t = fakeTransport();
    expect(await lookup(t, 'google.com')).toMatchObject({ ok: true, source: 'rdap' });
    expect(t.whois).not.toHaveBeenCalled();
  });

  it('asks WHOIS, at the server IANA names, when there is no RDAP', async () => {
    const t = fakeTransport();
    expect(await lookup(t, 'google.it')).toMatchObject({ ok: true, source: 'whois' });
    expect(t.whois).toHaveBeenCalledWith('whois.nic.it', 'google.it', 5000);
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
    await client.lookup('google.io', 5000, NOW);
    await client.lookup('other.io', 5000, NOW);
    expect(whois.mock.calls.filter(([server]) => server === 'whois.nic.zz')).toHaveLength(1);
    await client.lookup('other.io', 5000, new Date(NOW.getTime() + 3_600_000));
    expect(whois.mock.calls.filter(([server]) => server === 'whois.nic.zz')).toHaveLength(2);
  });
});
