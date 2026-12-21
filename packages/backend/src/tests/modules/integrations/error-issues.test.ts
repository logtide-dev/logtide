/** Issues of error groups through the API. GitHub is fake. */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';

vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }));

import { db } from '../../../database/index.js';
import { config } from '../../../config/index.js';
import { contextPlugin } from '../../../context/index.js';
import { exceptionsRoutes } from '../../../modules/exceptions/routes.js';
import { ExceptionService } from '../../../modules/exceptions/service.js';
import { integrationsService } from '../../../modules/integrations/service.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';
import { fakeNetwork, json, type SentRequest } from './fake-tracker.js';
import { addMember, captureConsole, databaseDump, ownerContext } from './api-helpers.js';

const mutable = config as { LOGTIDE_ENCRYPTION_KEY?: string };
const TOKEN = 'github_pat_SEGRETOgithub0000000000';

let app: FastifyInstance;
let ctx: Awaited<ReturnType<typeof ownerContext>>;
let member: { id: string; token: string };
let integrationId: string;
let groupId: string;
let sent: SentRequest[];
let logged: string[];
let onCreate: () => Response | Promise<Response>;
let issueState: string;

const github = (r: SentRequest) => {
  if (r.url.endsWith('/user')) return json(200, { login: 'octo' });
  if (r.url.includes('/user/repos')) return json(200, [{ full_name: 'acme/shop', private: false }]);
  if (r.url.endsWith('/repos/acme/shop')) return json(200, { full_name: 'acme/shop', private: false });
  if (r.method === 'POST') return onCreate();
  const one = /\/repos\/acme\/shop\/issues\/(\d+)$/.exec(r.url);
  if (one) return one[1] === '404' ? json(404, {}) : json(200, { state: issueState, title: 'private title' });
  return json(200, []);
};

const created = (number = 7) => () => json(201, { number, html_url: `https://github.com/acme/shop/issues/${number}` });
const creations = () => sent.filter((r) => r.method === 'POST');

