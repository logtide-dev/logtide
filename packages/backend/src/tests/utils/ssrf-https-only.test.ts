import { afterEach, describe, expect, it, vi } from 'vitest';
import { __setSafeFetchImpl, safeFetch } from '../../utils/ssrf-guard.js';

const redirectTo = (location: string) =>
  vi.fn(async (url: string | URL) =>
    String(url).startsWith('https://1.1.1.1') ? new Response(null, { status: 302, headers: { location } }) : new Response('ok'));

describe('safeFetch kept to https', () => {
  afterEach(() => __setSafeFetchImpl(null));

  it('refuses a redirect to http', async () => {
    const fetcher = redirectTo('http://8.8.8.8/list');
    __setSafeFetchImpl(fetcher as never);
    await expect(safeFetch('https://1.1.1.1/', {}, { allowPrivate: false, httpsOnly: true })).rejects.toThrow('https');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('follows a redirect to https, and to http when not kept to https', async () => {
    __setSafeFetchImpl(redirectTo('https://8.8.8.8/list') as never);
    expect((await safeFetch('https://1.1.1.1/', {}, { allowPrivate: false, httpsOnly: true })).status).toBe(200);
    __setSafeFetchImpl(redirectTo('http://8.8.8.8/list') as never);
    expect((await safeFetch('https://1.1.1.1/', {}, { allowPrivate: false })).status).toBe(200);
  });
});
