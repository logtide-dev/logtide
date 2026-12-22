import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import { sql } from 'kysely';

const { add, smtp } = vi.hoisted(() => ({ add: vi.fn(), smtp: { on: true } }));
vi.mock('../../../../queue/connection.js', () => ({
  createQueue: vi.fn((name: string) => ({ add: (job: string, data: unknown, opts: unknown) => add(name, job, data, opts) })),
  getConnection: () => null,
}));
vi.mock('../../../../config/index.js', async (orig) => ({
  ...((await orig()) as object),
  isSmtpConfigured: () => smtp.on,
}));

import { db } from '../../../../database/index.js';
import { SigmaDetectionEngine } from '../../../../modules/sigma/detection-engine.js';
import { incidentsService } from '../../../../modules/incidents/service.js';
import { flushNotices } from '../../../../modules/siem/grouping/notify.js';
import { recoverPending } from '../../../../modules/siem/grouping/recover.js';
import { mergeIncidents } from '../../../../modules/siem/incident-actions.js';
import { processSigmaDetection } from '../../../../queue/jobs/sigma-detection.js';
import { detectionsOf, HOUR, incidentsOf, invariants, MINUTE, quietConsole, setup, times, type Rule, type Setup } from './helpers.js';

const IP = '81.2.69.160';

/** Runs the Sigma job on one log per hit, with the engine answering `rule` for it. */
async function run(s: Setup, hits: { rule: Rule; ip?: string }[], job: Record<string, unknown> = {}, ids = hits.map(() => crypto.randomUUID())) {
  vi.spyOn(SigmaDetectionEngine, 'evaluateBatch').mockResolvedValueOnce(
    new Map(
      hits.map(({ rule }, i) => [
        i,
        { matched: true, matchedRules: [{ sigmaRuleId: rule.id, ruleTitle: rule.title!, ruleLevel: rule.level!, matchedAt: new Date() }] },
      ])
    )
  );
  await processSigmaDetection({
    ...job,
    data: {
      logs: hits.map(({ ip }, i) => ({ id: ids[i], message: 'x', level: 'error', service: 'api', metadata: ip ? { client_ip: ip } : {}, time: new Date() })),
      organizationId: s.orgId,
      projectId: s.projectId,
      ...(job.data as object),
    },
  });
}

const sent = (queue: string) => add.mock.calls.filter(([name]) => name === queue).map(([, job, data]) => ({ job, ...(data as any) }));
const incidentNotices = () => sent('incident-notifications');
const ruleNotices = () => sent('alert-notifications');

