import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { sql } from 'kysely';

const { add, slow } = vi.hoisted(() => ({ add: vi.fn(), slow: { on: false } }));
vi.mock('../../../../queue/connection.js', () => ({ createQueue: vi.fn(() => ({ add })), getConnection: () => null }));
// A database that takes its time over every stored detection of a key.
vi.mock('../../../../modules/siem/grouping/store.js', async (original) => {
  const store = await original<typeof import('../../../../modules/siem/grouping/store.js')>();
  const unplacedRows: typeof store.unplacedRows = (...args) =>
    store.unplacedRows(...args).$if(slow.on, (q) => q.where(sql<boolean>`pg_sleep(0.05) IS NOT NULL`)) as never;
  return { ...store, unplacedRows };
});

import { db } from '../../../../database/index.js';
import { groupDetections } from '../../../../modules/siem/grouping/group.js';
import { afterGrouping } from '../../../../modules/siem/grouping/after.js';
import { leftBacklogs, linkBacklog } from '../../../../modules/siem/grouping/backlog.js';
import { recoverPending } from '../../../../modules/siem/grouping/recover.js';
import { incidentsService } from '../../../../modules/incidents/service.js';
import { incidentsOf, invariants, quietConsole, record, setup, times, type Rule, type Setup } from './helpers.js';

const IP = '81.2.69.160';

/** What a noisy low rule leaves behind for one address. */
const noise = (s: Setup, rule: Rule, n: number, ip = IP) => sql`
  INSERT INTO detection_events (time, organization_id, project_id, sigma_rule_id, log_id, severity, rule_title, service, log_level, log_message,
    category, entities, primary_entity_type, primary_entity_value, grouping_state, grouping_key, log_time)
  SELECT now() - interval '3 hours' + i * interval '50 milliseconds', ${s.orgId}::uuid, ${s.projectId}::uuid, ${rule.id}::uuid, gen_random_uuid(), 'low', 'noise', 'nginx', 'info',
    'GET /robots.txt', 'security', ${JSON.stringify([{ type: 'ip', value: ip, isPublicIp: true }])}::jsonb, 'ip', ${ip}, 'apart', ${'ip:' + ip}, now()
  FROM generate_series(1, ${n}::int) i`.execute(db);

/** On every connection of the pool. */
const statementLimit = (ms: number) =>
  Promise.all(times(5, () => sql`SELECT set_config('statement_timeout', ${String(ms)}, false), pg_sleep(0.2)`.execute(db)));

const week = () => new Date(Date.now() - 7 * 86_400_000);

