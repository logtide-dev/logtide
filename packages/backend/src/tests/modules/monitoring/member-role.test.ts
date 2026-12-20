import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { monitoringRoutes } from '../../../modules/monitoring/routes.js';
import { HEADER_MASK } from '../../../modules/monitoring/serialize.js';
import { createTestContext, createTestSession, createOrgMemberWithSession } from '../../helpers/index.js';

vi.mock('../../../queue/jobs/monitor-notification.js', () => ({
  monitorNotificationQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('../../../database/reservoir.js', () => ({ reservoir: {} }));
// No real DNS in target validation.
vi.mock('../../../utils/ssrf-guard.js', async (importOriginal: () => Promise<Record<string, unknown>>) => {
  const actual = await importOriginal();
  return {
    ...actual,
    assertHttpTargetAllowed: vi.fn(async () => undefined),
    resolveAndValidateHost: vi.fn(async () => ['93.184.216.34']),
  };
});

const SECRET = 'Bearer zz-monitor-secret';

let app: FastifyInstance;
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let owner: Record<string, string>;
let member: { headers: Record<string, string> };
let admin: { headers: Record<string, string> };

beforeAll(async () => {
  app = Fastify();
  await app.register(monitoringRoutes, { prefix: '/api/v1/monitors' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  ctx = await createTestContext();
  owner = { Authorization: `Bearer ${(await createTestSession(ctx.user.id)).token}` };
  member = await createOrgMemberWithSession(ctx.organization.id, 'member');
  admin = await createOrgMemberWithSession(ctx.organization.id, 'admin');
});

const org = () => `organizationId=${ctx.organization.id}`;

async function createHttpMonitor(headers: Record<string, string>) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/monitors',
    headers,
    payload: {
      organizationId: ctx.organization.id,
      projectId: ctx.project.id,
      name: 'API',
      type: 'http',
      target: 'https://api.example.com/health',
      httpConfig: { headers: { Authorization: SECRET, 'X-Env': 'prod' } },
    },
  });
}

async function storedHeaders(id: string) {
  const row = await db.selectFrom('monitors').select('http_config').where('id', '=', id).executeTakeFirstOrThrow();
  const config = typeof row.http_config === 'string' ? JSON.parse(row.http_config) : row.http_config;
  return config?.headers as Record<string, string> | undefined;
}

describe('monitor writes need an owner or admin', () => {
  it('a member gets 403 on create, update, pause, delete and channels', async () => {
    expect((await createHttpMonitor(member.headers)).statusCode).toBe(403);

    const created = await createHttpMonitor(owner);
    expect(created.statusCode).toBe(201);
    const id = created.json().monitor.id as string;

    const put = await app.inject({ method: 'PUT', url: `/api/v1/monitors/${id}?${org()}`, headers: member.headers, payload: { name: 'x' } });
    expect(put.statusCode).toBe(403);
    const pause = await app.inject({ method: 'PUT', url: `/api/v1/monitors/${id}?${org()}`, headers: member.headers, payload: { enabled: false } });
    expect(pause.statusCode).toBe(403);
    const channels = await app.inject({
      method: 'PUT',
      url: `/api/v1/monitors/${id}/channels?${org()}`,
      headers: member.headers,
      payload: { channelIds: [] },
    });
    expect(channels.statusCode).toBe(403);
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/monitors/${id}?${org()}`, headers: member.headers });
    expect(del.statusCode).toBe(403);

    const row = await db.selectFrom('monitors').select(['name', 'enabled']).where('id', '=', id).executeTakeFirstOrThrow();
    expect(row).toEqual({ name: 'API', enabled: true });
  });

  it('an admin creates, updates, pauses, sets channels and deletes', async () => {
    const created = await createHttpMonitor(admin.headers);
    expect(created.statusCode).toBe(201);
    const id = created.json().monitor.id as string;

    const put = await app.inject({ method: 'PUT', url: `/api/v1/monitors/${id}?${org()}`, headers: admin.headers, payload: { name: 'Renamed', enabled: false } });
    expect(put.statusCode).toBe(200);
    expect(put.json().monitor).toMatchObject({ name: 'Renamed', enabled: false });
    const channels = await app.inject({
      method: 'PUT',
      url: `/api/v1/monitors/${id}/channels?${org()}`,
      headers: admin.headers,
      payload: { channelIds: [] },
    });
    expect(channels.statusCode).toBe(204);
    const del = await app.inject({ method: 'DELETE', url: `/api/v1/monitors/${id}?${org()}`, headers: admin.headers });
    expect(del.statusCode).toBe(204);
  });
});

describe('monitor header values', () => {
  it('are all masked for members on list and detail', async () => {
    const id = (await createHttpMonitor(owner)).json().monitor.id as string;

    const list = await app.inject({ method: 'GET', url: `/api/v1/monitors?${org()}`, headers: member.headers });
    expect(list.statusCode).toBe(200);
    expect(list.payload).not.toContain('zz-monitor-secret');
    expect(list.payload).not.toContain('prod');
    expect(list.json().monitors[0].httpConfig.headers).toEqual({ Authorization: HEADER_MASK, 'X-Env': HEADER_MASK });

    const one = await app.inject({ method: 'GET', url: `/api/v1/monitors/${id}?${org()}`, headers: member.headers });
    expect(one.payload).not.toContain('zz-monitor-secret');
    expect(one.json().monitor.httpConfig.headers).toEqual({ Authorization: HEADER_MASK, 'X-Env': HEADER_MASK });
  });

  it('show plain headers to admins but never the secret ones, also on create and update', async () => {
    const created = await createHttpMonitor(admin.headers);
    expect(created.payload).not.toContain('zz-monitor-secret');
    const id = created.json().monitor.id as string;

    const one = await app.inject({ method: 'GET', url: `/api/v1/monitors/${id}?${org()}`, headers: admin.headers });
    expect(one.json().monitor.httpConfig.headers).toEqual({ Authorization: HEADER_MASK, 'X-Env': 'prod' });
    expect(await storedHeaders(id)).toEqual({ Authorization: SECRET, 'X-Env': 'prod' });
  });

  it('keep the stored value when an update sends the mask back', async () => {
    const id = (await createHttpMonitor(admin.headers)).json().monitor.id as string;
    const shown = (await app.inject({ method: 'GET', url: `/api/v1/monitors/${id}?${org()}`, headers: admin.headers })).json().monitor;

    const put = await app.inject({
      method: 'PUT',
      url: `/api/v1/monitors/${id}?${org()}`,
      headers: admin.headers,
      payload: { httpConfig: { ...shown.httpConfig, headers: { ...shown.httpConfig.headers, 'X-Env': 'staging' } } },
    });
    expect(put.statusCode).toBe(200);
    expect(put.payload).not.toContain('zz-monitor-secret');
    expect(await storedHeaders(id)).toEqual({ Authorization: SECRET, 'X-Env': 'staging' });
  });

  it('refuse to carry a hidden value to a target on another host', async () => {
    const id = (await createHttpMonitor(admin.headers)).json().monitor.id as string;
    const put = await app.inject({
      method: 'PUT',
      url: `/api/v1/monitors/${id}?${org()}`,
      headers: admin.headers,
      payload: { target: 'https://elsewhere.example.net/', httpConfig: { headers: { Authorization: HEADER_MASK } } },
    });
    expect(put.statusCode).toBe(400);
    const row = await db.selectFrom('monitors').select('target').where('id', '=', id).executeTakeFirstOrThrow();
    expect(row.target).toBe('https://api.example.com/health');
  });

  it('refuse a target change that leaves httpConfig out while secrets are stored', async () => {
    const id = (await createHttpMonitor(admin.headers)).json().monitor.id as string;
    const put = await app.inject({
      method: 'PUT',
      url: `/api/v1/monitors/${id}?${org()}`,
      headers: admin.headers,
      payload: { target: 'https://elsewhere.example.net/' },
    });
    expect(put.statusCode).toBe(400);
    expect(put.json().error).toMatch(/Retype the hidden header values/);
    const row = await db.selectFrom('monitors').select('target').where('id', '=', id).executeTakeFirstOrThrow();
    expect(row.target).toBe('https://api.example.com/health');
  });

  it('refuse to keep a hidden value when the path or body check changes', async () => {
    const id = (await createHttpMonitor(admin.headers)).json().monitor.id as string;
    const shown = (await app.inject({ method: 'GET', url: `/api/v1/monitors/${id}?${org()}`, headers: admin.headers })).json().monitor;

    const path = await app.inject({
      method: 'PUT',
      url: `/api/v1/monitors/${id}?${org()}`,
      headers: admin.headers,
      payload: { target: 'https://api.example.com/echo', httpConfig: shown.httpConfig },
    });
    expect(path.statusCode).toBe(400);

    const check = await app.inject({
      method: 'PUT',
      url: `/api/v1/monitors/${id}?${org()}`,
      headers: admin.headers,
      payload: { httpConfig: { ...shown.httpConfig, bodyAssertion: { type: 'regex', pattern: '^Bearer z' } } },
    });
    expect(check.statusCode).toBe(400);
    expect(await storedHeaders(id)).toEqual({ Authorization: SECRET, 'X-Env': 'prod' });
  });

  it('accept a path change when the hidden value is retyped', async () => {
    const id = (await createHttpMonitor(admin.headers)).json().monitor.id as string;
    const put = await app.inject({
      method: 'PUT',
      url: `/api/v1/monitors/${id}?${org()}`,
      headers: admin.headers,
      payload: { target: 'https://api.example.com/v2/health', httpConfig: { headers: { Authorization: 'Bearer retyped', 'X-Env': 'prod' } } },
    });
    expect(put.statusCode).toBe(200);
    expect(await storedHeaders(id)).toEqual({ Authorization: 'Bearer retyped', 'X-Env': 'prod' });
  });

  it('never store the mask on create', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/monitors',
      headers: admin.headers,
      payload: {
        organizationId: ctx.organization.id,
        projectId: ctx.project.id,
        name: 'API',
        type: 'http',
        target: 'https://api.example.com/health',
        httpConfig: { headers: { Authorization: HEADER_MASK, 'X-Env': 'prod' } },
      },
    });
    expect(res.statusCode).toBe(201);
    expect(await storedHeaders(res.json().monitor.id)).toEqual({ 'X-Env': 'prod' });
  });
});