describe('notices', () => {
  beforeEach(() => {
    quietConsole();
    smtp.on = true;
    add.mockReset().mockResolvedValue({});
  });
  afterEach(() => vi.restoreAllMocks());

  it('one notice on opening, none for the rule that uses the default destinations', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    await run(s, times(20, () => ({ rule, ip: IP })));
    await run(s, times(20, () => ({ rule, ip: IP })));
    const [incident] = await incidentsOf(s.orgId);
    expect(incidentNotices()).toEqual([expect.objectContaining({ job: 'new-incident', incidentId: incident.id, severity: 'critical' })]);
    expect(ruleNotices()).toEqual([]);
    expect(incident).toMatchObject({ pending_notice: null, notified_at: expect.any(Date) });
  });

  it('500 addresses, one notice', async () => {
    const s = await setup();
    const rule = await s.rule('high');
    for (let b = 0; b < 5; b++) await run(s, times(100, (i) => ({ rule, ip: `81.2.${b}.${i}` })));
    expect(incidentNotices()).toHaveLength(1);
    expect(ruleNotices()).toEqual([]);
    expect(await invariants(s.orgId, 500)).toEqual([]);
  });

  it('a rule with its own destinations is still told', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    const channel = await db
      .insertInto('notification_channels')
      .values({ organization_id: s.orgId, name: 'mine', type: 'email', enabled: true, config: JSON.stringify({ recipients: ['a@example.com'] }) as never })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('sigma_rule_channels').values({ sigma_rule_id: rule.id, channel_id: channel.id }).execute();
    await run(s, [{ rule, ip: IP }]);
    expect(incidentNotices()).toHaveLength(1);
    expect(ruleNotices()).toHaveLength(1);
  });

  it('a rule below the threshold is told as before, once per cooldown in any worker', async () => {
    const s = await setup();
    const rule = await s.rule('medium');
    await run(s, [{ rule, ip: IP }]);
    await Promise.all([run(s, [{ rule, ip: IP }]), run(s, [{ rule, ip: IP }])]);
    expect(ruleNotices()).toHaveLength(1);
    // Another process has no memory of it, only the database does.
    await db.updateTable('sigma_rules').set({ last_notified_at: new Date(Date.now() - 6 * MINUTE) }).where('id', '=', rule.id).execute();
    await run(s, [{ rule, ip: IP }]);
    expect(ruleNotices()).toHaveLength(2);
  });

  it('when incident notices reach nobody the rule speaks', async () => {
    const s = await setup();
    smtp.on = false;
    const channel = await db
      .insertInto('notification_channels')
      .values({ organization_id: s.orgId, name: 'sigma only', type: 'email', enabled: true, config: JSON.stringify({ recipients: ['a@example.com'] }) as never })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('organization_default_channels').values({ organization_id: s.orgId, channel_id: channel.id, event_type: 'sigma' }).execute();
    await run(s, [{ rule: await s.rule('critical'), ip: IP }]);
    expect(ruleNotices()).toHaveLength(1);
  });

  it('a quiet rule and a muted one notify nobody, also with their own destinations', async () => {
    const s = await setup();
    const [quiet, muted] = [await s.rule('critical'), await s.rule('critical')];
    await db.updateTable('sigma_rules').set({ quiet_until: new Date(Date.now() + HOUR) }).where('id', '=', quiet.id).execute();
    await run(s, [{ rule: quiet, ip: IP }]);
    expect(add).not.toHaveBeenCalled();

    await run(s, [{ rule: muted, ip: IP }]);
    const [incident] = await incidentsOf(s.orgId);
    await incidentsService.update(incident.id, s.orgId, { status: 'false_positive' }, s.user.id);
    add.mockClear();
    await run(s, times(5, () => ({ rule: muted, ip: IP })));
    expect(add).not.toHaveBeenCalled();
    expect(await invariants(s.orgId, 7)).toEqual([]);
  });

  it('tells when the severity rises and when a new critical or high rule joins', async () => {
    const s = await setup();
    const rules = [await s.rule('high', 'A'), await s.rule('critical', 'B'), await s.rule('high', 'C'), await s.rule('low', 'D')];
    await run(s, times(3, () => ({ rule: rules[0], ip: IP })));
    await run(s, [{ rule: rules[1], ip: IP }]);
    const updates = () => incidentNotices().filter((n) => n.kind === 'updated');
    expect(updates().map((n) => n.description)).toEqual(['Severity rose from high to critical. New in this incident: B.']);
    await run(s, [{ rule: rules[1], ip: IP }, { rule: rules[3], ip: IP }]);
    expect(updates()).toHaveLength(1);

    // A new rule soon after a notice waits a little, then goes out by itself.
    await run(s, [{ rule: rules[2], ip: IP }]);
    expect(updates()).toHaveLength(1);
    await recoverPending(new Date(Date.now() + 6 * MINUTE));
    expect(updates().map((n) => n.description)[1]).toBe('New in this incident: C.');
    await recoverPending(new Date(Date.now() + 20 * MINUTE));
    expect(updates()).toHaveLength(2);
  });

  it('above ten incidents in an hour, one summary', async () => {
    const s = await setup();
    // A rule for each: one rule with many addresses would be a campaign.
    for (let i = 1; i <= 30; i++) await run(s, [{ rule: await s.rule('critical'), ip: `10.0.0.${i}` }]);
    const byJob = (job: string) => incidentNotices().filter((n) => n.job === job);
    expect(byJob('new-incident')).toHaveLength(10);
    expect(byJob('incident-summary')).toHaveLength(1);
    expect(ruleNotices()).toEqual([]);

    // The others are told by the next summary, none is forgotten.
    await flushNotices(s.orgId, new Date(Date.now() + 11 * MINUTE));
    const last = byJob('incident-summary')[1];
    expect(last).toMatchObject({ kind: 'summary', incidentId: null, title: '30 security incidents in the last hour' });
    expect(last.incidents).toHaveLength(10);
    expect(last.description).toContain('19 incidents');
    expect((await incidentsOf(s.orgId)).filter((i) => i.pending_notice)).toEqual([]);
  });

  it('incidents of one job at once: ten notices and a summary', async () => {
    const s = await setup();
    const rules = await Promise.all(times(25, () => s.rule('high')));
    await run(s, times(25 * 3, (i) => ({ rule: rules[Math.floor(i / 3)], ip: `10.0.0.${Math.floor(i / 3)}` })));
    expect(await incidentsOf(s.orgId)).toHaveLength(25);
    expect(incidentNotices().map((n) => n.job).filter((j) => j === 'new-incident')).toHaveLength(10);
    expect(incidentNotices().find((n) => n.kind === 'summary')).toMatchObject({ severity: 'high' });
  });

  it('a critical incident is told before a thousand mild ones that wait', async () => {
    const s = await setup();
    await sql`INSERT INTO incidents (organization_id, title, severity, status, source, created_at, pending_notice)
      SELECT ${s.orgId}::uuid, 'noise ' || i, 'medium', 'open', 'sigma', now() - interval '20 minutes',
        jsonb_build_object('id', gen_random_uuid(), 'kind', 'opened', 'held', true) FROM generate_series(1, 1500) i`.execute(db);
    // Ten were already told in this hour: everything else goes in a summary.
    await sql`INSERT INTO incidents (organization_id, title, severity, status, source, notified_at)
      SELECT ${s.orgId}::uuid, 'told ' || i, 'medium', 'open', 'sigma', now() FROM generate_series(1, 10) i`.execute(db);
    await db.updateTable('organizations').set({ siem_summary_at: new Date(Date.now() - 15 * MINUTE) }).where('id', '=', s.orgId).execute();
    await run(s, [{ rule: await s.rule('critical'), ip: IP }]);
    const [summary] = incidentNotices();
    expect(summary).toMatchObject({ kind: 'summary', severity: 'critical' });
    expect(summary.incidents[0]).toMatchObject({ severity: 'critical', title: `Suspicious activity from ${IP}` });
  });

  it('a campaign that grows tenfold is told once more, and once a day while it grows', async () => {
    const s = await setup();
    const rule = await s.rule('high');
    const wave = (from: number, n: number) => run(s, times(n, (i) => ({ rule, ip: `81.2.${(from + i) >> 8}.${(from + i) & 255}` })));
    const updates = () => incidentNotices().filter((n) => n.kind === 'updated').map((n) => n.description);
    await wave(0, 10);
    await wave(10, 80);
    expect(updates()).toEqual([]);
    await wave(90, 20);
    await wave(110, 200);
    // Soon after the first notice it waits, and says the size it has when it goes out.
    await flushNotices(s.orgId, new Date(Date.now() + 6 * MINUTE));
    expect(updates()).toEqual(['It grew from 10 to 310 detections.']);
    await wave(310, 100);
    expect(updates()).toHaveLength(1);
    await db.updateTable('incidents').set({ notified_at: new Date(Date.now() - 25 * HOUR) }).where('organization_id', '=', s.orgId).execute();
    await wave(410, 1);
    expect(updates()[1]).toBe('It grew from 310 to 411 detections.');
    await wave(411, 1);
    expect(updates()).toHaveLength(2);
    expect(await invariants(s.orgId, 412)).toEqual([]);
  });

  it('a merge keeps the notice that was still waiting', async () => {
    const waiting = { id: crypto.randomUUID(), kind: 'opened' as const };
    const two = async (firstTold: boolean) => {
      const s = await setup();
      const [medium, critical] = [await s.rule('medium'), await s.rule('critical')];
      await run(s, times(5, () => ({ rule: medium, ip: IP })));
      await run(s, [{ rule: critical, ip: '93.184.216.34' }]);
      const [older, newer] = await incidentsOf(s.orgId);
      await db.updateTable('incidents').set({ pending_notice: JSON.stringify(waiting), notified_at: null }).where('id', '=', newer.id).execute();
      if (!firstTold) await db.updateTable('incidents').set({ notified_at: null }).where('id', '=', older.id).execute();
      add.mockClear();
      await mergeIncidents(s.orgId, [older.id, newer.id], { userId: s.user.id });
      await flushNotices(s.orgId);
      return { older, newer };
    };
    const told = await two(true);
    expect(incidentNotices()).toEqual([
      expect.objectContaining({
        job: 'updated-incident', incidentId: told.older.id, severity: 'critical',
        description: `Severity rose from medium to critical. New in this incident: ${told.newer.title}.`,
      }),
    ]);
    const untold = await two(false);
    expect(incidentNotices()).toEqual([expect.objectContaining({ job: 'new-incident', incidentId: untold.older.id, severity: 'critical' })]);
  });

  it('a merge with only the growth of a campaign waiting tells it, and silences nobody', async () => {
    const s = await setup();
    const [one, many] = [await s.rule('critical'), await s.rule('critical')];
    await run(s, [{ rule: one, ip: IP }]);
    await run(s, times(6, (i) => ({ rule: many, ip: `93.184.216.${i}` })));
    await run(s, times(100, (i) => ({ rule: many, ip: `93.184.7.${i}` })));
    const [older, campaign] = await incidentsOf(s.orgId);
    expect(campaign.pending_notice).toMatchObject({ rules: [], grownFrom: 6 });
    await mergeIncidents(s.orgId, [older.id, campaign.id], { userId: s.user.id });
    expect((await incidentsOf(s.orgId))[0].pending_notice).toMatchObject({ kind: 'updated', grownFrom: 1 });
    add.mockClear();
    await run(s, [{ rule: await s.rule('critical'), ip: '93.184.8.1' }]);
    expect(incidentNotices()).toEqual([expect.objectContaining({ job: 'new-incident' })]);
    await flushNotices(s.orgId, new Date(Date.now() + 10 * MINUTE));
    expect(incidentNotices()[1]).toMatchObject({ job: 'updated-incident', description: 'It grew from 1 to 107 detections.' });
  });

  it('a merge without news leaves no notice', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    await run(s, [{ rule, ip: IP }]);
    await run(s, [{ rule, ip: '93.184.216.34' }]);
    const [older, newer] = await incidentsOf(s.orgId);
    await db.updateTable('incidents').set({ pending_notice: JSON.stringify({ id: crypto.randomUUID(), kind: 'updated', rules: [] }) })
      .where('id', '=', newer.id).execute();
    await mergeIncidents(s.orgId, [older.id, newer.id], { userId: s.user.id });
    const left = await sql<{ n: number }>`SELECT count(*)::int AS n FROM incidents WHERE organization_id = ${s.orgId} AND pending_notice IS NOT NULL`.execute(db);
    expect(left.rows[0].n).toBe(0);
  });

  it.each(['null', '"text"', '[]', '{}', '{"id":"x","kind":"other"}', '{"id":"x","kind":"updated","rules":"no"}', '{"id":"x","kind":"updated","grownFrom":null}'])(
    'a broken notice (%s) is dropped and the others go out',
    async (broken) => {
      const s = await setup();
      const rule = await s.rule('critical');
      await run(s, [{ rule, ip: IP }]);
      const [{ id }] = await incidentsOf(s.orgId);
      await sql`UPDATE incidents SET pending_notice = ${broken}::jsonb WHERE id = ${id}`.execute(db);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      add.mockClear();
      await run(s, [{ rule, ip: '93.184.216.34' }]);
      expect(incidentNotices()).toEqual([expect.objectContaining({ job: 'new-incident' })]);
      expect(log.mock.calls.map(([text]) => text)).toEqual([expect.stringContaining(id)]);
      const left = await sql<{ n: number }>`SELECT count(*)::int AS n FROM incidents WHERE organization_id = ${s.orgId} AND pending_notice IS NOT NULL`.execute(db);
      expect(left.rows[0].n).toBe(0);
    }
  );

  it('a notice that cannot be queued is sent later, once', async () => {
    const s = await setup();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    add.mockRejectedValueOnce(new Error('redis down'));
    await run(s, [{ rule: await s.rule('critical'), ip: IP }]);
    expect((await incidentsOf(s.orgId))[0]).toMatchObject({ notified_at: null, pending_notice: { kind: 'opened' } });
    add.mockClear();
    await recoverPending();
    await recoverPending();
    expect(incidentNotices()).toHaveLength(1);
  });
});

