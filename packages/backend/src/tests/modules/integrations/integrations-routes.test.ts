/** Connecting trackers through the API. GitHub is fake. */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';

vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }));

import { db } from '../../../database/index.js';
import { config } from '../../../config/index.js';
import { contextPlugin } from '../../../context/index.js';
import { integrationsRoutes } from '../../../modules/integrations/routes.js';
import { integrationsService } from '../../../modules/integrations/service.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';
import { fakeNetwork, json, type SentRequest } from './fake-tracker.js';
import { addMember, captureConsole, databaseDump, ownerContext } from './api-helpers.js';

const mutable = config as { LOGTIDE_ENCRYPTION_KEY?: string };
const TOKEN = 'github_pat_SEGRETOgithub0000000000';

let app: FastifyInstance;
let ctx: Awaited<ReturnType<typeof ownerContext>>;
let sent: SentRequest[];
let logged: string[];

const github = (r: SentRequest) => {
  if (r.url.endsWith('/user')) return json(200, { login: 'octo' });
  if (r.url.includes('/user/repos')) return json(200, [{ full_name: 'acme/shop', private: true }]);
  if (r.url.endsWith('/repos/acme/shop')) return json(200, { full_name: 'acme/shop', private: true });
  if (r.url.includes('/repos/acme/shop/issues')) return json(200, []);
  return json(404, {});
};