async function errorGroup(organizationId: string, projectId: string, message = 'boom for jane@example.com at 203.0.113.9') {
  const fingerprint = randomUUID();
  const exception = await db
    .insertInto('exceptions')
    .values({
      organization_id: organizationId,
      project_id: projectId,
      log_id: randomUUID(),
      exception_type: 'TypeError',
      exception_message: message,
      language: 'nodejs',
      fingerprint,
      raw_stack_trace: 'RAWTRACE',
      frame_count: 40,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await db
    .insertInto('stack_frames')
    .values(
      Array.from({ length: 40 }, (_, i) => ({
        exception_id: exception.id,
        frame_index: i,
        file_path: '/home/jane/app.js',
        function_name: `fn${i}`,
        line_number: i + 1,
        column_number: 1,
        is_app_code: true,
        metadata: { user: 'METADATAVALUE' },
      }))
    )
    .execute();
  const group = await db
    .selectFrom('error_groups')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('fingerprint', '=', fingerprint)
    .executeTakeFirstOrThrow();
  return group.id;
}

beforeAll(async () => {
  app = Fastify();
  await app.register(contextPlugin);
  await app.register(exceptionsRoutes);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  mutable.LOGTIDE_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  ctx = await ownerContext();
  member = await addMember(ctx.organization.id, 'member');
  logged = [];
  captureConsole(vi, logged);
  onCreate = created();
  issueState = 'open';
  sent = fakeNetwork(github);
  integrationId = (
    await integrationsService.create(ctx.organization.id, ctx.user.id, {
      name: 'GitHub',
      credentials: { provider: 'github', token: TOKEN },
    })
  ).id;
  await integrationsService.setProjectDestination(ctx.organization.id, ctx.project.id, {
    integrationId,
    destinationId: 'acme/shop',
    labels: ['bug'],
  });
  groupId = await errorGroup(ctx.organization.id, ctx.project.id);
  sent.length = 0;
});

afterEach(() => {
  __setSafeFetchImpl(null);
  vi.restoreAllMocks();
  mutable.LOGTIDE_ENCRYPTION_KEY = undefined;
});

const call = (method: 'GET' | 'POST' | 'DELETE', suffix: string, payload?: object, id = groupId, as = member.token) =>
  app.inject({
    method,
    url: `/api/v1/error-groups/${id}/${suffix}${method === 'POST' ? '' : `?organizationId=${ctx.organization.id}`}`,
    headers: { authorization: `Bearer ${as}` },
    ...(method === 'POST' ? { payload: { organizationId: ctx.organization.id, ...payload } } : {}),
  });

const input = (over: object = {}) => ({
  title: 'Boom',
  body: 'what the person saw',
  integrationId,
  destinationId: 'acme/shop',
  labels: ['bug'],
  ...over,
});
const create = (over: object = {}) => call('POST', 'issue', input(over));
const current = async () => (await call('GET', 'issue')).json().issue;
const link = (url: string) => call('POST', 'issue', { url });

describe('issue draft', () => {
  it('proposes text without metadata, people or addresses, and says where it goes', async () => {
    const res = await call('GET', 'issue-draft');
    expect(res.statusCode, res.body).toBe(200);
    const draft = res.json();
    expect(draft.destination).toMatchObject({ name: 'acme/shop', provider: 'github', isPublic: true, labels: ['bug'] });
    expect(draft.title).toContain('TypeError: boom for [email] at [ip]');
    expect(draft.body).toContain('fn29 (/home/[user]/app.js:30:1)');
    expect(draft.body).not.toContain('fn30');
    for (const gone of ['jane', '203.0.113.9', 'METADATAVALUE', 'RAWTRACE']) expect(res.body).not.toContain(gone);
    expect(creations()).toHaveLength(0);
  });

  it('says so when the project has no destination', async () => {
    await integrationsService.removeProjectDestination(ctx.organization.id, ctx.project.id);
    expect((await call('GET', 'issue-draft')).json().destination).toBeNull();
    expect((await create()).statusCode).toBe(409);
  });
});

describe('creating an issue', () => {
  it('lets a member send exactly what they saw, once', async () => {
    const res = await create();
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().issue).toMatchObject({ state: 'linked', key: '#7', issueState: 'open', destinationName: 'acme/shop' });
    expect(creations()[0].body).toEqual({ title: 'Boom', body: 'what the person saw', labels: ['bug'] });
    expect((await create()).statusCode).toBe(409);
    expect((await create({ retry: true })).statusCode).toBe(409);
    expect(creations()).toHaveLength(1);

    const list = await new ExceptionService(db).getErrorGroups({ organizationId: ctx.organization.id, limit: 10 });
    expect(list.groups.find((g) => g.id === groupId)!.issue).toMatchObject({ key: '#7', state: 'linked' });
  });

  it('makes one call for two requests at the same time', async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    onCreate = async () => {
      await held;
      return created()();
    };
    const first = create();
    const second = create();
    const third = create({ retry: true });
    setTimeout(() => answer(), 300);
    const results = await Promise.all([first, second, third]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
    expect(creations()).toHaveLength(1);
  });

  it('stops if the destination is not the one that was shown', async () => {
    for (const change of [{ destinationId: 'acme/other' }, { labels: [] }, { integrationId: randomUUID() }]) {
      const res = await create(change);
      expect(res.statusCode).toBe(409);
      expect(res.json().destinationChanged).toBe(true);
    }
    expect(creations()).toHaveLength(0);
  });

  it('frees the error after a refusal', async () => {
    onCreate = () => json(422, { message: 'nope' });
    const res = await create();
    expect(res.statusCode).toBe(422);
    expect(await current()).toBeNull();
    onCreate = created();
    expect((await create()).statusCode).toBe(201);
  });

  it('after no answer waits for a person, and never tries by itself', async () => {
    onCreate = () => Promise.reject(new Error(`timeout ${TOKEN}`));
    const res = await create();
    expect(res.statusCode).toBe(202);
    expect(res.json().issue.state).toBe('needs_check');
    expect((await current()).state).toBe('needs_check');
    await call('GET', 'issue-draft');
    expect((await create()).statusCode).toBe(409);
    expect(creations()).toHaveLength(1);

    // A refused retry keeps the doubt about the first attempt.
    onCreate = () => json(422, {});
    expect((await create({ retry: true })).statusCode).toBe(422);
    expect((await current()).state).toBe('needs_check');
    onCreate = created(8);
    expect((await create({ retry: true })).json().issue.key).toBe('#8');
    expect(creations()).toHaveLength(3);
    expect(res.body + logged.join() + (await databaseDump())).not.toContain('SEGRETO');
  });

  it('treats a request that died while creating as needing a check', async () => {
    await db
      .insertInto('error_group_issues')
      .values({
        organization_id: ctx.organization.id,
        error_group_id: groupId,
        integration_id: integrationId,
        provider: 'github',
        state: 'creating',
        destination_name: 'acme/shop',
        issue_key: null,
        issue_url: null,
        issue_scope: null,
        issue_state: null,
        state_checked_at: null,
        created_by: null,
        updated_at: new Date(Date.now() - 10 * 60_000),
      })
      .execute();
    expect((await current()).state).toBe('needs_check');
    expect((await create()).statusCode).toBe(409);
    expect((await create({ retry: true })).statusCode).toBe(201);
  });

  it('marks the integration when the token is rejected, and leaves no row behind', async () => {
    onCreate = () => json(401, {});
    expect((await create()).statusCode).toBe(422);
    expect(await current()).toBeNull();
    expect((await integrationsService.list(ctx.organization.id))[0].status).toBe('reconnect');
    expect((await create()).statusCode).toBe(409);
    expect((await call('GET', 'issue-draft')).json().destination.needsReconnect).toBe(true);
    expect(creations()).toHaveLength(1);
  });

  it('records it in the audit log', async () => {
    await create();
    await call('DELETE', 'issue');
    await link('https://github.com/acme/shop/issues/3');
    const rows = await db
      .selectFrom('audit_log')
      .select(['action', 'user_id'])
      .where('organization_id', '=', ctx.organization.id)
      .where('resource_id', '=', groupId)
      .execute();
    expect(rows.map((r) => r.action).sort()).toEqual([
      'errorgroup.issue_created',
      'errorgroup.issue_linked',
      'errorgroup.issue_unlinked',
    ]);
    expect(rows.every((r) => r.user_id === member.id)).toBe(true);
  });

  it('refuses a title with more than one line', async () => {
    expect((await create({ title: 'a\nb' })).statusCode).toBe(400);
    expect((await create({ title: '  ' })).statusCode).toBe(400);
    expect(creations()).toHaveLength(0);
  });
});

describe('linking', () => {
  it('links and unlinks an existing issue by its link, without showing its title', async () => {
    const res = await link('https://github.com/acme/shop/issues/3');
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().issue).toMatchObject({ state: 'linked', key: '#3', issueState: 'open' });
    expect(res.body).not.toContain('private title');
    expect((await link('https://github.com/acme/shop/issues/4')).statusCode).toBe(409);
    expect((await call('DELETE', 'issue')).statusCode).toBe(204);
    expect(await current()).toBeNull();
    expect((await call('DELETE', 'issue')).statusCode).toBe(404);
    expect(creations()).toHaveLength(0);
  });

  it('settles an unclear outcome', async () => {
    onCreate = () => json(500, {});
    await create();
    expect((await link('https://github.com/acme/shop/issues/3')).json().issue).toMatchObject({ state: 'linked', key: '#3' });
  });

  it('refuses links it cannot read, and never calls another host', async () => {
    for (const url of ['https://evil.test/acme/shop/issues/1', 'https://github.com/acme/shop/issues/404']) {
      expect((await link(url)).statusCode).toBe(400);
    }
    expect(sent.every((r) => new URL(r.url).host === 'api.github.com')).toBe(true);
    expect(await current()).toBeNull();
  });
});