describe('the Sigma job and its detections', () => {
  beforeEach(() => {
    quietConsole();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    add.mockReset().mockResolvedValue({});
  });
  afterEach(() => vi.restoreAllMocks());

  it('run twice, stores and counts once', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    const job = { id: '7', timestamp: new Date() };
    const ids = times(5, () => crypto.randomUUID());
    const hits = ids.map(() => ({ rule, ip: IP }));
    await run(s, hits, job, ids);
    await run(s, hits, job, ids);
    await Promise.all([run(s, hits, job, ids), run(s, hits, job, ids)]);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([5]);
    expect(await invariants(s.orgId, 5)).toEqual([]);
  });

  it('comes back later when the detections cannot be stored', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    const ids = [crypto.randomUUID()];
    const queuedAt = new Date();
    vi.spyOn(db, 'transaction').mockImplementationOnce(() => { throw new Error('database is starting up'); });
    await run(s, [{ rule, ip: IP }], { id: '8', timestamp: queuedAt }, ids);
    expect(await detectionsOf(s.orgId)).toEqual([]);
    const [again] = sent('sigma-detection');
    expect(again.retry).toEqual({ jobId: '8', queuedAt: queuedAt.toISOString(), count: 1 });
    expect(add.mock.calls[0][3]).toEqual({ delay: 60_000 });

    await run(s, [{ rule, ip: IP }], { id: '99', timestamp: new Date(), data: { retry: again.retry } }, ids);
    expect(await invariants(s.orgId, 1)).toEqual([]);
  });

  it('grouping trouble leaves the detections pending and the rule notified', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    const original = db.selectFrom.bind(db);
    const spy = vi.spyOn(db, 'selectFrom').mockImplementation(((table: string) => {
      if (table === 'incident_grouping_keys') throw new Error('no');
      return original(table as never);
    }) as never);
    await run(s, [{ rule, ip: IP }]);
    spy.mockRestore();
    expect((await detectionsOf(s.orgId)).map((d) => d.grouping_state)).toEqual(['pending']);
    expect(ruleNotices()).toHaveLength(1);
    await recoverPending(new Date(Date.now() + 2 * MINUTE));
    expect(await invariants(s.orgId, 1)).toEqual([]);
  });
});
