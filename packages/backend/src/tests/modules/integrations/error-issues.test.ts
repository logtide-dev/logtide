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
  // The empty request that only asks whether issues may be created.
  if (r.method === 'POST' && isProbe(r)) return json(422, {});
  if (r.method === 'POST') return onCreate();
  const one = /\/repos\/acme\/shop\/issues\/(\d+)$/.exec(r.url);
  if (one) return one[1] === '404' ? json(404, {}) : json(200, { state: issueState, title: 'private title' });
  return json(200, []);
};

const created = (number = 7) => () => json(201, { number, html_url: `https://github.com/acme/shop/issues/${number}` });
const isProbe = (r: SentRequest) => JSON.stringify(r.body) === '{}';
const creations = () => sent.filter((r) => r.method === 'POST' && !isProbe(r));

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
  issueTypeId: null,
  isPublic: true,
  ...over,
});
const create = (over: object = {}) => call('POST', 'issue', input(over));
const current = async () => (await call('GET', 'issue')).json().issue;
/** As a dialog opened on the unclear outcome would send it. */
const retry = async () => create({ attempt: (await current()).attempt });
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
    expect((await create({ attempt: randomUUID() })).statusCode).toBe(409);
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
    const third = create({ attempt: randomUUID() });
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
    expect((await retry()).statusCode).toBe(422);
    expect((await current()).state).toBe('needs_check');
    onCreate = created(8);
    expect((await retry()).json().issue.key).toBe('#8');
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
    expect((await retry()).statusCode).toBe(201);
  });

  it('lets only one of two people who saw the same unclear outcome try again', async () => {
    onCreate = () => Promise.reject(new Error('timeout'));
    const first = (await create()).json().issue.attempt;
    // Ann tries again and gets no answer either: Bob's dialog is out of date.
    expect((await create({ attempt: first })).statusCode).toBe(202);
    const bob = await create({ attempt: first });
    expect(bob.statusCode).toBe(409);
    expect(bob.json().issue.state).toBe('needs_check');
    expect(creations()).toHaveLength(2);
  });

  it('does not create from a retry whose attempt was discarded', async () => {
    onCreate = () => Promise.reject(new Error('timeout'));
    const attempt = (await create()).json().issue.attempt;
    await call('DELETE', 'issue');
    expect((await create({ attempt })).statusCode).toBe(409);
    expect(creations()).toHaveLength(1);
  });

  it('keeps the key and the link when saving them fails', async () => {
    onCreate = () => {
      vi.spyOn(db, 'updateTable').mockImplementation(() => {
        throw new Error('connection terminated');
      });
      return created()();
    };
    const res = await create();
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json().issue).toMatchObject({ key: '#7', url: 'https://github.com/acme/shop/issues/7' });
    expect(res.json().error).toContain('https://github.com/acme/shop/issues/7');
    expect(creations()).toHaveLength(1);
  });

  it('stops if the issue type or the visibility is not the one that was shown', async () => {
    for (const change of [{ issueTypeId: '9' }, { isPublic: false }, { isPublic: null }]) {
      const res = await create(change);
      expect(res.statusCode).toBe(409);
      expect(res.json().destinationChanged).toBe(true);
    }
    expect(creations()).toHaveLength(0);
    expect(await current()).toBeNull();
  });

  it('leaves the tracker alone for as long as it asked', async () => {
    await create();
    const limited = fakeNetwork(() => json(429, {}, { 'retry-after': '600' }));
    for (let i = 0; i < 3; i++) {
      expect((await current()).issueState).toBe('open');
      await db
        .updateTable('error_group_issues')
        .set({ state_checked_at: null })
        .where('organization_id', '=', ctx.organization.id)
        .execute();
    }
    expect(limited).toHaveLength(1);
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

  it('replaces an unclear issue of the surviving group with a linked one of a merged group', async () => {
    const target = await errorGroup(ctx.organization.id, ctx.project.id);
    onCreate = () => Promise.reject(new Error('timeout'));
    await call('POST', 'issue', input(), target);
    onCreate = created();
    await create();
    await new ExceptionService(db).mergeErrorGroups(target, [groupId], ctx.organization.id);
    expect((await call('GET', 'issue', undefined, target)).json().issue).toMatchObject({ state: 'linked', key: '#7' });
  });

  const merge = (target: string) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/error-groups/${target}/merge`,
      headers: { authorization: `Bearer ${member.token}` },
      payload: { organizationId: ctx.organization.id, sourceIds: [groupId] },
    });

  it('does not merge while an issue is being created', async () => {
    const target = await errorGroup(ctx.organization.id, ctx.project.id);
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    let started!: () => void;
    const calling = new Promise<void>((resolve) => (started = resolve));
    onCreate = async () => {
      started();
      await held;
      return created()();
    };
    const creating = create();
    await calling;
    const merged = await merge(target);
    expect(merged.statusCode, merged.body).toBe(409);
    answer();
    expect((await creating).json().issue.key).toBe('#7');
    expect((await merge(target)).statusCode).toBe(200);
    expect((await call('GET', 'issue', undefined, target)).json().issue).toMatchObject({ key: '#7' });
  });

  it('waits for a merge that holds the group, and creates nothing for a group it removed', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    // What a merge does: lock the group, then delete it.
    const merging = db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('error_groups')
        .select('id')
        .where('id', '=', groupId)
        .where('organization_id', '=', ctx.organization.id)
        .forUpdate()
        .execute();
      locked();
      await held;
      await trx.deleteFrom('error_groups').where('id', '=', groupId).where('organization_id', '=', ctx.organization.id).execute();
    });
    await isLocked;
    const creating = create();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(creations()).toHaveLength(0);
    release();
    await merging;
    expect((await creating).statusCode).toBe(404);
    expect(creations()).toHaveLength(0);
  });

  it('looks Linear labels up before taking the error, and follows a moved issue', async () => {
    const linear = fakeNetwork((r) => {
      const query = String(r.body?.query);
      if (query.includes('viewer')) {
        return json(200, { data: { viewer: { name: 'Jo' }, organization: { name: 'A' }, teams: { nodes: [{ id: 't' }] } } });
      }
      if (query.includes('teams(')) return json(200, { data: { teams: { nodes: [{ id: 'team-1', key: 'ENG', name: 'E' }] } } });
      if (query.includes('issueLabels')) {
        return onLabels();
      }
      const issue = (key: string) => ({ id: 'uuid-1', identifier: key, url: `https://linear.app/w/issue/${key}/x` });
      if (query.startsWith('mutation')) return json(200, { data: { issueCreate: { success: true, issue: issue('ENG-1') } } });
      return json(200, { data: { issue: { ...issue('OPS-9'), title: 'T', state: { type: 'completed' } } } });
    });
    let rowsDuringLookup = -1;
    const onLabels = async () => {
      const rows = await db.selectFrom('error_group_issues').select('id').where('organization_id', '=', ctx.organization.id).execute();
      rowsDuringLookup = rows.length;
      return json(200, { data: { issueLabels: { nodes: [{ id: 'l1', name: 'bug', team: null }] } } });
    };
    const id = (
      await integrationsService.create(ctx.organization.id, ctx.user.id, {
        name: 'Linear',
        credentials: { provider: 'linear', apiKey: 'lin_api_x' },
      })
    ).id;
    await integrationsService.setProjectDestination(ctx.organization.id, ctx.project.id, {
      integrationId: id,
      destinationId: 'team-1',
      labels: ['bug'],
    });
    const res = await create({ integrationId: id, destinationId: 'team-1', isPublic: null });
    expect(res.statusCode, res.body).toBe(201);
    expect(rowsDuringLookup).toBe(0);
    expect(await current()).toMatchObject({ key: 'OPS-9', url: 'https://linear.app/w/issue/OPS-9/x', issueState: 'closed' });
    expect(linear.at(-1)!.body.variables).toEqual({ id: 'uuid-1' });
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
