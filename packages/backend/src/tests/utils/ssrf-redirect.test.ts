import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
  safeFetch,
  isBlockedAddress,
  __setSafeFetchImpl,
  RequestRefusedError,
  SsrfBlockedError,
} from '../../utils/ssrf-guard.js';
import { startServer, redirectUrl, serveOrigins, type LocalServer } from '../helpers/redirect-servers.js';

let a: LocalServer;
let b: LocalServer;

beforeAll(async () => {
  [a, b] = [await startServer(), await startServer()];
});
afterAll(async () => {
  await Promise.all([a.close(), b.close()]);
});
afterEach(() => {
  a.seen.length = 0;
  b.seen.length = 0;
  __setSafeFetchImpl(null);
});

const SECRETS = {
  Authorization: 'Bearer top-secret',
  'Proxy-Authorization': 'Basic top-secret',
  Cookie: 'session=top-secret',
  'X-Api-Key': 'top-secret',
  'X-Logtide-Signature': 'top-secret',
  Accept: 'application/json',
  'User-Agent': 'LogTide/1.0',
};
const local = { allowPrivate: true };
const STATUSES = [301, 302, 303, 307, 308];

describe('redirect to another origin', () => {
  it.each(STATUSES)('takes no configured header along (%i)', async (status) => {
    const res = await safeFetch(redirectUrl(a, status, `${b.origin}/end`), { headers: SECRETS }, local);

    expect(res.status).toBe(200);
    const got = b.seen[0].headers;
    expect(JSON.stringify(got)).not.toContain('top-secret');
    expect(got.accept).toBe('application/json');
    expect(got['user-agent']).toBe('LogTide/1.0');
    expect(a.seen[0].headers.authorization).toBe('Bearer top-secret');
  });

  it('does not give the headers back on the way to the first origin', async () => {
    const back = redirectUrl(b, 307, `${a.origin}/end`);
    await safeFetch(redirectUrl(a, 307, back), { headers: SECRETS }, local);

    expect(a.seen).toHaveLength(2);
    expect(a.seen[1].headers.authorization).toBeUndefined();
    expect(a.seen[1].headers['x-api-key']).toBeUndefined();
  });

  it.each([
    [301, 'PUT'],
    [302, 'PATCH'],
    [307, 'POST'],
    [308, 'POST'],
  ])('refuses to send the body of a %i %s there', async (status, method) => {
    const request = safeFetch(redirectUrl(a, status, `${b.origin}/end?token=q`), { method, body: 'log line' }, local);

    const error = await request.catch((e) => e);
    expect(error).toBeInstanceOf(RequestRefusedError);
    expect(error.status).toBe(status);
    expect(error.message).toContain(b.origin);
    expect(error.message).not.toContain('token=q');
    expect(b.seen).toHaveLength(0);
  });

  it.each([301, 302, 303])('turns a POST into a bodyless GET on %i, as the Fetch standard does', async (status) => {
    await safeFetch(
      redirectUrl(a, status, `${b.origin}/end`),
      { method: 'POST', body: 'log line', headers: { 'Content-Type': 'text/plain' } },
      local,
    );

    expect(b.seen[0]).toMatchObject({ method: 'GET', body: '' });
    expect(b.seen[0].headers['content-type']).toBeUndefined();
  });

  it.each([301, 302])('refuses a kept POST on %i', async (status) => {
    const request = safeFetch(
      redirectUrl(a, status, `${b.origin}/end`),
      { method: 'POST', body: 'log line' },
      { ...local, keepPost: true },
    );

    await expect(request).rejects.toBeInstanceOf(RequestRefusedError);
    expect(b.seen).toHaveLength(0);
  });

  it('keeps the method of a request without a body', async () => {
    await safeFetch(redirectUrl(a, 307, `${b.origin}/end`), { method: 'DELETE' }, local);
    expect(b.seen[0].method).toBe('DELETE');
  });
});

describe('redirect within the origin', () => {
  it.each(STATUSES)('keeps the headers (%i)', async (status) => {
    await safeFetch(redirectUrl(a, status, '/end'), { headers: SECRETS }, local);
    expect(a.seen[1].headers.authorization).toBe('Bearer top-secret');
    expect(a.seen[1].headers['x-api-key']).toBe('top-secret');
  });

  it.each([
    [301, 'GET', ''],
    [302, 'GET', ''],
    [303, 'GET', ''],
    [307, 'POST', 'log line'],
    [308, 'POST', 'log line'],
  ])('%i sends a POST on as %s', async (status, method, body) => {
    await safeFetch(redirectUrl(a, status, '/end'), { method: 'POST', body: 'log line' }, local);
    expect(a.seen[1]).toMatchObject({ method, body });
  });

  it.each([301, 302])('keepPost sends the POST and its body on after %i', async (status) => {
    await safeFetch(redirectUrl(a, status, '/end'), { method: 'POST', body: 'log line' }, { ...local, keepPost: true });
    expect(a.seen[1]).toMatchObject({ method: 'POST', body: 'log line' });
  });
});

describe('scheme change', () => {
  const answer = (status: number, location?: string) =>
    new Response(null, { status, headers: location ? { location } : {} });

  it.each([
    ['https://8.8.8.8/x', 'http://8.8.8.8/x'],
    ['http://8.8.8.8:8080/x', 'https://8.8.8.8/x'],
    ['http://8.8.8.8/x', 'https://8.8.8.8:8443/x'],
    ['http://8.8.8.8:443/x', 'https://8.8.8.8/x'],
    ['http://8.8.8.8/x', 'https://1.1.1.1/x'],
  ])('is another origin: %s to %s', async (from, to) => {
    const inits: Array<Record<string, unknown>> = [];
    __setSafeFetchImpl(async (_url, init) => {
      inits.push(init);
      return inits.length === 1 ? answer(307, to) : answer(200);
    });

    await safeFetch(from, { headers: SECRETS }, { allowPrivate: false });
    expect(JSON.stringify(inits[1].headers)).not.toContain('top-secret');

    inits.length = 0;
    await expect(safeFetch(from, { method: 'POST', body: 'x' }, { allowPrivate: false, keepPost: true })).rejects.toThrow(
      RequestRefusedError,
    );
    expect(inits).toHaveLength(1);
  });
});

