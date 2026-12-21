import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MonitorService } from '../../../modules/monitoring/service.js';
import { createTestContext } from '../../helpers/index.js';
import { db } from '../../../database/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { runHttpCheck } from '../../../modules/monitoring/checker.js';

vi.mock('../../../queue/jobs/monitor-notification.js', () => ({
  monitorNotificationQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('../../../modules/maintenances/service.js', () => ({
  maintenanceService: {
    getPausedScope: vi.fn().mockResolvedValue({ projectIds: new Set(), monitorIds: new Set() }),
  },
}));

vi.mock('../../../modules/monitoring/checker.js', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    runHttpCheck: vi.fn().mockResolvedValue({ status: 'up', responseTimeMs: 50, statusCode: 200, errorCode: null }),
  };
});

vi.mock('../../../database/reservoir.js', () => ({ reservoir: {} }));

async function setActive(orgId: string, enabled: boolean | null) {
  await db.deleteFrom('organization_entitlements').where('organization_id', '=', orgId).execute();
  if (enabled !== null) {
    await db
      .insertInto('organization_entitlements')
      .values({ organization_id: orgId, capability: 'organization.active', enabled, limit_value: null })
      .execute();
  }
  capabilities.invalidate(orgId);
}

async function resultCount(monitorId: string): Promise<number> {
  const rows = await db.selectFrom('monitor_results').select('id').where('monitor_id', '=', monitorId).execute();
  return rows.length;
}

describe('runAllDueChecks and organization.active', () => {
  let service: MonitorService;

  beforeEach(async () => {
    vi.mocked(runHttpCheck).mockClear();
    service = new MonitorService(db);
  });

  async function monitorFor(ctx: Awaited<ReturnType<typeof createTestContext>>, name: string) {
    return service.createMonitor({
      organizationId: ctx.organization.id,
      projectId: ctx.project.id,
      name,
      type: 'http',
      target: 'https://example.com',
      intervalSeconds: 60,
    });
  }

  it('skips the monitors of an inactive organization and checks them again once reactivated', async () => {
    const ctx = await createTestContext();
    const monitor = await monitorFor(ctx, 'paused org monitor');
    await setActive(ctx.organization.id, false);

    await service.runAllDueChecks();

    expect(runHttpCheck).not.toHaveBeenCalled();
    expect(await resultCount(monitor.id)).toBe(0);
    const status = await db.selectFrom('monitor_status').selectAll().where('monitor_id', '=', monitor.id).executeTakeFirst();
    expect(status?.last_checked_at ?? null).toBeNull();

    await setActive(ctx.organization.id, true);
    await service.runAllDueChecks();

    expect(runHttpCheck).toHaveBeenCalledTimes(1);
    expect(await resultCount(monitor.id)).toBe(1);
  });

  it('keeps checking an active organization while another one is paused', async () => {
    const paused = await createTestContext();
    const active = await createTestContext();
    const pausedMonitor = await monitorFor(paused, 'paused');
    const activeMonitor = await monitorFor(active, 'active');
    await setActive(paused.organization.id, false);

    await service.runAllDueChecks();

    expect(runHttpCheck).toHaveBeenCalledTimes(1);
    expect(await resultCount(pausedMonitor.id)).toBe(0);
    expect(await resultCount(activeMonitor.id)).toBe(1);
  });

  it('checks an organization with no entitlement row (default active)', async () => {
    const ctx = await createTestContext();
    const monitor = await monitorFor(ctx, 'default');

    await service.runAllDueChecks();

    expect(await resultCount(monitor.id)).toBe(1);
  });

  it('rejects a heartbeat ping of an inactive organization and stores no result', async () => {
    const ctx = await createTestContext();
    const monitor = await service.createMonitor({
      organizationId: ctx.organization.id,
      projectId: ctx.project.id,
      name: 'ping',
      type: 'heartbeat',
      intervalSeconds: 300,
    });
    await setActive(ctx.organization.id, false);

    await expect(service.recordHeartbeat(monitor.id, ctx.organization.id)).rejects.toMatchObject({
      code: 'capability.organization.active.denied',
    });
    expect(await resultCount(monitor.id)).toBe(0);

    await setActive(ctx.organization.id, true);
    await service.recordHeartbeat(monitor.id, ctx.organization.id);
    expect(await resultCount(monitor.id)).toBe(1);
  });

  it('treats a failed lookup as active', async () => {
    const ctx = await createTestContext();
    const monitor = await monitorFor(ctx, 'lookup fails');
    const spy = vi.spyOn(capabilities, 'has').mockRejectedValue(new Error('db down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await service.runAllDueChecks();

    spy.mockRestore();
    errors.mockRestore();
    expect(await resultCount(monitor.id)).toBe(1);
  });
});
