import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../database/index.js';
import { MonitorService } from '../../../../modules/monitoring/service.js';
import { flushExpiryNotices, runDomainCheck } from '../../../../modules/monitoring/domain-expiry/check.js';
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
  await service.runDueDomainChecks();
}

const status = (id: string) =>
  db.selectFrom('monitor_status').selectAll().where('monitor_id', '=', id).executeTakeFirstOrThrow();
const incidents = () =>
  db.selectFrom('incidents').selectAll().where('organization_id', '=', ctx.organization.id).execute();
const changes = () =>
  add.mock.calls.map(([, job]) => `${job.domainExpiry!.kind}:${job.domainExpiry!.phase}`);

const publicPage = () => service.getPublicStatus(ctx.project.slug, ctx.project.id);

describe('domain expiry check', () => {
  it('records the date and stays quiet while it is far, without check results or uptime', async () => {
    const monitor = await createDomain();
    await service.runDueDomainChecks();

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
    expect((await status(monitor.id)).status).toBe('down');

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
    await Promise.all([service.runDueDomainChecks(), other.runDueDomainChecks()]);

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(changes()).toEqual(['expiring:critical']);
    expect(await incidents()).toHaveLength(1);
  });

  it('never opens or announces on an unreachable registry, and keeps the last date', async () => {
    const monitor = await createDomain();
    answer = found(inDays(9));
    await nextRun();
    add.mockClear();

    // The stored date is by now inside the critical window, but the read is too old to act on.
    const readAt = inDays(-5);
    await db
      .updateTable('domain_expiry_lookups')
      .set({ expires_at: inDays(2), read_at: readAt })
      .execute();
    answer = failed('unavailable');
    await nextRun();

    const row = await status(monitor.id);
    expect(row.status).toBe('unknown');
    expect(row.detail).toMatchObject({ lookup: 'unavailable', readAt: readAt.toISOString(), daysRemaining: 2, phase: 'warning' });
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
    // The last answer is "not published" for all three: each asks for its date once, no phase is announced.
    expect(changes()).toEqual(Array(3).fill('needs_date:ok'));
    expect(new Set(add.mock.calls.map(([, job]) => job.monitorId)).size).toBe(3);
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
    await service.runDueDomainChecks();
    expect(lookup).toHaveBeenCalledTimes(1);

    await db.updateTable('monitor_status').set({ last_checked_at: null }).execute();
    await service.runDueDomainChecks();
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
    await service.runDueDomainChecks();

    expect(lookup).not.toHaveBeenCalled();
    expect((await status(monitor.id)).last_checked_at).toBeNull();
  });

  it('keeps an announcement the queue refused and sends it on a later run', async () => {
    const monitor = await createDomain();
    answer = found(inDays(5));
    add.mockRejectedValueOnce(new Error('redis down'));
    await service.runDueDomainChecks();
    expect((await status(monitor.id)).expiry_notice).not.toBeNull();

    // Restarted: a new service, after the claim ran out.
    await db
      .updateTable('monitor_status')
      .set({
        expiry_notice: JSON.stringify(
          ((await status(monitor.id)).expiry_notice as object[]).map((n) => ({ ...n, claimedUntil: new Date(0) }))
        ),
      })
      .execute();
    add.mockClear();
    await new MonitorService(db, client).runDueDomainChecks();

    expect(changes()).toEqual(['expiring:critical']);
    expect(add.mock.calls[0][2]?.jobKey).toMatch(/^domain-expiry-/);
    expect((await status(monitor.id)).expiry_notice).toBeNull();
    expect(await incidents()).toHaveLength(1);
  });

  it('runs the waiting domain lookups apart from the other checks', async () => {
    for (let i = 0; i < 7; i++) await createDomain(`google${i}.com`);
    await service.runAllDueChecks();
    expect(lookup).not.toHaveBeenCalled();
    await service.runDueDomainChecks();
    expect(lookup).toHaveBeenCalledTimes(7);
  });

  it('keeps probing while a registry hangs, and does not start a second domain run', async () => {
    await createDomain();
    const beat = await service.createMonitor({
      organizationId: ctx.organization.id,
      projectId: ctx.project.id,
      name: 'beat',
      type: 'heartbeat',
    });
    let release!: (value: ExpiryLookup) => void;
    lookup.mockImplementationOnce(() => new Promise<ExpiryLookup>((resolve) => (release = resolve)));
    const hanging = service.runDueDomainChecks();
    await vi.waitFor(() => expect(lookup).toHaveBeenCalled());

    await service.runAllDueChecks();
    await service.runDueDomainChecks();

    expect((await status(beat.id)).last_checked_at).not.toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
    release(found(inDays(100)));
    await hanging;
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

  it.each([5, -1])('resolves the on-call alert when paused with %s days left', async (days) => {
    const monitor = await createDomain();
    answer = found(inDays(days));
    await nextRun();
    add.mockClear();

    await service.updateMonitor(monitor.id, ctx.organization.id, { enabled: false });
    expect(changes()).toEqual(['silent:ok']);
    expect(add.mock.calls[0][1].domainExpiry!.previousPhase).toBe(days > 0 ? 'critical' : 'expired');

    // Nothing is left to resolve on a later retarget or delete.
    await service.updateMonitor(monitor.id, ctx.organization.id, { target: 'google.it' });
    await service.deleteMonitor(monitor.id, ctx.organization.id);
    expect(changes()).toEqual(['silent:ok']);
  });

  it('announces a renewal that happened during a pause, checking at once on resume', async () => {
    const monitor = await createDomain();
    answer = found(inDays(5));
    await nextRun();
    await service.updateMonitor(monitor.id, ctx.organization.id, { enabled: false });
    add.mockClear();

    answer = found(inDays(370));
    await service.updateMonitor(monitor.id, ctx.organization.id, { enabled: true });
    expect((await status(monitor.id)).last_checked_at).toBeNull();
    await db.updateTable('domain_expiry_lookups').set({ next_attempt_at: new Date(0) }).execute();
    await service.runDueDomainChecks();

    expect(changes()).toEqual(['renewed:ok']);
  });

  it('keeps a renewal and a later notice that are both still waiting, in order', async () => {
    const monitor = await createDomain();
    const sent = () => changes();
    answer = found(inDays(5));
    await nextRun();
    add.mockClear();
    add.mockRejectedValue(new Error('redis down'));
    answer = found(inDays(370));
    await nextRun();
    answer = found(inDays(20));
    await nextRun();
    expect((await status(monitor.id)).expiry_notice).toHaveLength(2);

    add.mockReset();
    add.mockResolvedValue(undefined as never);
    await flushExpiryNotices(db, new Date(Date.now() + 600_000));

    expect(sent()).toEqual(['renewed:ok', 'expiring:warning']);
    expect((await status(monitor.id)).expiry_notice).toBeNull();
    expect((await incidents()).map((i) => i.status)).toEqual(['resolved']);
  });

  it('asks the owner for a date once when the registry publishes none', async () => {
    answer = failed('not_published');
    const monitor = await createDomain('google.pl');
    await nextRun();
    await nextRun();

    expect(changes()).toEqual(['needs_date:ok']);
    expect((await status(monitor.id)).detail).toMatchObject({ lookup: 'not_published', dateRequested: true });
    expect(await incidents()).toHaveLength(0);
  });

  it('announces again after a pause and resume', async () => {
    const monitor = await createDomain();
    answer = found(inDays(5));
    await nextRun();
    await service.updateMonitor(monitor.id, ctx.organization.id, { enabled: false });
    await service.updateMonitor(monitor.id, ctx.organization.id, { enabled: true });
    await nextRun();

    expect(changes()).toEqual(['expiring:critical', 'silent:ok', 'expiring:critical']);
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

  it.each([
    ['warning', 20, 'up', 'operational'],
    ['critical', 5, 'up', 'operational'],
    ['expired', -3, 'down', 'outage'],
  ])('at the %s phase the public component and banner read right, without uptime', async (_p, days, component, banner) => {
    await createDomain();
    answer = found(inDays(days));
    await nextRun();

    const page = await publicPage();
    expect(page?.monitors).toEqual([
      expect.objectContaining({ status: component, hasUptime: false, uptimeHistory: [] }),
    ]);
    expect(page?.overallStatus).toBe(banner);
    expect(await db.selectFrom('monitor_results').selectAll().execute()).toHaveLength(0);
  });

  it('degrades the banner when one of several components is an expired domain', async () => {
    await createDomain('google.com');
    answer = found(inDays(200));
    await nextRun();
    answer = found(inDays(-3));
    const second = await createDomain('google.it');
    await service.runDueDomainChecks();

    expect((await status(second.id)).status).toBe('down');
    expect((await publicPage())?.overallStatus).toBe('degraded');
  });
});

describe('domain expiry while the registry does not answer', () => {
  const START = new Date('2026-03-01T12:00:00Z');
  const after = (days: number) => new Date(START.getTime() + days * DAY);

  /** A monitor whose registry was read at START, with `left` days to go then. */
  async function readOnce(left: number) {
    const monitor = await createDomain();
    answer = found(after(left));
    await check(monitor.id, 0);
    add.mockClear();
    return monitor;
  }

  async function check(id: string, day: number) {
    const monitor = (await service.getMonitor(id, ctx.organization.id))!;
    await runDomainCheck(db, client, monitor, after(day));
  }

  const lastJob = () => add.mock.calls.at(-1)![1].domainExpiry!;

  it('still opens the incident at 7 days from a 2 day old read, and says when it was read', async () => {
    const monitor = await readOnce(8);
    answer = failed('unavailable');
    await check(monitor.id, 2);
    await check(monitor.id, 2.6);

    expect(changes()).toEqual(['expiring:critical']);
    expect(lastJob()).toMatchObject({ lastReadAt: START.toISOString(), registry: 'unavailable' });
    const [incident] = await incidents();
    expect(incident.status).toBe('open');
    expect(incident.description).toContain('last read on 2026-03-01');
    expect((await status(monitor.id)).status).toBe('up');
  });

  it('still announces the expiry from a 2 day old read', async () => {
    const monitor = await readOnce(1);
    answer = failed('unavailable');
    await check(monitor.id, 2);

    expect(changes()).toEqual(['expired:expired']);
    expect(lastJob().lastReadAt).toBe(START.toISOString());
    expect((await incidents())[0].severity).toBe('critical');
    expect((await status(monitor.id)).status).toBe('down');
  });

  it.each([
    ['the 7 day step', 11],
    ['the expiry', 4],
  ])('changes nothing across %s when the read is 5 days old', async (_name, left) => {
    const monitor = await readOnce(left);
    const before = (await status(monitor.id)).expiry_state;
    const open = (await incidents()).length;
    answer = failed('unavailable');
    await check(monitor.id, 5);

    expect((await status(monitor.id)).status).toBe('unknown');
    expect((await status(monitor.id)).expiry_state).toEqual(before);
    expect(add).not.toHaveBeenCalled();
    expect(await incidents()).toHaveLength(open);
  });

  it('closes the incident and says so once when a renewal is seen after a notice from a stored date', async () => {
    const monitor = await readOnce(8);
    answer = failed('unavailable');
    await check(monitor.id, 2);

    answer = found(after(373));
    await check(monitor.id, 3);
    await check(monitor.id, 4);

    expect(changes()).toEqual(['expiring:critical', 'renewed:ok']);
    expect(lastJob().lastReadAt).toBeNull();
    expect((await incidents()).map((i) => i.status)).toEqual(['resolved']);
  });

  it('does not repeat a stored date notice when the registry comes back with the same date', async () => {
    const monitor = await readOnce(1);
    answer = failed('unavailable');
    await check(monitor.id, 2);
    answer = found(after(1));
    await check(monitor.id, 3);

    expect(changes()).toEqual(['expired:expired']);
  });

  it('keeps an expired domain down until a renewal is read, however long the registry is silent', async () => {
    const monitor = await readOnce(1);
    answer = found(after(1));
    await check(monitor.id, 2);
    answer = failed('unavailable');
    await check(monitor.id, 20);

    expect(await status(monitor.id)).toMatchObject({ status: 'down', last_error_code: 'domain_expired' });
    expect((await publicPage())?.monitors[0].status).toBe('down');

    answer = found(after(400));
    await check(monitor.id, 21);
    expect((await status(monitor.id)).status).toBe('up');
  });

  it('takes "not found" after the last known date as the expiry, however old the read', async () => {
    const monitor = await readOnce(10);
    answer = failed('not_found');
    await check(monitor.id, 30);

    expect(changes()).toEqual(['expired:expired']);
    expect(lastJob()).toMatchObject({ registry: 'not_found', lastReadAt: START.toISOString() });
    expect((await status(monitor.id)).status).toBe('down');
  });

  it('changes nothing on "not found" before that date, also with a fresh read', async () => {
    const monitor = await readOnce(8);
    answer = failed('not_found');
    await check(monitor.id, 2);

    expect((await status(monitor.id)).status).toBe('unknown');
    expect(add).not.toHaveBeenCalled();
    expect(await incidents()).toHaveLength(0);
  });

  it('follows a manual date however long ago anything was read', async () => {
    answer = failed('not_published');
    const monitor = await createDomain('google.de', { manualExpiresAt: '2026-04-30' });
    await check(monitor.id, 0);
    await check(monitor.id, 40);
    await check(monitor.id, 55);
    await check(monitor.id, 70);

    expect(changes()).toEqual(['expiring:warning', 'expiring:critical', 'expired:expired']);
    expect(lastJob().lastReadAt).toBeNull();
  });
});