describe('one address with a noisy past', () => {
  beforeEach(() => {
    quietConsole();
    add.mockReset().mockResolvedValue({});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await statementLimit(60_000);
  });

  it('opens at once with a bounded part, tells people, then links the rest', async () => {
    const s = await setup();
    const low = await s.rule('low');
    await noise(s, low, 5_000);
    const outcome = await groupDetections(await record(s, [{ rule: await s.rule('critical'), ip: IP }]), s.orgId);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([1_000]);
    expect(outcome.backlog).toHaveLength(1);

    let atNotice = 0;
    add.mockImplementation(async () => { atNotice = (await incidentsOf(s.orgId))[0].detection_count; });
    await afterGrouping(s.orgId, outcome);
    expect(add).toHaveBeenCalledTimes(1);
    expect(atNotice).toBe(1_000);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([5_001]);
    expect(await leftBacklogs(week())).toEqual([]);
    expect(await invariants(s.orgId, 5_001)).toEqual([]);
  }, 60_000);

  it('what a stopped worker left is linked by the recovery, also after the incident was closed', async () => {
    const s = await setup();
    await noise(s, await s.rule('low'), 3_000);
    await groupDetections(await record(s, [{ rule: await s.rule('critical'), ip: IP }]), s.orgId);
    const [{ id }] = await incidentsOf(s.orgId);
    await incidentsService.update(id, s.orgId, { status: 'resolved' }, s.user.id);
    expect(await leftBacklogs(week())).toHaveLength(1);
    await recoverPending();
    expect((await incidentsOf(s.orgId)).map((i) => [i.status, i.detection_count])).toEqual([['resolved', 3_001]]);
    expect(await leftBacklogs(week())).toEqual([]);
    expect(await invariants(s.orgId, 3_001)).toEqual([]);
  }, 60_000);

  it('never swallows a new detection: the attacker who came back opens a new incident', async () => {
    const s = await setup();
    const [crit, high] = [await s.rule('critical'), await s.rule('high')];
    await noise(s, await s.rule('low'), 3_000);
    await groupDetections(await record(s, [{ rule: crit, ip: IP }]), s.orgId);
    const [{ id }] = await incidentsOf(s.orgId);
    await incidentsService.update(id, s.orgId, { status: 'resolved' }, s.user.id);
    // Two set apart, still short of the third, and one stored but not decided yet.
    for (let i = 0; i < 2; i++) await groupDetections(await record(s, [{ rule: high, ip: IP }]), s.orgId);
    const last = await record(s, [{ rule: high, ip: IP }]);
    await recoverPending();
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([3_001]);
    await afterGrouping(s.orgId, await groupDetections(last, s.orgId));
    expect((await incidentsOf(s.orgId)).map((i) => [i.status, i.detection_count])).toEqual([['resolved', 3_001], ['open', 3]]);
    expect(add).toHaveBeenCalledTimes(1);
    expect(await invariants(s.orgId, 3_004)).toEqual([]);
  }, 60_000);

  it('a critical stored meanwhile is told, not linked in silence', async () => {
    const s = await setup();
    const medium = await s.rule('medium');
    await noise(s, await s.rule('low'), 3_000);
    const first = await groupDetections(await record(s, times(5, () => ({ rule: medium, ip: IP }))), s.orgId);
    await afterGrouping(s.orgId, { ...first, backlog: [] });
    add.mockClear();
    const worse = await record(s, [{ rule: await s.rule('critical'), ip: IP }]);
    await linkBacklog(first.backlog[0], Date.now() + 30_000);
    expect((await incidentsOf(s.orgId)).map((i) => [i.severity, i.detection_count])).toEqual([['medium', 3_005]]);
    await afterGrouping(s.orgId, await groupDetections(worse, s.orgId));
    expect(add.mock.calls.map(([job, data]) => [job, data.severity])).toEqual([['updated-incident', 'critical']]);
    expect(await invariants(s.orgId, 3_006)).toEqual([]);
  }, 60_000);

  it('is announced with the severity of the old ones, however many are newer', async () => {
    const s = await setup();
    const [high, medium, low] = [await s.rule('high'), await s.rule('medium'), await s.rule('low')];
    await groupDetections(await record(s, times(2, () => ({ rule: high, ip: IP })), { ago: 4 * 3_600_000 }), s.orgId);
    await noise(s, low, 3_000);
    await afterGrouping(s.orgId, await groupDetections(await record(s, times(5, () => ({ rule: medium, ip: IP }))), s.orgId));
    expect((await incidentsOf(s.orgId)).map((i) => [i.severity, i.detection_count])).toEqual([['high', 3_007]]);
    expect(add.mock.calls.map(([job, data]) => [job, data.severity])).toEqual([['new-incident', 'high']]);
  }, 60_000);

  it('tells when old ones raise the severity after all, as when the database was too slow to look back', async () => {
    const s = await setup();
    const [high, medium] = [await s.rule('high'), await s.rule('medium')];
    await groupDetections(await record(s, times(2, () => ({ rule: high, ip: IP })), { ago: 4 * 3_600_000 }), s.orgId);
    await noise(s, await s.rule('low'), 2_000);
    const ids = await record(s, times(5, () => ({ rule: medium, ip: IP })));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    slow.on = true;
    await statementLimit(400);
    const outcome = await groupDetections(ids, s.orgId);
    slow.on = false;
    await statementLimit(60_000);
    await afterGrouping(s.orgId, outcome);
    expect(add.mock.calls.map(([job, data]) => [job, data.severity])).toEqual([['new-incident', 'medium'], ['updated-incident', 'high']]);
    expect(await invariants(s.orgId, 2_007)).toEqual([]);
  }, 60_000);

  it('new detections and two workers linking the same rest count everything once', async () => {
    const s = await setup();
    await noise(s, await s.rule('low'), 6_000);
    const rule = await s.rule('critical');
    const { backlog } = await groupDetections(await record(s, [{ rule, ip: IP }]), s.orgId);
    const until = Date.now() + 60_000;
    await Promise.all([
      linkBacklog(backlog[0], until),
      linkBacklog(backlog[0], until),
      ...times(5, async () => groupDetections(await record(s, times(20, () => ({ rule, ip: IP }))), s.orgId)),
    ]);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([6_101]);
    expect(await invariants(s.orgId, 6_101)).toEqual([]);
  }, 60_000);

  it('a campaign takes the old detections of its rule in the same way', async () => {
    const s = await setup();
    const rule = await s.rule('high');
    for (let i = 0; i < 3; i++) await noise(s, rule, 1_000, `93.184.216.${i}`);
    const outcome = await groupDetections(await record(s, times(5, (i) => ({ rule, ip: `81.2.69.${i}` }))), s.orgId);
    await afterGrouping(s.orgId, outcome);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([3_005]);
    expect(await invariants(s.orgId, 3_005)).toEqual([]);
  }, 60_000);

  it('a critical opens even when looking back is over the statement limit, and the rest follows later', async () => {
    const s = await setup();
    await noise(s, await s.rule('low'), 2_000);
    const [one, many] = [await s.rule('critical'), await s.rule('critical')];
    const ids = await record(s, [{ rule: one, ip: IP }, ...times(6, (i) => ({ rule: many, ip: `93.184.216.${i}` }))]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    slow.on = true;
    await statementLimit(400);
    const outcome = await groupDetections(ids, s.orgId);
    slow.on = false;
    await statementLimit(60_000);
    expect(outcome.failed).toEqual([]);
    expect((await incidentsOf(s.orgId)).map((i) => [i.severity, i.detection_count]).sort()).toEqual([['critical', 1], ['critical', 6]]);
    await recoverPending();
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count).sort((a, b) => a - b)).toEqual([6, 2_001]);
    expect(await invariants(s.orgId, 2_007)).toEqual([]);
  }, 60_000);
});
