import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { monitoringRoutes, monitorService } from '../../../modules/monitoring/routes.js';
import { contextPlugin } from '../../../context/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { createTestContext, createTestSession } from '../../helpers/index.js';

vi.mock('../../../queue/jobs/monitor-notification.js', () => ({
  monitorNotificationQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));

type Ctx = Awaited<ReturnType<typeof createTestContext>>;

let app: FastifyInstance;
let ctx: Ctx;
let token: string;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });

async function setEntitlement(orgId: string, capability: string, limit: number) {
  await db
    .insertInto('organization_entitlements')
    .values({ organization_id: orgId, capability, enabled: null, limit_value: limit })
    .execute();
  capabilities.invalidate(orgId);
}

async function insertMonitor(c: Ctx, opts: { enabled?: boolean; interval?: number; name?: string } = {}) {
  return db
    .insertInto('monitors')
    .values({
      organization_id: c.organization.id,
      project_id: c.project.id,
      name: opts.name ?? 'Existing',
      type: 'heartbeat',
      interval_seconds: opts.interval ?? 60,
      enabled: opts.enabled ?? true,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

function create(c: Ctx, t: string, extra: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/monitors',
    headers: auth(t),
    payload: {
      organizationId: c.organization.id,
      projectId: c.project.id,
      name: 'New',
      type: 'heartbeat',
      ...extra,
    },
  });
}

function update(c: Ctx, t: string, id: string, payload: Record<string, unknown>) {
  return app.inject({
    method: 'PUT',
    url: `/api/v1/monitors/${id}?organizationId=${c.organization.id}`,
    headers: auth(t),
    payload,
  });
}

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
  token = (await createTestSession(ctx.user.id)).token;
  capabilities.invalidate(ctx.organization.id);
});

describe('monitors.max enforcement', () => {
  it('blocks creation at the limit', async () => {
    await setEntitlement(ctx.organization.id, 'monitors.max', 1);
    await insertMonitor(ctx);
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('capability.monitors.max.limit_reached');
  });

  it('counts disabled monitors', async () => {
    await setEntitlement(ctx.organization.id, 'monitors.max', 1);
    await insertMonitor(ctx, { enabled: false });
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(403);
  });

  it('allows creation under the limit', async () => {
    await setEntitlement(ctx.organization.id, 'monitors.max', 2);
    await insertMonitor(ctx);
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(201);
  });

  it('is unlimited by default', async () => {
    await insertMonitor(ctx);
    await insertMonitor(ctx);
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(201);
  });

  it('is isolated per organization', async () => {
    await setEntitlement(ctx.organization.id, 'monitors.max', 1);
    await insertMonitor(ctx);
    const ctxB = await createTestContext();
    const tokenB = (await createTestSession(ctxB.user.id)).token;
    capabilities.invalidate(ctxB.organization.id);
    const res = await create(ctxB, tokenB);
    expect(res.statusCode).toBe(201);
  });

  it('limit 0 blocks the first monitor', async () => {
    await setEntitlement(ctx.organization.id, 'monitors.max', 0);
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(403);
  });

  it('two concurrent creations at limit minus one', async () => {
    await setEntitlement(ctx.organization.id, 'monitors.max', 1);
    const results = await Promise.all([create(ctx, token, { name: 'A' }), create(ctx, token, { name: 'B' })]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 403]);
    const rows = await db
      .selectFrom('monitors')
      .select('id')
      .where('organization_id', '=', ctx.organization.id)
      .execute();
    expect(rows).toHaveLength(1);
  });

  it('still updates a monitor when the organization is over the limit', async () => {
    await insertMonitor(ctx, { name: 'One' });
    const second = await insertMonitor(ctx, { name: 'Two' });
    await setEntitlement(ctx.organization.id, 'monitors.max', 1);
    const res = await update(ctx, token, second.id, { name: 'Renamed' });
    expect(res.statusCode).toBe(200);
  });
});

describe('monitors.min_interval_seconds enforcement', () => {
  it('rejects an interval under the floor on create', async () => {
    await setEntitlement(ctx.organization.id, 'monitors.min_interval_seconds', 300);
    const res = await create(ctx, token, { intervalSeconds: 60 });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('capability.monitors.min_interval_seconds.below_minimum');
  });

  it('rejects an interval under the floor on update', async () => {
    const m = await insertMonitor(ctx, { interval: 600 });
    await setEntitlement(ctx.organization.id, 'monitors.min_interval_seconds', 300);
    const res = await update(ctx, token, m.id, { intervalSeconds: 60 });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('capability.monitors.min_interval_seconds.below_minimum');
  });

  it('defaults the interval to the floor when omitted', async () => {
    await setEntitlement(ctx.organization.id, 'monitors.min_interval_seconds', 300);
    const res = await create(ctx, token);
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body).monitor.intervalSeconds).toBe(300);
  });

  it('accepts an update that does not touch the interval of a monitor stored under the floor', async () => {
    const m = await insertMonitor(ctx, { interval: 60 });
    await setEntitlement(ctx.organization.id, 'monitors.min_interval_seconds', 300);
    const res = await update(ctx, token, m.id, { name: 'Renamed' });
    expect(res.statusCode).toBe(200);
    const row = await db.selectFrom('monitors').select('interval_seconds').where('id', '=', m.id).executeTakeFirstOrThrow();
    expect(row.interval_seconds).toBe(60);
  });

  it('skips a monitor that is due by its own interval but not by the floor', async () => {
    const m = await insertMonitor(ctx, { interval: 30 });
    const checkedAt = new Date(Date.now() - 60 * 1000);
    await db
      .insertInto('monitor_status')
      .values({
        monitor_id: m.id,
        status: 'unknown',
        consecutive_failures: 0,
        consecutive_successes: 0,
        last_checked_at: checkedAt,
      })
      .execute();
    await setEntitlement(ctx.organization.id, 'monitors.min_interval_seconds', 300);

    await monitorService.runAllDueChecks();

    const status = await db
      .selectFrom('monitor_status')
      .select('last_checked_at')
      .where('monitor_id', '=', m.id)
      .executeTakeFirstOrThrow();
    expect(new Date(status.last_checked_at as Date).getTime()).toBe(checkedAt.getTime());
  });
  it('keeps checking when the floor lookup fails for one organization', async () => {
    const ctxB = await createTestContext();
    const failing = await insertMonitor(ctx, { interval: 30, name: 'Failing org' });
    const healthy = await insertMonitor(ctxB, { interval: 30, name: 'Healthy org' });
    const realGetLimit = capabilities.getLimit.bind(capabilities);
    vi.spyOn(capabilities, 'getLimit').mockImplementation(async (orgId, key) => {
      if (orgId === ctx.organization.id) throw new Error('resolver down');
      return realGetLimit(orgId, key);
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const runCheck = vi.spyOn(monitorService, 'runCheck').mockResolvedValue(undefined);

    await monitorService.runAllDueChecks();

    const checked = runCheck.mock.calls.map(([m]) => m.id);
    expect(checked).toContain(healthy.id);
    expect(checked).toContain(failing.id);
    vi.restoreAllMocks();
  });
});
