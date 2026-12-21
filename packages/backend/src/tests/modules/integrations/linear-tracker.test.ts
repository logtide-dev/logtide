import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }));

import { linearTracker } from '../../../modules/integrations/trackers/linear.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';
import { fakeNetwork, json } from './fake-tracker.js';

const KEY = 'lin_api_SEGRETOlinear000000000';
const creds = { provider: 'linear', apiKey: KEY } as const;
const team = { id: 'team-1', name: 'ENG (Engineering)' };
const issue = { title: 'Boom', body: 'text', labels: [] as string[] };
const url = 'https://linear.app/acme/issue/ENG-12/boom';
const created = { data: { issueCreate: { success: true, issue: { identifier: 'ENG-12', url } } } };
const gqlError = (code: string, key: 'code' | 'type' = 'code') => ({
  errors: [{ message: `nope ${KEY}`, extensions: { [key]: code } }],
});

afterEach(() => __setSafeFetchImpl(null));

describe('linear', () => {
  it('verifies the key against api.linear.app only, without a Bearer prefix', async () => {
    const sent = fakeNetwork(() =>
      json(200, { data: { viewer: { name: 'Jo' }, organization: { name: 'Acme' }, teams: { nodes: [{ id: 't' }] } } })
    );
    expect(await linearTracker.verify(creds)).toEqual({ ok: true, account: 'Acme (Jo)' });
    expect(sent[0].url).toBe('https://api.linear.app/graphql');
    expect(sent[0].headers.Authorization).toBe(KEY);
  });

  it.each([
    [200, gqlError('AUTHENTICATION_ERROR'), 'unauthorized'],
    [200, gqlError('authentication error', 'type'), 'unauthorized'],
    [401, {}, 'unauthorized'],
    [200, gqlError('FORBIDDEN'), 'missing_permission'],
    [200, gqlError('RATELIMITED'), 'unreachable'],
    [500, {}, 'unreachable'],
    [200, { data: { viewer: { name: 'Jo' }, organization: { name: 'A' }, teams: { nodes: [] } } }, 'missing_permission'],
  ])('verify: status %i gives %s', async (status, body, reason) => {
    fakeNetwork(() => json(status as number, body));
    const res = await linearTracker.verify(creds);
    expect(res).toMatchObject({ ok: false, reason });
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it('lists teams as destinations, searching by name or key', async () => {
    const sent = fakeNetwork(() => json(200, { data: { teams: { nodes: [{ id: 'team-1', key: 'ENG', name: 'Engineering' }] } } }));
    expect(await linearTracker.listDestinations(creds, 'eng')).toEqual([
      { id: 'team-1', name: 'ENG (Engineering)', isPublic: null },
    ]);
    expect(sent[0].body.variables.filter).toEqual({
      or: [{ name: { containsIgnoreCase: 'eng' } }, { key: { containsIgnoreCase: 'eng' } }],
    });
  });

  it('creates an issue with exactly the text given, as variables', async () => {
    const sent = fakeNetwork(() => json(200, created));
    expect(await linearTracker.createIssue(creds, team, issue)).toEqual({
      ok: true,
      ref: { key: 'ENG-12', url, scope: 'ENG' },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].body.variables).toEqual({ input: { teamId: 'team-1', title: 'Boom', description: 'text' } });
    expect(sent[0].body.query).not.toContain('Boom');
  });

  it('turns label names into the team or workspace label ids', async () => {
    const sent = fakeNetwork((r) =>
      r.body.query.includes('issueLabels')
        ? json(200, { data: { issueLabels: { nodes: [{ id: 'other', team: { id: 'team-2' } }, { id: 'l1', team: null }] } } })
        : json(200, created)
    );
    await linearTracker.createIssue(creds, team, { ...issue, labels: ['bug'] });
    expect(sent[1].body.variables.input.labelIds).toEqual(['l1']);
  });

  it('refuses to create when a label does not exist, rather than dropping it', async () => {
    const sent = fakeNetwork(() => json(200, { data: { issueLabels: { nodes: [] } } }));
    const res = await linearTracker.createIssue(creds, team, { ...issue, labels: ['bug'] });
    expect(res).toMatchObject({ ok: false, kind: 'rejected' });
    expect(sent).toHaveLength(1);
  });

  it.each([
    'AUTHENTICATION_ERROR',
    'FORBIDDEN',
    'RATELIMITED',
    'INVALID_INPUT',
    'GRAPHQL_VALIDATION_FAILED',
    'feature not accessible',
  ])('a 200 with a %s error is a rejection', async (code) => {
    fakeNetwork(() => json(200, gqlError(code)));
    const res = await linearTracker.createIssue(creds, team, issue);
    expect(res).toMatchObject({ ok: false, kind: 'rejected' });
    expect(JSON.stringify(res)).not.toContain(KEY);
  });

  it.each([
    ['an internal error', () => json(200, gqlError('INTERNAL_SERVER_ERROR'))],
    ['an error without a code', () => json(200, { errors: [{ message: 'x' }] })],
    ['an error next to data', () => json(200, { ...gqlError('FORBIDDEN'), data: { issueCreate: { success: true } } })],
    ['success false', () => json(200, { data: { issueCreate: { success: false } } })],
    ['a server error', () => json(503, {})],
    ['no answer', () => Promise.reject(new Error(KEY))],
    ['a strange answer', () => new Response('ok', { status: 200 })],
    ['a link to another host', () => json(200, { data: { issueCreate: { success: true, issue: { identifier: 'ENG-1', url: 'https://evil.test/' } } } })],
  ])('%s leaves the outcome unknown', async (_name, respond) => {
    const sent = fakeNetwork(respond as () => Response);
    const res = await linearTracker.createIssue(creds, team, issue);
    expect(res).toMatchObject({ ok: false, kind: 'unknown' });
    expect(JSON.stringify(res)).not.toContain(KEY);
    expect(sent).toHaveLength(1);
  });

  it('parses only linear.app issue links', () => {
    expect(linearTracker.parseUrl(url)).toEqual({ key: 'ENG-12', url: 'https://linear.app/acme/issue/ENG-12', scope: 'ENG' });
    for (const bad of [
      'http://linear.app/acme/issue/ENG-12',
      'https://linear.app.evil.test/acme/issue/ENG-12',
      'https://linear.app/acme/project/ENG-12',
      'https://linear.app/acme/issue/12',
    ]) {
      expect(linearTracker.parseUrl(bad), bad).toBeNull();
    }
  });

  it('reads the state by identifier, only in the workspace of the link', async () => {
    const ref = linearTracker.parseUrl(url)!;
    const answer = (type: string, link = url) => json(200, { data: { issue: { title: 'T', url: link, state: { type } } } });
    for (const [type, state] of [['completed', 'closed'], ['canceled', 'closed'], ['duplicate', 'closed'], ['started', 'open']]) {
      fakeNetwork(() => answer(type));
      expect(await linearTracker.getIssue(creds, ref)).toEqual({ state, title: 'T' });
    }
    fakeNetwork(() => answer('started', 'https://linear.app/other/issue/ENG-12/x'));
    expect(await linearTracker.getIssue(creds, ref)).toBeNull();
    fakeNetwork(() => json(200, { errors: [{ message: 'Entity not found', extensions: { code: 'INVALID_INPUT' } }] }));
    expect(await linearTracker.getIssue(creds, ref)).toBeNull();
    fakeNetwork(() => json(200, gqlError('AUTHENTICATION_ERROR')));
    await expect(linearTracker.getIssue(creds, ref)).rejects.toMatchObject({ kind: 'unauthorized' });
  });
});