describe('issue state', () => {
  it('is read again at most every five minutes', async () => {
    await create();
    issueState = 'closed';
    expect((await current()).issueState).toBe('closed');
    issueState = 'open';
    expect((await current()).issueState).toBe('closed');
    expect(sent.filter((r) => r.url.endsWith('/issues/7'))).toHaveLength(1);
    await db
      .updateTable('error_group_issues')
      .set({ state_checked_at: new Date(Date.now() - 6 * 60_000) })
      .where('organization_id', '=', ctx.organization.id)
      .execute();
    expect((await current()).issueState).toBe('open');
  });

  it('keeps the last known state when the tracker does not answer', async () => {
    await create();
    __setSafeFetchImpl(async () => Promise.reject(new Error('down')));
    expect((await current()).issueState).toBe('open');
  });
});

describe('merge and isolation', () => {
  it('keeps the issue when its group is merged into another', async () => {
    await create();
    const target = await errorGroup(ctx.organization.id, ctx.project.id);
    await new ExceptionService(db).mergeErrorGroups(target, [groupId], ctx.organization.id);
    expect((await call('GET', 'issue', undefined, target)).json().issue).toMatchObject({ key: '#7' });
  });

  it('answers 404 for an error of another organization', async () => {
    const other = await ownerContext();
    const theirs = await errorGroup(other.organization.id, other.project.id);
    const requests = [
      call('GET', 'issue', undefined, theirs),
      call('GET', 'issue-draft', undefined, theirs),
      call('POST', 'issue', input(), theirs),
      call('POST', 'issue', { url: 'https://github.com/acme/shop/issues/3' }, theirs),
      call('DELETE', 'issue', undefined, theirs),
    ];
    for (const res of await Promise.all(requests)) expect(res.statusCode).toBe(404);
    // And their members cannot reach ours by naming our organization.
    expect((await call('GET', 'issue', undefined, groupId, other.token)).statusCode).toBe(403);
    expect(creations()).toHaveLength(0);
  });
});
