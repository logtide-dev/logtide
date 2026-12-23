import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }));

import { jiraTracker, jiraSiteOf, textToAdf } from '../../../modules/integrations/trackers/jira.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';
import { fakeNetwork, json, type SentRequest } from './fake-tracker.js';

const TOKEN = 'SEGRETOjira-token-000000';
const BASIC = Buffer.from(`jo@example.com:${TOKEN}`).toString('base64');
const site = { provider: 'jira', site: 'acme.atlassian.net', email: 'jo@example.com', token: TOKEN, auth: 'site' } as const;
const gateway = { ...site, auth: 'gateway', cloudId: 'cloud-1' } as const;
const project = { id: 'OPS', name: 'OPS (Operations)', issueTypeId: '10001' };
const issue = { title: 'Boom', body: 'text', labels: ['bug'] };
const GATEWAY = 'https://api.atlassian.com/ex/jira/cloud-1';

afterEach(() => __setSafeFetchImpl(null));

/** A site where only one of the two ways of using a token works. */
const atlassian = (works: 'site' | 'gateway', canCreate = true) => (r: SentRequest) => {
  if (r.url === 'https://acme.atlassian.net/_edge/tenant_info') return json(200, { cloudId: 'cloud-1' });
  const onGateway = r.url.startsWith(GATEWAY);
  if (onGateway !== (works === 'gateway')) return json(401, {});
  if (r.url.endsWith('/rest/api/3/myself')) return json(200, { displayName: 'Jo' });
  if (r.url.includes('/mypermissions')) return json(200, { permissions: { CREATE_ISSUES: { havePermission: canCreate } } });
  return json(404, {});
};

describe('jira site', () => {
  it('accepts only a site of atlassian.net', () => {
    expect(jiraSiteOf('https://Acme.atlassian.net/jira/projects')).toBe('acme.atlassian.net');
    expect(jiraSiteOf('acme.atlassian.net')).toBe('acme.atlassian.net');
    for (const bad of [
      'acme',
      'atlassian.net',
      'http://acme.atlassian.net',
      'https://acme.atlassian.net.evil.test',
      'https://evil.test/acme.atlassian.net',
      'https://acme.atlassian.net@evil.test',
      'https://user@acme.atlassian.net',
      'https://acme.atlassian.net:8080',
      'https://a.b.atlassian.net',
      'jira.acme.com',
      '',
    ]) {
      expect(jiraSiteOf(bad), bad).toBeNull();
    }
  });

  it('refuses to send anything to another host', async () => {
    const sent = fakeNetwork(() => json(200, {}));
    for (const host of ['evil.test', '127.0.0.1', 'acme.atlassian.net.evil.test']) {
      const res = await jiraTracker.createIssue({ ...site, site: host }, project, issue);
      expect(res).toMatchObject({ ok: false, kind: 'rejected' });
      expect(await jiraTracker.verify({ ...site, site: host })).toMatchObject({ ok: false });
    }
    expect(sent).toHaveLength(0);
  });
});

describe('jira verify', () => {
  it('finds that a classic token works on the site', async () => {
    const sent = fakeNetwork(atlassian('site'));
    expect(await jiraTracker.verify({ ...site, auth: undefined })).toEqual({ ok: true, account: 'Jo', auth: 'site', cloudId: undefined });
    expect(sent.every((r) => new URL(r.url).host === 'acme.atlassian.net')).toBe(true);
    expect(sent.at(-1)!.headers.Authorization).toBe(`Basic ${BASIC}`);
  });

  it('finds that a scoped token needs api.atlassian.com', async () => {
    const sent = fakeNetwork(atlassian('gateway'));
    expect(await jiraTracker.verify({ ...site, auth: undefined })).toEqual({ ok: true, account: 'Jo', auth: 'gateway', cloudId: 'cloud-1' });
    expect(new Set(sent.map((r) => new URL(r.url).host))).toEqual(new Set(['acme.atlassian.net', 'api.atlassian.com']));
    // The cloud id is public and asked without the credential.
    expect(sent.find((r) => r.url.endsWith('/tenant_info'))!.headers.Authorization).toBeUndefined();
  });

  it('says what is missing', async () => {
    fakeNetwork(() => json(401, {}));
    expect(await jiraTracker.verify(site)).toMatchObject({ ok: false, reason: 'unauthorized' });
    fakeNetwork(atlassian('site', false));
    expect(await jiraTracker.verify(site)).toMatchObject({ ok: false, reason: 'missing_permission' });
    fakeNetwork(() => Promise.reject(new Error(BASIC)));
    const down = await jiraTracker.verify(site);
    expect(down).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(JSON.stringify(down)).not.toContain(BASIC);
  });
});

