import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { db } from '../../../../database/index.js';
import { monitoringRoutes } from '../../../../modules/monitoring/routes.js';
import { contextPlugin } from '../../../../context/index.js';
import { capabilities } from '../../../../capabilities/index.js';
import { createTestContext, createTestSession } from '../../../helpers/index.js';

vi.mock('../../../../queue/jobs/monitor-notification.js', () => ({
  monitorNotificationQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));

let app: FastifyInstance;
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let headers: { Authorization: string };

beforeAll(async () => {
  app = Fastify();
  await app.register(contextPlugin);
  await app.register(monitoringRoutes, { prefix: '/api/v1/monitors' });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  ctx = await createTestContext();
  headers = { Authorization: `Bearer ${(await createTestSession(ctx.user.id)).token}` };
});

const create = (extra: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: '/api/v1/monitors',
    headers,
    payload: {
      organizationId: ctx.organization.id,
      projectId: ctx.project.id,
      name: 'Domain',
      type: 'domain',
      target: 'google.com',
      ...extra,
    },
  });
const update = (id: string, payload: Record<string, unknown>) =>
  app.inject({
    method: 'PUT',
    url: `/api/v1/monitors/${id}?organizationId=${ctx.organization.id}`,
    headers,
    payload,
  });

describe('domain monitor routes', () => {
  it('stores the registrable domain, checked every 12 hours with 30 and 7 day notices', async () => {
    const res = await create({ target: 'www.shop.google.co.uk' });
    expect(res.statusCode).toBe(201);
    expect(res.json().monitor).toMatchObject({
      target: 'google.co.uk',
      intervalSeconds: 43200,
      checkConfig: { warningDays: 30, criticalDays: 7 },
    });
  });

  it('stores one punycode form for an international name', async () => {
    const targets = [];
    for (const target of ['città.it', 'CITTÀ.IT', 'xn--citt-3na.it']) {
      targets.push((await create({ target })).json().monitor.target);
    }
    expect(new Set(targets)).toEqual(new Set(['xn--citt-3na.it']));
  });

  it('ignores a timeout: registries are asked with the server one', async () => {
    const res = await create({ timeoutSeconds: 1 });
    expect(res.json().monitor.timeoutSeconds).toBe(10);
    const changed = await update(res.json().monitor.id, { timeoutSeconds: 1 });
    expect(changed.json().monitor.timeoutSeconds).toBe(10);
  });

  it('refuses intervals under 6 hours, on create and on update', async () => {
    expect((await create({ intervalSeconds: 3600 })).statusCode).toBe(400);
    const id = (await create({ intervalSeconds: 21600 })).json().monitor.id;
    expect((await update(id, { intervalSeconds: 3600 })).statusCode).toBe(400);
    expect((await update(id, { intervalSeconds: 86400 })).statusCode).toBe(200);
  });

  it('asks for a date right away for an extension that publishes none', async () => {
    const res = await create({ target: 'google.de' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('enter the date');
    const ok = await create({ target: 'google.de', checkConfig: { manualExpiresAt: '2027-05-01' } });
    expect(ok.statusCode).toBe(201);
    const id = ok.json().monitor.id;
    expect((await update(id, { checkConfig: { warningDays: 60 } })).statusCode).toBe(400);
  });

  it('refuses names that are not domains and thresholds out of order', async () => {
    expect((await create({ target: 'https://google.com/x' })).statusCode).toBe(400);
    expect((await create({ target: 'localhost' })).statusCode).toBe(400);
    expect((await create({ checkConfig: { warningDays: 5, criticalDays: 7 } })).statusCode).toBe(400);
    const id = (await create({})).json().monitor.id;
    expect((await update(id, { target: null })).statusCode).toBe(400);
    expect((await update(id, { target: 'www.google.it' })).json().monitor.target).toBe('google.it');
  });

  it('counts towards monitors.max', async () => {
    await db
      .insertInto('organization_entitlements')
      .values({ organization_id: ctx.organization.id, capability: 'monitors.max', enabled: null, limit_value: 1 })
      .execute();
    capabilities.invalidate(ctx.organization.id);
    expect((await create({})).statusCode).toBe(201);
    expect((await create({ target: 'google.it' })).statusCode).toBe(403);
  });

  it('previews the reduction without saving anything', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/monitors/domain-preview?domain=www.google.de', headers });
    expect(res.json()).toEqual({ domain: 'google.de', unicode: 'google.de', reduced: true, manualDateRequired: true });
    const bad = await app.inject({ method: 'GET', url: '/api/v1/monitors/domain-preview?domain=nope', headers });
    expect(bad.statusCode).toBe(400);
  });
});
