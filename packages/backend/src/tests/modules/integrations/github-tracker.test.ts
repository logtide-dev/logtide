import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }));

import { githubTracker } from '../../../modules/integrations/trackers/github.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';
import { fakeNetwork, json } from './fake-tracker.js';

const TOKEN = 'github_pat_SEGRETOgithub0000000000';
const creds = { provider: 'github', token: TOKEN } as const;
const repo = { id: 'acme/shop', name: 'acme/shop' };
const issue = { title: 'Boom', body: 'text', labels: ['bug'] };

afterEach(() => __setSafeFetchImpl(null));

const repoJson = (over: object = {}) => ({ full_name: 'acme/shop', private: true, has_issues: true, archived: false, ...over });

describe('github verify', () => {
  it('returns the account and talks only to api.github.com', async () => {
    const sent = fakeNetwork((r) => {
      if (r.url.endsWith('/user')) return json(200, { login: 'octo' });
      if (r.url.includes('/user/repos')) return json(200, [repoJson()]);
      return json(200, []);
    });
    expect(await githubTracker.verify(creds)).toEqual({ ok: true, account: 'octo' });
    expect(sent.every((r) => new URL(r.url).host === 'api.github.com')).toBe(true);
    expect(sent[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent[0].headers['User-Agent']).toBe('LogTide');
    // The one write asked for has nothing in it, so it creates nothing.
    expect(sent.filter((r) => r.method !== 'GET').map((r) => r.body)).toEqual([{}]);
  });

  it('refuses a classic token without calling GitHub', async () => {
    const sent = fakeNetwork(() => json(200, {}));
    const res = await githubTracker.verify({ provider: 'github', token: 'ghp_classic' });
    expect(res).toMatchObject({ ok: false, reason: 'missing_permission' });
    expect(sent).toHaveLength(0);
  });

  it('says what is missing', async () => {
    fakeNetwork(() => json(401, { message: 'Bad credentials' }));
    expect(await githubTracker.verify(creds)).toMatchObject({ ok: false, reason: 'unauthorized' });

    fakeNetwork((r) => (r.url.endsWith('/user') ? json(200, { login: 'octo' }) : json(200, [])));
    const none = await githubTracker.verify(creds);
    expect(none).toMatchObject({ ok: false, reason: 'missing_permission' });

    fakeNetwork((r) => {
      if (r.url.endsWith('/user')) return json(200, { login: 'octo' });
      if (r.url.includes('/user/repos')) return json(200, [repoJson()]);
      return json(403, { message: 'Resource not accessible by personal access token' });
    });
    const denied = await githubTracker.verify(creds);
    expect(denied).toMatchObject({ ok: false, reason: 'missing_permission' });
    expect((denied as { detail: string }).detail).toContain('Issues');
  });

  const reads = (repos: object[], write: (url: string) => Response) =>
    fakeNetwork((r) => {
      if (r.url.endsWith('/user')) return json(200, { login: 'octo' });
      if (r.url.includes('/user/repos')) return json(200, repos);
      if (r.method === 'POST') return write(r.url);
      return json(200, []);
    });
  const noTitle = () => json(422, { message: 'Invalid request. "title" wasn\'t supplied.' });
  const forbidden = () => json(403, { message: 'Resource not accessible by personal access token' });

  it('refuses a token that can read issues but not create them', async () => {
    reads([repoJson()], forbidden);
    expect(await githubTracker.verify(creds)).toMatchObject({ ok: false, reason: 'missing_permission' });
  });

  it('accepts a token that may create in any of its repositories', async () => {
    const sent = reads([repoJson(), repoJson({ full_name: 'acme/site' })], (url) =>
      url.includes('/acme/site/') ? noTitle() : forbidden()
    );
    expect(await githubTracker.verify(creds)).toEqual({ ok: true, account: 'octo' });
    expect(sent.filter((r) => r.method === 'POST')).toHaveLength(2);
  });

  it('does not refuse when only some of many public repositories were tried', async () => {
    const many = Array.from({ length: 12 }, (_, i) => repoJson({ full_name: `acme/r${i}`, private: false }));
    reads(many, forbidden);
    expect(await githubTracker.verify(creds)).toMatchObject({ ok: true });
  });

  it('answers whether one repository can take an issue', async () => {
    fakeNetwork(noTitle);
    expect(await githubTracker.canCreate!(creds, 'acme/shop')).toBe(true);
    fakeNetwork(forbidden);
    expect(await githubTracker.canCreate!(creds, 'acme/shop')).toBe(false);
  });

  it('is unreachable when there is no answer', async () => {
    fakeNetwork(() => Promise.reject(new Error(`socket ${TOKEN}`)));
    const res = await githubTracker.verify(creds);
    expect(res).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(JSON.stringify(res)).not.toContain(TOKEN);
  });
});

describe('github destinations', () => {
  it('lists repositories with visibility, filtered by the search', async () => {
    fakeNetwork(() => json(200, [repoJson(), repoJson({ full_name: 'acme/site', private: false }), repoJson({ full_name: 'acme/off', has_issues: false })]));
    expect(await githubTracker.listDestinations(creds, 'ACME/S')).toEqual([
      { id: 'acme/shop', name: 'acme/shop', isPublic: false },
      { id: 'acme/site', name: 'acme/site', isPublic: true },
    ]);
  });

  it('rejects a repository id that would change the request path', async () => {
    const sent = fakeNetwork(() => json(200, repoJson()));
    for (const id of ['../../user', 'acme/..', 'acme/shop/issues', 'https://evil.test/a', 'acme', 'a/b?x=1']) {
      expect(await githubTracker.getDestination(creds, id)).toBeNull();
      expect(await githubTracker.createIssue(creds, { id, name: id }, issue)).toMatchObject({ ok: false, kind: 'rejected' });
    }
    expect(sent).toHaveLength(0);
  });
});

describe('github createIssue', () => {
  it('sends exactly what it is given', async () => {
    const sent = fakeNetwork(() => json(201, { number: 7, html_url: 'https://github.com/acme/shop/issues/7' }));
    const res = await githubTracker.createIssue(creds, repo, issue);
    expect(res).toEqual({ ok: true, ref: { key: '#7', url: 'https://github.com/acme/shop/issues/7', scope: 'acme/shop' } });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://api.github.com/repos/acme/shop/issues');
    expect(sent[0].body).toEqual({ title: 'Boom', body: 'text', labels: ['bug'] });
  });

  it.each([400, 401, 403, 404, 410, 422, 429, 301, 307])('a %i answer is a rejection', async (status) => {
    const sent = fakeNetwork(() => json(status, { message: 'no' }, status < 400 ? { location: 'https://evil.test/' } : {}));
    expect(await githubTracker.createIssue(creds, repo, issue)).toMatchObject({ ok: false, kind: 'rejected' });
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['server error', () => json(502, {})],
    ['no answer', () => Promise.reject(new Error(`timeout ${TOKEN}`))],
    ['strange answer', () => new Response('<html>', { status: 201 })],
    ['answer without number', () => json(201, {})],
    ['link to another host', () => json(201, { number: 1, html_url: 'https://evil.test/1' })],
  ])('%s leaves the outcome unknown', async (_name, respond) => {
    const sent = fakeNetwork(respond as () => Response);
    const res = await githubTracker.createIssue(creds, repo, issue);
    expect(res).toMatchObject({ ok: false, kind: 'unknown' });
    expect(JSON.stringify(res)).not.toContain(TOKEN);
    expect(sent).toHaveLength(1);
  });

  it('never carries the token in the detail even if GitHub echoes it', async () => {
    fakeNetwork(() => json(422, { message: `bad ${TOKEN}` }));
    expect(JSON.stringify(await githubTracker.createIssue(creds, repo, issue))).not.toContain(TOKEN);
  });
});

describe('github issues', () => {
  it('parses only issue links on github.com', () => {
    expect(githubTracker.parseUrl('https://github.com/acme/shop/issues/12#issuecomment-1')).toEqual({
      key: '#12',
      url: 'https://github.com/acme/shop/issues/12',
      scope: 'acme/shop',
    });
    for (const url of [
      'https://github.com/acme/shop/pull/12',
      'http://github.com/acme/shop/issues/12',
      'https://github.com.evil.test/acme/shop/issues/12',
      'https://user@github.com/acme/shop/issues/12',
      'https://github.com:444/acme/shop/issues/12',
      'https://github.com/acme/../issues/12',
      'javascript:alert(1)',
      'nonsense',
    ]) {
      expect(githubTracker.parseUrl(url), url).toBeNull();
    }
  });

  it('reads the state, and nothing for a missing issue or a pull request', async () => {
    const ref = githubTracker.parseUrl('https://github.com/acme/shop/issues/12')!;
    fakeNetwork(() => json(200, { state: 'closed', title: 'T' }));
    expect(await githubTracker.getIssue(creds, ref)).toEqual({ state: 'closed', title: 'T' });
    fakeNetwork(() => json(404, {}));
    expect(await githubTracker.getIssue(creds, ref)).toBeNull();
    fakeNetwork(() => json(200, { state: 'open', title: 'T', pull_request: {} }));
    expect(await githubTracker.getIssue(creds, ref)).toBeNull();
    fakeNetwork(() => json(401, {}));
    await expect(githubTracker.getIssue(creds, ref)).rejects.toMatchObject({ kind: 'unauthorized' });
  });
});

describe('github limits and accounts', () => {
  it.each([
    ['a secondary limit', { 'retry-after': '60', 'x-ratelimit-remaining': '4000' }, 'You have exceeded a secondary rate limit', 60_000],
    ['retry-after alone', { 'retry-after': '90' }, 'slow down', 90_000],
    ['no header', {}, 'You have exceeded a secondary rate limit', 60_000],
  ])('takes a 403 for %s as a rate limit, not a missing permission', async (_name, headers, message, wait) => {
    const ref = githubTracker.parseUrl('https://github.com/acme/shop/issues/1')!;
    fakeNetwork(() => json(403, { message }, headers as Record<string, string>));
    await expect(githubTracker.getIssue(creds, ref)).rejects.toMatchObject({ kind: 'rate_limited', retryAfterMs: wait });
    const res = await githubTracker.createIssue(creds, repo, issue);
    expect(res).toMatchObject({ ok: false, kind: 'rejected', retryAfterMs: wait });
    expect((res as { detail: string }).detail).toContain('limiting');
  });

  it('accepts owners with an underscore', async () => {
    fakeNetwork((r) => {
      if (r.url.endsWith('/user')) return json(200, { login: 'mona_acme' });
      if (r.url.includes('/user/repos')) return json(200, [repoJson({ full_name: 'mona_acme/app' })]);
      return json(200, []);
    });
    expect(await githubTracker.verify(creds)).toEqual({ ok: true, account: 'mona_acme' });
    expect(githubTracker.parseUrl('https://github.com/mona_acme/repo/issues/1')?.scope).toBe('mona_acme/repo');
  });
});
