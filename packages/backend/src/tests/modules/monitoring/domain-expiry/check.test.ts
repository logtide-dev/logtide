import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../database/index.js';
import { MonitorService } from '../../../../modules/monitoring/service.js';
import type { ExpiryLookup, RegistryClient } from '../../../../modules/monitoring/domain-expiry/resolve.js';
import { monitorNotificationQueue } from '../../../../queue/jobs/monitor-notification.js';
import { createTestContext } from '../../../helpers/index.js';

vi.mock('../../../../queue/jobs/monitor-notification.js', () => ({
  monitorNotificationQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('../../../../modules/maintenances/service.js', () => ({
  maintenanceService: {
    getPausedScope: vi.fn().mockResolvedValue({ projectIds: new Set(), monitorIds: new Set() }),
  },
}));
vi.mock('../../../../database/reservoir.js', () => ({ reservoir: {} }));

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY + 3600_000);
const found = (expiresAt: Date): ExpiryLookup => ({ ok: true, expiresAt, source: 'rdap' });
const failed = (reason: 'unavailable' | 'not_published' | 'not_found'): ExpiryLookup => ({ ok: false, reason });

let answer: ExpiryLookup;
const lookup = vi.fn(async () => answer);
const client: RegistryClient = { lookup };
const add = vi.mocked(monitorNotificationQueue.add);

type Ctx = Awaited<ReturnType<typeof createTestContext>>;
let ctx: Ctx;
let service: MonitorService;

beforeEach(async () => {
  await db.deleteFrom('domain_expiry_lookups').execute();
  ctx = await createTestContext();
  service = new MonitorService(db, client);
  lookup.mockClear();
  add.mockReset();
  add.mockResolvedValue(undefined as never);
  answer = found(inDays(200));
});

function createDomain(domain = 'google.com', checkConfig: Record<string, unknown> = {}) {
  return service.createMonitor({
    organizationId: ctx.organization.id,
    projectId: ctx.project.id,
    name: domain,
    type: 'domain',
    target: domain,
    checkConfig: { warningDays: 30, criticalDays: 7, ...checkConfig },
  });
}

/** Makes the monitor and the shared lookup due again, then runs the worker pass. */
async function nextRun() {
  await db.updateTable('monitor_status').set({ last_checked_at: null }).execute();
  await db.updateTable('domain_expiry_lookups').set({ next_attempt_at: new Date(0) }).execute();
  await service.runAllDueChecks();
}

const status = (id: string) =>
  db.selectFrom('monitor_status').selectAll().where('monitor_id', '=', id).executeTakeFirstOrThrow();
const incidents = () =>
  db.selectFrom('incidents').selectAll().where('organization_id', '=', ctx.organization.id).execute();
const changes = () =>
  add.mock.calls.map(([, job]) => `${job.domainExpiry!.kind}:${job.domainExpiry!.phase}`);

describe('domain expiry check', () => {
  it('records the date and stays quiet while it is far, without check results or uptime', async () => {
    const monitor = await createDomain();
    await service.runAllDueChecks();

    const row = await status(monitor.id);
    expect(row.status).toBe('up');
    expect(row.detail).toMatchObject({ domain: 'google.com', source: 'rdap', lookup: 'ok', phase: 'ok', daysRemaining: 200 });
    expect(add).not.toHaveBeenCalled();
    expect(await db.selectFrom('monitor_results').selectAll().execute()).toHaveLength(0);
    const uptime = await service.getUptimeSummary(monitor.id, ctx.organization.id);
    expect(uptime?.windows['24h'].uptimePct).toBeNull();
  });

  it('announces each phase once; the incident opens at 7 days, is updated on expiry and closed on renewal', async () => {
    const monitor = await createDomain();

    answer = found(inDays(20));
    await nextRun();
    await nextRun();
    expect(changes()).toEqual(['expiring:warning']);
    expect(await incidents()).toHaveLength(0);

    answer = found(inDays(5));
    await nextRun();
    await nextRun();
    const [opened] = await incidents();
    expect(opened).toMatchObject({ status: 'open', severity: 'high', source: 'monitor', monitor_id: monitor.id });
    expect((await status(monitor.id)).incident_id).toBe(opened.id);

    answer = found(inDays(-1));
    await nextRun();
    await nextRun();
    const afterExpiry = await incidents();
    expect(afterExpiry).toHaveLength(1);
    expect(afterExpiry[0]).toMatchObject({ id: opened.id, severity: 'critical', title: 'Domain expired: google.com' });
    expect((await status(monitor.id)).status).toBe('up');

    answer = found(inDays(365));
    await nextRun();
    await nextRun();
    expect((await incidents())[0].status).toBe('resolved');
    expect((await status(monitor.id)).incident_id).toBeNull();
    expect(changes()).toEqual(['expiring:warning', 'expiring:critical', 'expired:expired', 'renewed:ok']);
    expect(await db.selectFrom('monitor_results').selectAll().execute()).toHaveLength(0);
  });

  it('announces once when two workers check the same monitor together', async () => {
    const monitor = await createDomain();
    answer = found(inDays(5));
    const other = new MonitorService(db, client);
    const loaded = (await service.getMonitor(monitor.id, ctx.organization.id))!;

    await Promise.all([service.runCheck(loaded), other.runCheck(loaded)]);
    await Promise.all([service.runAllDueChecks(), other.runAllDueChecks()]);

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(changes()).toEqual(['expiring:critical']);
    expect(await incidents()).toHaveLength(1);
  });

  it('never opens or announces on an unreachable registry, and keeps the last date', async () => {
    const monitor = await createDomain();
    answer = found(inDays(9));
    await nextRun();
    const readAt = ((await status(monitor.id)).detail as { readAt: string }).readAt;
    add.mockClear();

    // The stored date is by now inside the critical window: still nothing without a fresh read.
    await db
      .updateTable('domain_expiry_lookups')
      .set({ expires_at: inDays(2) })
      .execute();
    answer = failed('unavailable');
    await nextRun();

    const row = await status(monitor.id);
    expect(row.status).toBe('unknown');
    expect(row.detail).toMatchObject({ lookup: 'unavailable', readAt, daysRemaining: 2, phase: 'warning' });
    expect(row.consecutive_failures).toBe(0);
    expect(add).not.toHaveBeenCalled();
    expect(await incidents()).toHaveLength(0);
  });

  it('says nothing about a domain that was never read', async () => {
    for (const reason of ['unavailable', 'not_found', 'not_published'] as const) {
      answer = failed(reason);
      const monitor = await createDomain(`${reason.replace('_', '-')}.com`);
      await nextRun();
      expect((await status(monitor.id)).status).toBe('unknown');
    }
    expect(add).not.toHaveBeenCalled();
    expect(await incidents()).toHaveLength(0);
  });

  it('follows a manual date where none is published', async () => {
    answer = failed('not_published');
    const date = inDays(5).toISOString().slice(0, 10);
    const monitor = await createDomain('google.de', { manualExpiresAt: date });
    await nextRun();

    expect((await status(monitor.id)).detail).toMatchObject({ source: 'manual', readAt: null, lookup: 'not_published' });
    expect(changes()).toEqual(['expiring:critical']);
  });

  it('does not fall back to a manual date when a registry that gave one stops answering', async () => {
    const monitor = await createDomain('google.com', { manualExpiresAt: inDays(1).toISOString().slice(0, 10) });
    await nextRun();
    answer = failed('unavailable');
    await nextRun();

    expect((await status(monitor.id)).detail).toMatchObject({ source: 'rdap' });
    expect(add).not.toHaveBeenCalled();
  });

  it('asks once for monitors on the same domain and reuses a fresh answer', async () => {
    const first = await createDomain();
    const second = await createDomain();
    await service.runAllDueChecks();
    expect(lookup).toHaveBeenCalledTimes(1);

    await db.updateTable('monitor_status').set({ last_checked_at: null }).execute();
    await service.runAllDueChecks();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect((await status(first.id)).status).toBe('up');
    expect((await status(second.id)).status).toBe('up');
  });

  it('waits longer after each failed lookup', async () => {
    await createDomain();
    answer = failed('unavailable');
    const wait = async () => {
      const row = await db.selectFrom('domain_expiry_lookups').selectAll().executeTakeFirstOrThrow();
      return Math.round((row.next_attempt_at.getTime() - row.attempted_at!.getTime()) / 3600_000);
    };
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      await nextRun();
      waits.push(await wait());
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 24, 24]);
  });

  it('leaves a lookup another worker is making', async () => {
    const monitor = await createDomain();
    await db
      .insertInto('domain_expiry_lookups')
      .values({ domain: 'google.com', next_attempt_at: new Date(0), claimed_until: inDays(1) })
      .execute();
    await service.runAllDueChecks();

    expect(lookup).not.toHaveBeenCalled();
    expect((await status(monitor.id)).last_checked_at).toBeNull();
  });

  it('keeps an announcement the queue refused and sends it on a later run', async () => {
    const monitor = await createDomain();
    answer = found(inDays(5));
    add.mockRejectedValueOnce(new Error('redis down'));
    await service.runAllDueChecks();
    expect((await status(monitor.id)).expiry_notice).not.toBeNull();

    // Restarted: a new service, after the claim ran out.
    await db
      .updateTable('monitor_status')
      .set({ expiry_notice: JSON.stringify({ ...((await status(monitor.id)).expiry_notice as object), claimedUntil: new Date(0) }) })
      .execute();
    add.mockClear();
    await new MonitorService(db, client).runAllDueChecks();

    expect(changes()).toEqual(['expiring:critical']);
    expect(add.mock.calls[0][2]?.jobKey).toMatch(/^domain-expiry-/);
    expect((await status(monitor.id)).expiry_notice).toBeNull();
    expect(await incidents()).toHaveLength(1);
  });

  it('runs at most a few domain lookups per pass', async () => {
    for (let i = 0; i < 7; i++) await createDomain(`google${i}.com`);
    await service.runAllDueChecks();
    expect(lookup).toHaveBeenCalledTimes(5);
    await service.runAllDueChecks();
    expect(lookup).toHaveBeenCalledTimes(7);
  });

  it('resolves the on-call alert when a paged monitor is deleted', async () => {
    const monitor = await createDomain();
    answer = found(inDays(5));
    await nextRun();
    add.mockClear();

    await service.deleteMonitor(monitor.id, ctx.organization.id);

    expect(changes()).toEqual(['silent:ok']);
    expect((await incidents())[0].status).toBe('resolved');
  });

  it('announces again after a pause and resume', async () => {
    const monitor = await createDomain();
    answer = found(inDays(5));
    await nextRun();
    await service.updateMonitor(monitor.id, ctx.organization.id, { enabled: false });
    await service.updateMonitor(monitor.id, ctx.organization.id, { enabled: true });
    await nextRun();

    expect(changes()).toEqual(['expiring:critical', 'expiring:critical']);
    expect((await incidents()).map((i) => i.status).sort()).toEqual(['open', 'resolved']);
  });

  it('starts over when the domain changes', async () => {
    const monitor = await createDomain();
    answer = found(inDays(5));
    await nextRun();
    add.mockClear();

    await service.updateMonitor(monitor.id, ctx.organization.id, { target: 'google.it' });

    expect(changes()).toEqual(['silent:ok']);
    expect((await incidents())[0].status).toBe('resolved');
    expect(await status(monitor.id)).toMatchObject({ status: 'unknown', detail: null, expiry_state: null, incident_id: null });
  });

  it('shows no fault and no uptime on the public status page, also once expired', async () => {
    await createDomain();
    answer = found(inDays(-3));
    await nextRun();

    const page = await service.getPublicStatus(ctx.project.slug, ctx.project.id);
    expect(page?.overallStatus).toBe('operational');
    expect(page?.monitors).toEqual([expect.objectContaining({ status: 'up', hasUptime: false, uptimeHistory: [] })]);
  });
});