describe('upgrade from http to https on the same host', () => {
  const plain = 'http://127.0.0.1';
  const tls = 'https://127.0.0.1';
  const upgrade = (status: number, to = `${tls}/end`) => `${plain}/r?status=${status}&to=${encodeURIComponent(to)}`;

  it.each(STATUSES)('keeps the headers (%i)', async (status) => {
    serveOrigins({ [plain]: a, [tls]: b });
    await safeFetch(upgrade(status), { headers: SECRETS }, local);

    expect(b.seen[0].headers.authorization).toBe('Bearer top-secret');
    expect(b.seen[0].headers['x-api-key']).toBe('top-secret');
    expect(b.seen[0].headers['x-logtide-signature']).toBe('top-secret');
  });

  it.each(STATUSES.filter((s) => s !== 303))('keeps a POST and its body with keepPost (%i)', async (status) => {
    serveOrigins({ [plain]: a, [tls]: b });
    await safeFetch(upgrade(status), { method: 'POST', body: 'log line' }, { ...local, keepPost: true });
    expect(b.seen[0]).toMatchObject({ method: 'POST', body: 'log line' });
  });

  it('counts the default ports written out', async () => {
    serveOrigins({ [plain]: a, [tls]: b });
    const from = upgrade(307, 'https://127.0.0.1:443/end').replace(plain, `${plain}:80`);
    await safeFetch(from, { method: 'POST', body: 'x', headers: SECRETS }, local);
    expect(b.seen[0]).toMatchObject({ body: 'x', headers: { authorization: 'Bearer top-secret' } });
  });

  it('does not allow the way back down', async () => {
    serveOrigins({ [plain]: a, [tls]: b });
    const down = `${tls}/r?status=307&to=${encodeURIComponent(`${plain}/end`)}`;
    const request = safeFetch(upgrade(307, down), { method: 'POST', body: 'x' }, local);

    await expect(request).rejects.toBeInstanceOf(RequestRefusedError);
    expect(a.seen).toHaveLength(1);
  });
});

describe('header that cannot be sent', () => {
  it.each([
    [{ Authorization: 'Bearer hunter2\nsecond' }, '"Authorization"'],
    [{ 'X-Key': 'hunter2\u2713' }, '"X-Key"'],
    [{ 'Bearer hunter2': 'x' }, 'A header'],
  ])('is refused without quoting it (%#)', async (headers, named) => {
    const error = await safeFetch(`${a.origin}/end`, { headers }, local).catch((e) => e);

    expect(error).toBeInstanceOf(RequestRefusedError);
    expect(error.message).toContain(named);
    expect(error.message).not.toContain('hunter2');
    expect(a.seen).toHaveLength(0);
  });
});

describe('user name and password in the address', () => {
  it('is refused without quoting them', async () => {
    const url = a.origin.replace('//', '//user:hunter2@');
    const error = await safeFetch(url, {}, local).catch((e) => e);

    expect(error).toBeInstanceOf(RequestRefusedError);
    expect(error.message).not.toContain('hunter2');
    expect(a.seen).toHaveLength(0);
  });

  it('is refused in a redirect too', async () => {
    const to = b.origin.replace('//', '//user:hunter2@');
    await expect(safeFetch(redirectUrl(a, 302, to), {}, local)).rejects.toBeInstanceOf(RequestRefusedError);
    expect(b.seen).toHaveLength(0);
  });
});

describe('redirect limit', () => {
  it('is reported before the other site rule when no redirect is allowed', async () => {
    const request = safeFetch(
      redirectUrl(a, 307, `${b.origin}/end`),
      { method: 'POST', body: 'x' },
      { ...local, maxRedirects: 0 },
    );
    await expect(request).rejects.toThrow(new SsrfBlockedError('Too many redirects'));
  });
});

describe('IPv6 forms of addresses', () => {
  it.each([
    '0:0:0:0:0:0:0:0',
    '0:0:0:0:0:0:0:1',
    '::0001',
    '::127.0.0.1',
    '::7f00:1',
    '::8.8.8.8',
    '0:0:0:0:0:ffff:127.0.0.1',
    '::0:1',
    '0:0:0:0:0:ffff:169.254.169.254',
    '0:0:0:0:0:ffff:10.0.0.1',
    '0:0:0:0:0:FFFF:7f00:1',
    '::0:ffff:127.0.0.1',
    '64:ff9b::169.254.169.254',
    '2002:7f00:0001::',
    '::ffff:a9fe:a9fe',
    '::ffff:0:127.0.0.1',
    '64:ff9b::127.0.0.1',
    '64:ff9b::a9fe:a9fe',
    '0064:FF9B:0:0:0:0:0a00:0001',
    '64:ff9b:1::808:808',
    '64:ff9b:1:ffff::1',
    '2002:7f00:1::',
    '2002:c0a8:101::1',
    'fec0::1',
    'fe80::1%eth0',
    '::1%lo',
    'fd00::1%2',
  ])('blocks %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    '64:ff9b::8.8.8.8',
    '2002:808:808::1',
    '::ffff:808:808',
    '2606:4700:4700::1111',
    '2606:4700:4700::1111%eth0',
    '2001:4860:4860::8888',
  ])('allows %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});