beforeAll(async () => {
  app = Fastify();
  await app.register(contextPlugin);
  await app.register(integrationsRoutes, { prefix: '/api/v1/integrations' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  mutable.LOGTIDE_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  ctx = await ownerContext();
  logged = [];
  captureConsole(vi, logged);
  sent = fakeNetwork(github);
});

afterEach(() => {
  __setSafeFetchImpl(null);
  vi.restoreAllMocks();
  mutable.LOGTIDE_ENCRYPTION_KEY = undefined;
});

function api(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, payload?: Record<string, unknown>, as = ctx.token) {
  const inBody = method === 'POST' || method === 'PUT';
  const organizationId = ctx.organization.id;
  return app.inject({
    method,
    url: `/api/v1/integrations${path}${inBody ? '' : `${path.includes('?') ? '&' : '?'}organizationId=${organizationId}`}`,
    headers: { authorization: `Bearer ${as}` },
    ...(inBody ? { payload: { organizationId, ...payload } } : {}),
  });
}

const connect = (name = 'GitHub', token = TOKEN) =>
  api('POST', '', { name, credentials: { provider: 'github', token } });

async function connected(name?: string): Promise<string> {
  const res = await connect(name);
  expect(res.statusCode, res.body).toBe(201);
  return res.json().integration.id;
}

const actions = async () =>
  (await db.selectFrom('audit_log').select('action').where('organization_id', '=', ctx.organization.id).execute()).map(
    (r) => r.action
  );

describe('integrations API', () => {
  it('is for owners and admins only', async () => {
    const id = await connected();
    const member = await addMember(ctx.organization.id, 'member');
    const attempts = [
      api('GET', '', undefined, member.token),
      api('POST', '', { name: 'x', credentials: { provider: 'github', token: TOKEN } }, member.token),
      api('PUT', `/${id}`, { name: 'y' }, member.token),
      api('DELETE', `/${id}`, undefined, member.token),
      api('GET', `/${id}/destinations`, undefined, member.token),
      api('PUT', `/project-destinations/${ctx.project.id}`, { integrationId: id, destinationId: 'acme/shop' }, member.token),
      api('DELETE', `/project-destinations/${ctx.project.id}`, undefined, member.token),
    ];
    for (const res of await Promise.all(attempts)) expect(res.statusCode).toBe(403);
    const admin = await addMember(ctx.organization.id, 'admin');
    expect((await api('GET', '', undefined, admin.token)).statusCode).toBe(200);
  });

  it('refuses to connect without an encryption key, saying what to do', async () => {
    mutable.LOGTIDE_ENCRYPTION_KEY = undefined;
    const res = await connect();
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('LOGTIDE_ENCRYPTION_KEY');
    expect(sent).toHaveLength(0);
    expect((await api('GET', '')).json().encryptionAvailable).toBe(false);
  });

  it('never returns, logs or stores the token in clear', async () => {
    const created = await connect();
    const id = created.json().integration.id;
    const bodies = [
      created.body,
      (await api('GET', '')).body,
      (await api('PUT', `/${id}`, { name: 'renamed' })).body,
      (await api('PUT', `/${id}`, { credentials: { token: TOKEN } })).body,
      (await api('GET', `/${id}/destinations`)).body,
      (await connect('renamed')).body,
    ];
    __setSafeFetchImpl(async () => json(401, { message: `no ${TOKEN}` }));
    bodies.push((await connect('other')).body, (await api('GET', `/${id}/destinations`)).body);

    expect(bodies.join('\n')).not.toContain('SEGRETO');
    expect(await databaseDump()).not.toContain('SEGRETO');
    expect(logged.join('\n')).not.toContain('SEGRETO');
    const stored = await db.selectFrom('issue_integrations').select('secret').where('id', '=', id).executeTakeFirstOrThrow();
    expect(stored.secret).toMatch(/^v1:/);
  });

  it('connects Linear without leaking its API key', async () => {
    const key = 'lin_api_SEGRETOlinear000000000';
    fakeNetwork(() =>
      json(200, { data: { viewer: { name: 'Jo' }, organization: { name: 'Acme' }, teams: { nodes: [{ id: 't' }] } } })
    );
    const res = await api('POST', '', { name: 'Linear', credentials: { provider: 'linear', apiKey: key } });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().integration).toMatchObject({ provider: 'linear', account: 'Acme (Jo)', status: 'ok' });
    expect(res.body + (await api('GET', '')).body + (await databaseDump()) + logged.join()).not.toContain('SEGRETO');
  });

  it('connects Jira with a scoped token through api.atlassian.com and keeps the way it works', async () => {
    const secret = 'SEGRETOjira-token-000000';
    const requests = fakeNetwork((r) => {
      if (r.url.endsWith('/_edge/tenant_info')) return json(200, { cloudId: 'cloud-1' });
      if (!r.url.startsWith('https://api.atlassian.com/ex/jira/cloud-1/')) return json(401, {});
      if (r.url.endsWith('/myself')) return json(200, { displayName: 'Jo' });
      if (r.url.includes('/mypermissions')) return json(200, { permissions: { CREATE_ISSUES: { havePermission: true } } });
      if (r.url.includes('/createmeta/OPS/')) return json(200, { issueTypes: [{ id: '10001', name: 'Bug' }] });
      if (r.url.endsWith('/project/OPS')) return json(200, { key: 'OPS', name: 'Operations' });
      return json(404, {});
    });
    const res = await api('POST', '', {
      name: 'Jira',
      credentials: { provider: 'jira', site: 'https://acme.atlassian.net/', email: 'jo@example.com', token: secret },
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = res.json().integration.id;
    const stored = await db.selectFrom('issue_integrations').select('config').where('id', '=', id).executeTakeFirstOrThrow();
    expect(stored.config).toMatchObject({ site: 'acme.atlassian.net', auth: 'gateway', cloudId: 'cloud-1' });

    requests.length = 0;
    const wrong = await api('PUT', `/project-destinations/${ctx.project.id}`, { integrationId: id, destinationId: 'OPS' });
    expect(wrong.statusCode).toBe(400);
    const set = await api('PUT', `/project-destinations/${ctx.project.id}`, {
      integrationId: id,
      destinationId: 'OPS',
      issueTypeId: '10001',
    });
    expect(set.json().destination).toMatchObject({ destinationName: 'OPS (Operations)', issueTypeName: 'Bug' });
    expect(requests.every((r) => r.url.startsWith('https://api.atlassian.com/'))).toBe(true);
    expect(res.body + (await databaseDump()) + logged.join()).not.toContain('SEGRETO');
  });

  it('refuses a destination the token can see but not write to', async () => {
    const id = (
      await api('POST', '', { name: 'GitHub', credentials: { provider: 'github', token: 'github_pat_x' } })
    ).json().integration.id;
    fakeNetwork((r) => (r.method === 'POST' ? json(403, { message: 'Resource not accessible' }) : github(r)));
    const res = await api('PUT', `/project-destinations/${ctx.project.id}`, { integrationId: id, destinationId: 'acme/shop' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('cannot create issues');
  });

  it('refuses a Jira site that is not on atlassian.net without calling anything', async () => {
    const res = await api('POST', '', {
      name: 'Jira',
      credentials: { provider: 'jira', site: 'https://jira.evil.test', email: 'jo@example.com', token: 'x' },
    });
    expect(res.statusCode).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it('says what a token is missing and stores nothing', async () => {
    __setSafeFetchImpl(async () => json(401, {}));
    const res = await connect();
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe('unauthorized');
    expect((await api('GET', '')).json().integrations).toEqual([]);
  });

  it('keeps several per organization, with distinct names', async () => {
    await connected('one');
    await connected('two');
    expect((await connect('two')).statusCode).toBe(409);
    expect((await api('GET', '')).json().integrations).toHaveLength(2);
  });

  it('asks to reconnect once when the token is rejected, and tells the admins once', async () => {
    const admin = await addMember(ctx.organization.id, 'admin');
    await addMember(ctx.organization.id, 'member');
    const id = await connected();
    __setSafeFetchImpl(async () => json(401, {}));

    for (let i = 0; i < 2; i++) {
      const res = await api('GET', `/${id}/destinations`);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toContain('Reconnect');
    }
    expect((await api('GET', '')).json().integrations[0].status).toBe('reconnect');
    const notified = await db.selectFrom('notifications').select('user_id').where('organization_id', '=', ctx.organization.id).execute();
    expect(notified.map((n) => n.user_id).sort()).toEqual([admin.id, ctx.user.id].sort());
    expect((await actions()).filter((a) => a === 'integration.reconnect_required')).toHaveLength(1);

    __setSafeFetchImpl(null);
    fakeNetwork(github);
    const repaired = await api('PUT', `/${id}`, { credentials: { token: TOKEN } });
    expect(repaired.json().integration.status).toBe('ok');
  });

  it('after a key change shows Reconnect', async () => {
    const id = await connected();
    mutable.LOGTIDE_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    expect((await api('GET', '')).json().integrations[0].status).toBe('reconnect');
    const before = sent.length;
    const res = await api('GET', `/${id}/destinations`);
    expect(res.statusCode).toBe(409);
    expect(sent).toHaveLength(before);
  });

  it('stores a destination with the name the tracker gives, and audits it', async () => {
    const id = await connected();
    const res = await api('PUT', `/project-destinations/${ctx.project.id}`, {
      integrationId: id,
      destinationId: 'acme/shop',
      labels: ['bug'],
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((await api('GET', '')).json().destinations).toEqual([
      expect.objectContaining({ projectId: ctx.project.id, destinationName: 'acme/shop', labels: ['bug'] }),
    ]);
    expect((await api('DELETE', `/project-destinations/${ctx.project.id}`)).statusCode).toBe(204);
    await api('PUT', `/${id}`, { name: 'renamed' });
    expect((await api('DELETE', `/${id}`)).statusCode).toBe(204);
    const actors = await db.selectFrom('audit_log').select('user_id').where('organization_id', '=', ctx.organization.id).execute();
    expect(actors.every((r) => r.user_id === ctx.user.id)).toBe(true);
    expect(await actions()).toEqual(
      expect.arrayContaining([
        'integration.created',
        'integration.updated',
        'integration.destination_set',
        'integration.destination_removed',
        'integration.deleted',
      ])
    );
  });

  it('keeps organizations apart', async () => {
    const mine = await connected();
    const other = await ownerContext();
    const theirs = await integrationsService.create(other.organization.id, other.user.id, {
      name: 'theirs',
      credentials: { provider: 'github', token: TOKEN },
    });

    expect((await api('PUT', `/${theirs.id}`, { name: 'x' })).statusCode).toBe(404);
    expect((await api('DELETE', `/${theirs.id}`)).statusCode).toBe(404);
    expect((await api('GET', `/${theirs.id}/destinations`)).statusCode).toBe(404);
    const foreignProject = await api('PUT', `/project-destinations/${other.project.id}`, {
      integrationId: mine,
      destinationId: 'acme/shop',
    });
    expect(foreignProject.statusCode).toBe(404);
    const foreignIntegration = await api('PUT', `/project-destinations/${ctx.project.id}`, {
      integrationId: theirs.id,
      destinationId: 'acme/shop',
    });
    expect(foreignIntegration.statusCode).toBe(404);
    expect((await api('GET', '')).json().integrations.map((i: { id: string }) => i.id)).toEqual([mine]);
    await expect(
      db
        .insertInto('project_issue_destinations')
        .values({
          project_id: ctx.project.id,
          organization_id: ctx.organization.id,
          integration_id: theirs.id,
          destination_id: 'a/b',
          destination_name: 'a/b',
          issue_type_id: null,
          issue_type_name: null,
        })
        .execute()
    ).rejects.toThrow();
  });
});