describe('jira token that only reads', () => {
  const scoped = (write: number) => (r: SentRequest) =>
    r.method === 'POST' && r.url.endsWith('/issue') && r.url.startsWith(GATEWAY)
      ? json(write, {})
      : atlassian('gateway')(r);

  it('is refused when the write scope is missing, and accepted when only the fields are', async () => {
    const sent = fakeNetwork(scoped(401));
    expect(await jiraTracker.verify({ ...site, auth: undefined })).toMatchObject({ ok: false, reason: 'missing_permission' });
    expect(sent.filter((r) => r.method === 'POST').map((r) => r.body)).toEqual([{ fields: {} }]);
    fakeNetwork(scoped(400));
    expect(await jiraTracker.verify({ ...site, auth: undefined })).toMatchObject({ ok: true });
  });

  it('asks for the permission in one project', async () => {
    const sent = fakeNetwork(atlassian('site', false));
    expect(await jiraTracker.canCreate!(site, 'OPS')).toBe(false);
    expect(sent[0].url).toContain('projectKey=OPS');
  });
});

describe('jira createIssue', () => {
  const ok = () => json(201, { id: '1', key: 'OPS-9' });

  it('sends the text as an Atlassian document', async () => {
    const sent = fakeNetwork(ok);
    expect(await jiraTracker.createIssue(site, project, issue)).toEqual({
      ok: true,
      ref: { key: 'OPS-9', url: 'https://acme.atlassian.net/browse/OPS-9', scope: 'OPS' },
    });
    expect(sent[0].url).toBe('https://acme.atlassian.net/rest/api/3/issue');
    expect(sent[0].body.fields).toEqual({
      project: { key: 'OPS' },
      issuetype: { id: '10001' },
      summary: 'Boom',
      description: textToAdf('text'),
      labels: ['bug'],
    });
  });

  it('uses the gateway for a scoped token, and links to the site', async () => {
    const sent = fakeNetwork(ok);
    const res = await jiraTracker.createIssue(gateway, project, issue);
    expect(sent[0].url).toBe(`${GATEWAY}/rest/api/3/issue`);
    expect(res).toMatchObject({ ok: true, ref: { url: 'https://acme.atlassian.net/browse/OPS-9' } });
  });

  it.each([400, 403, 404, 422, 429, 302])('a %i answer is a rejection', async (status) => {
    fakeNetwork(() => json(status, { errorMessages: [`no ${TOKEN}`], errors: {} }));
    const res = await jiraTracker.createIssue(site, project, issue);
    expect(res).toMatchObject({ ok: false, kind: 'rejected' });
    expect(JSON.stringify(res)).not.toContain(TOKEN);
  });

  it('calls a 401 a rejected token only if the token no longer identifies anyone', async () => {
    fakeNetwork(() => json(401, {}));
    expect(await jiraTracker.createIssue(site, project, issue)).toMatchObject({ kind: 'rejected', unauthorized: true });
    fakeNetwork((r) => (r.url.endsWith('/myself') ? json(200, {}) : json(401, {})));
    expect(await jiraTracker.createIssue(site, project, issue)).toMatchObject({ kind: 'rejected', unauthorized: false });
  });

  it.each([
    ['a server error', () => json(500, {})],
    ['no answer', () => Promise.reject(new Error(BASIC))],
    ['a strange answer', () => new Response('ok', { status: 201 })],
    ['a strange key', () => json(201, { key: '../x' })],
  ])('%s leaves the outcome unknown', async (_name, respond) => {
    const sent = fakeNetwork(respond as () => Response);
    const res = await jiraTracker.createIssue(site, project, issue);
    expect(res).toMatchObject({ ok: false, kind: 'unknown' });
    expect(JSON.stringify(res)).not.toContain(BASIC);
    expect(sent).toHaveLength(1);
  });
});

describe('jira reads', () => {
  it('tells how long to wait when limited', async () => {
    fakeNetwork(() => json(429, {}, { 'retry-after': '120' }));
    const ref = jiraTracker.parseUrl('https://acme.atlassian.net/browse/OPS-9')!;
    await expect(jiraTracker.getIssue(site, ref)).rejects.toMatchObject({ kind: 'rate_limited', retryAfterMs: 120_000 });
    expect(await jiraTracker.createIssue(site, project, issue)).toMatchObject({ kind: 'rejected', retryAfterMs: 120_000 });
  });

  it('lists projects and their issue types without subtasks', async () => {
    fakeNetwork((r) =>
      r.url.includes('/createmeta/OPS/issuetypes')
        ? json(200, { issueTypes: [{ id: '1', name: 'Bug' }, { id: '2', name: 'Sub-task', subtask: true }] })
        : json(200, { values: [{ key: 'OPS', name: 'Operations' }] })
    );
    expect(await jiraTracker.listDestinations(site, 'op')).toEqual([{ id: 'OPS', name: 'OPS (Operations)', isPublic: null }]);
    expect(await jiraTracker.listIssueTypes!(site, 'OPS')).toEqual([{ id: '1', name: 'Bug' }]);
  });

  it('does not take an empty anonymous answer for an empty site', async () => {
    fakeNetwork((r) => (r.url.endsWith('/myself') ? json(401, {}) : json(200, { values: [] })));
    await expect(jiraTracker.listDestinations(site, '')).rejects.toMatchObject({ kind: 'unauthorized' });
  });

  it('parses browse links and reads the state from the status category', async () => {
    const url = 'https://acme.atlassian.net/browse/OPS-9';
    expect(jiraTracker.parseUrl(`${url}?focusedCommentId=1`)).toEqual({ key: 'OPS-9', url, scope: 'OPS' });
    for (const bad of ['http://acme.atlassian.net/browse/OPS-9', 'https://evil.test/browse/OPS-9', 'https://acme.atlassian.net/issues/OPS-9']) {
      expect(jiraTracker.parseUrl(bad), bad).toBeNull();
    }
    const ref = jiraTracker.parseUrl(url)!;
    fakeNetwork(() => json(200, { fields: { summary: 'T', status: { statusCategory: { key: 'done' } } } }));
    expect(await jiraTracker.getIssue(site, ref)).toEqual({ state: 'closed', title: 'T' });
    const sent = fakeNetwork(() => json(200, {}));
    expect(await jiraTracker.getIssue(site, jiraTracker.parseUrl('https://other.atlassian.net/browse/OPS-9')!)).toBeNull();
    expect(sent).toHaveLength(0);
  });
});

describe('textToAdf', () => {
  it('puts fenced text in code blocks and everything else in plain text nodes', () => {
    const body = 'Intro @jo [x|evil]\nsecond\n\n```\n@all {code} *bold*\n\n<b>\n```\nhttps://logs.example.test/e/1';
    expect(textToAdf(body)).toEqual({
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Intro @jo [x|evil]' }, { type: 'hardBreak' }, { type: 'text', text: 'second' }],
        },
        { type: 'codeBlock', content: [{ type: 'text', text: '@all {code} *bold*\n\n<b>' }] },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'https://logs.example.test/e/1', marks: [{ type: 'link', attrs: { href: 'https://logs.example.test/e/1' } }] },
          ],
        },
      ],
    });
  });

  it('never makes an empty text node, and keeps an unclosed fence as code', () => {
    expect(textToAdf('```\n```')).toEqual({ type: 'doc', version: 1, content: [{ type: 'codeBlock' }] });
    expect(textToAdf('')).toEqual({ type: 'doc', version: 1, content: [] });
    expect(textToAdf('````\n```\n@x')).toEqual({
      type: 'doc',
      version: 1,
      content: [{ type: 'codeBlock', content: [{ type: 'text', text: '```\n@x' }] }],
    });
  });
});
