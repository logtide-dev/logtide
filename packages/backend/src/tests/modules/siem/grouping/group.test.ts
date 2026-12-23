import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';

vi.mock('../../../../queue/connection.js', () => ({
  createQueue: vi.fn(() => ({ add: vi.fn().mockResolvedValue({}) })),
  getConnection: () => null,
}));

import { db } from '../../../../database/index.js';
import { groupDetections } from '../../../../modules/siem/grouping/group.js';
import { recoverPending } from '../../../../modules/siem/grouping/recover.js';
import { incidentsService } from '../../../../modules/incidents/service.js';
import { createTestProject } from '../../../helpers/factories.js';
import {
  age, DAY, detectionsOf, HOUR, incidentsOf, invariants, liveKeyRows, MINUTE, quietConsole, record, setup, times,
  type Hit, type Setup,
} from './helpers.js';

const IP = '81.2.69.160';

async function hit(s: Setup, hits: Hit[], opts?: Parameters<typeof record>[2]) {
  return groupDetections(await record(s, hits, opts), s.orgId);
}

describe('groupDetections', () => {
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  describe('when an incident opens', () => {
    it('critical at once, with a readable title', async () => {
      const s = await setup();
      await hit(s, [{ rule: await s.rule('critical', 'Web shell'), ip: IP }]);
      const [incident, ...rest] = await incidentsOf(s.orgId);
      expect(rest).toEqual([]);
      expect(incident).toMatchObject({
        title: `Suspicious activity from ${IP}`,
        description: 'Rule: Web shell.',
        severity: 'critical',
        status: 'open',
        source: 'sigma',
        project_id: s.projectId,
        detection_count: 1,
        affected_services: ['api'],
      });
      expect(await invariants(s.orgId, 1)).toEqual([]);
    });

    it('high at the third in an hour, taking the first two along', async () => {
      const s = await setup();
      const rule = await s.rule('high');
      await hit(s, [{ rule, ip: IP }]);
      await hit(s, [{ rule, ip: IP }]);
      expect(await incidentsOf(s.orgId)).toEqual([]);
      expect((await detectionsOf(s.orgId)).map((d) => d.grouping_state)).toEqual(['apart', 'apart']);
      await hit(s, [{ rule, ip: IP }]);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([3]);
      expect(await invariants(s.orgId, 3)).toEqual([]);
    });

    it('with two workers, whoever decides last counts what the other stored after', async () => {
      const s = await setup();
      const rule = await s.rule('high');
      const early = await record(s, times(2, () => ({ rule, ip: IP })), { ago: 200 });
      const late = await record(s, [{ rule, ip: IP }]);
      await groupDetections(late, s.orgId);
      await groupDetections(early, s.orgId);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([3]);
      expect(await invariants(s.orgId, 3)).toEqual([]);
    });

    it('two high rules of one attacker are one incident', async () => {
      const s = await setup();
      await hit(s, [{ rule: await s.rule('high'), ip: IP }]);
      await hit(s, [{ rule: await s.rule('high'), ip: `::ffff:${IP}` }]);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([2]);
    });

    it('medium at the fifth, low never, but low joins an open one', async () => {
      const s = await setup();
      const [medium, low] = [await s.rule('medium'), await s.rule('low')];
      await hit(s, times(50, () => ({ rule: low, ip: IP })));
      await hit(s, times(4, () => ({ rule: medium, ip: IP })));
      expect(await incidentsOf(s.orgId)).toEqual([]);
      await hit(s, [{ rule: medium, ip: IP }]);
      await hit(s, [{ rule: low, ip: IP }]);
      const [incident] = await incidentsOf(s.orgId);
      expect(incident).toMatchObject({ detection_count: 56, severity: 'medium' });
      expect(await invariants(s.orgId, 56)).toEqual([]);
    });

    it('an attack across two hours counts by arrival, not by clock hour', async () => {
      const s = await setup();
      const rule = await s.rule('high');
      await hit(s, [{ rule, ip: IP }], { ago: 50 * MINUTE });
      await hit(s, [{ rule, ip: IP }], { ago: 20 * MINUTE });
      await hit(s, [{ rule, ip: IP }]);
      expect(await incidentsOf(s.orgId)).toHaveLength(1);
      const slow = await setup();
      const other = await slow.rule('high');
      for (const ago of [130, 65, 0]) await hit(slow, [{ rule: other, ip: IP }], { ago: ago * MINUTE });
      expect(await incidentsOf(slow.orgId)).toEqual([]);
    });

    it('only for the security category', async () => {
      const s = await setup();
      const rule = await s.rule('critical');
      await db.updateTable('sigma_rules').set({ category: 'reliability' } as never).where('id', '=', rule.id).execute();
      await hit(s, times(5, () => ({ rule, ip: IP })));
      expect(await incidentsOf(s.orgId)).toEqual([]);
      expect(await invariants(s.orgId, 5)).toEqual([]);
    });

    it('a quiet rule opens nothing, joins nothing and does not count later', async () => {
      const s = await setup();
      const rule = await s.rule('critical');
      await db.updateTable('sigma_rules').set({ quiet_until: new Date(Date.now() + HOUR) }).where('id', '=', rule.id).execute();
      await hit(s, times(10, () => ({ rule, ip: IP })));
      await db.updateTable('sigma_rules').set({ quiet_until: null, level: 'high' }).where('id', '=', rule.id).execute();
      await hit(s, [{ rule, ip: IP, severity: 'high' }]);
      expect(await incidentsOf(s.orgId)).toEqual([]);
      expect(await invariants(s.orgId, 11)).toEqual([]);
    });
  });

  describe('keys', () => {
    it('keeps rules apart for private addresses, users, hosts and services', async () => {
      const s = await setup();
      const rules = [await s.rule('critical', 'A'), await s.rule('critical', 'B')];
      for (const metadata of [{ client_ip: '10.0.0.4' }, { username: 'bob' }, { hostname: 'web-1' }, {}]) {
        await hit(s, rules.map((rule) => ({ rule, metadata })));
      }
      expect((await incidentsOf(s.orgId)).map((i) => i.title).sort()).toEqual([
        'A from 10.0.0.4', 'A in api', 'A on web-1', 'A: user bob', 'B from 10.0.0.4', 'B in api', 'B on web-1', 'B: user bob',
      ]);
    });

    it('separates projects, and organizations', async () => {
      const s = await setup();
      const other = await createTestProject({ organizationId: s.orgId, userId: s.user.id });
      const rule = await s.rule('critical');
      await hit(s, [{ rule, ip: IP }]);
      await hit({ ...s, projectId: other.id }, [{ rule, ip: IP }]);
      await groupDetections(await record({ orgId: s.orgId, projectId: null }, [{ rule, ip: IP }]), s.orgId);
      const incidents = await incidentsOf(s.orgId);
      expect(new Set(incidents.map((i) => i.project_id))).toEqual(new Set([s.projectId, other.id, null]));
      const b = await setup();
      const ids = await record(s, [{ rule, ip: IP }]);
      await groupDetections(ids, b.orgId);
      expect((await detectionsOf(s.orgId)).filter((d) => d.grouping_state === 'pending')).toHaveLength(1);
    });

    it('stores every entity, whatever a client puts in the log', async () => {
      const s = await setup();
      const rule = await s.rule('critical');
      await hit(s, [
        { rule, metadata: { client_ip: IP, user: 'Bob', hostname: 'web-1' } },
        { rule, metadata: { user: `\u0000\ud800${'x'.repeat(9_000)}` }, message: 'nul \u0000 and half \ud83d', service: 's'.repeat(300) },
      ]);
      const [first] = (await detectionsOf(s.orgId)).filter((d) => d.primary_entity_value === IP);
      expect(first.entities).toEqual([
        { type: 'ip', value: IP, isPublicIp: true },
        { type: 'user', value: 'bob', isPublicIp: false },
        { type: 'host', value: 'web-1', isPublicIp: false },
      ]);
      expect(await invariants(s.orgId, 2)).toEqual([]);
    });
  });

  describe('campaigns', () => {
    it('500 addresses against one rule are one incident', async () => {
      const s = await setup();
      const rule = await s.rule('high', 'Password guessing');
      await hit(s, times(500, (i) => ({ rule, ip: `81.2.${i >> 8}.${i & 255}` })));
      const incidents = await incidentsOf(s.orgId);
      expect(incidents.map((i) => [i.title, i.detection_count])).toEqual([['Password guessing from many addresses', 500]]);
      expect(await invariants(s.orgId, 500)).toEqual([]);
    });

    it('starts at the fifth address when they come one by one, and keeps collecting', async () => {
      const s = await setup();
      const rule = await s.rule('high');
      for (let i = 1; i <= 4; i++) await hit(s, [{ rule, ip: `81.2.69.${i}` }]);
      expect(await incidentsOf(s.orgId)).toEqual([]);
      for (let i = 5; i <= 9; i++) await hit(s, [{ rule, ip: `81.2.69.${i}` }]);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([9]);
    });

    it('counts what another worker stored a moment later', async () => {
      const s = await setup();
      const rule = await s.rule('medium');
      const early = await record(s, times(3, (i) => ({ rule, ip: `93.184.216.${i}` })), { ago: 200 });
      const late = await record(s, times(2, (i) => ({ rule, ip: `93.184.217.${i}` })));
      await db.updateTable('detection_events').set({ grouping_key: null }).where('id', 'in', early).execute();
      await groupDetections(late, s.orgId);
      for (const id of early) {
        const row = await db.selectFrom('detection_events').select('primary_entity_value').where('id', '=', id).executeTakeFirstOrThrow();
        await db.updateTable('detection_events').set({ grouping_key: `ip:${row.primary_entity_value}` }).where('id', '=', id).execute();
      }
      await groupDetections(early, s.orgId);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([5]);
      expect(await invariants(s.orgId, 5)).toEqual([]);
    });

    it('an address with its own incident keeps it', async () => {
      const s = await setup();
      const rule = await s.rule('high');
      await hit(s, [{ rule: await s.rule('critical'), ip: IP }]);
      await hit(s, [...times(6, (i) => ({ rule, ip: `81.2.70.${i}` })), { rule, ip: IP }]);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([2, 6]);
    });

    it.each<[string, (i: number) => Partial<Hit>, string]>([
      ['users', (i) => ({ metadata: { user: `u${i}` } }), 'on many users'],
      ['hosts', (i) => ({ metadata: { hostname: `web-${i}` } }), 'on many hosts'],
      ['private addresses', (i) => ({ ip: `10.0.0.${i}` }), 'from many addresses'],
      ['a mix', (i) => (i % 2 ? { ip: `10.0.0.${i}` } : { metadata: { user: `u${i}` } }), 'from many sources'],
    ])('two hundred %s on a critical rule are one incident', async (_name, about, title) => {
      const s = await setup();
      const rule = await s.rule('critical', 'Exploit');
      await hit(s, times(200, (i) => ({ rule, ...about(i) })));
      expect((await incidentsOf(s.orgId)).map((i) => [i.title, i.detection_count])).toEqual([[`Exploit ${title}`, 200]]);
      expect(await invariants(s.orgId, 200)).toEqual([]);
    });

    it('a hundred invented names on a medium rule are one incident', async () => {
      const s = await setup();
      const rule = await s.rule('medium');
      for (let b = 0; b < 5; b++) await hit(s, times(100, (i) => ({ rule, metadata: { user: `u${i}` } })));
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([500]);
    });

    it('a thousand names that open nothing are settled together, next to the ones that do', async () => {
      const s = await setup();
      const [low, high, critical] = [await s.rule('low'), await s.rule('high'), await s.rule('critical')];
      await hit(s, [{ rule: critical, metadata: { user: 'known' } }]);
      let transactions = 0;
      const begin = db.transaction.bind(db);
      const spy = vi.spyOn(db, 'transaction').mockImplementation(() => { transactions++; return begin(); });
      await hit(s, [
        ...times(1_000, (i) => ({ rule: low, metadata: { user: `u${i}` } })),
        ...times(3, () => ({ rule: high, metadata: { user: 'u1' } })),
        { rule: critical, metadata: { user: 'known' } },
      ]);
      spy.mockRestore();
      expect(transactions).toBeLessThan(40);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count).sort()).toEqual([2, 3]);
      expect(await invariants(s.orgId, 1_005)).toEqual([]);
    });

    it('many addresses against a low rule open nothing', async () => {
      const s = await setup();
      const rule = await s.rule('low');
      await hit(s, times(50, (i) => ({ rule, ip: `81.2.69.${i}` })));
      expect(await incidentsOf(s.orgId)).toEqual([]);
    });
  });

  describe('traces', () => {
    it('links an entity without an incident', async () => {
      const s = await setup();
      const traceId = crypto.randomUUID();
      await hit(s, [{ rule: await s.rule('critical'), ip: IP, traceId }]);
      const low = await s.rule('low');
      await hit(s, [{ rule: low, metadata: { user: 'bob' }, traceId }]);
      // The key follows, with or without the trace.
      await hit(s, [{ rule: low, metadata: { user: 'bob' } }]);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([3]);
    });

    it('two attackers with incidents of their own stay apart', async () => {
      const s = await setup();
      const rule = await s.rule('critical');
      const traceId = crypto.randomUUID();
      await hit(s, [{ rule, ip: IP }]);
      await hit(s, [{ rule, ip: '81.2.69.161' }]);
      await hit(s, [{ rule, ip: IP, traceId }, { rule, ip: '81.2.69.161', traceId }]);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([2, 2]);
    });

    it('made up traces join at most 20 entities to one incident, however many there are', async () => {
      const s = await setup();
      const low = await s.rule('low');
      await hit(s, [{ rule: await s.rule('critical'), ip: IP, traceId: 't0' }]);
      const [{ id }] = await incidentsOf(s.orgId);
      for (let t = 0; t < 5; t++) {
        await hit(s, [{ rule: low, ip: IP, traceId: `t${t}` }]);
        for (let i = 0; i < 9; i++) await hit(s, [{ rule: low, ip: `93.184.${t}.${i}`, traceId: `t${t}` }]);
      }
      expect((await liveKeyRows(s.orgId)).filter((k) => k.incident_id === id)).toHaveLength(20);
    });

    it('a made up trace joins at most 10 entities', async () => {
      const s = await setup();
      const traceId = crypto.randomUUID();
      const rules = await Promise.all(times(14, () => s.rule('critical')));
      for (const [i, rule] of rules.entries()) await hit(s, [{ rule, ip: `81.2.69.${i}`, traceId }]);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count).sort((a, b) => b - a)[0]).toBe(10);
      expect(await invariants(s.orgId, 14)).toEqual([]);
    });
  });

  describe('how long an incident lasts', () => {
    it('opens a new one, linked to the previous, after a day of silence, a week, or once resolved', async () => {
      for (const change of [
        (s: Setup, id: string) => age(s.orgId, id, { lastEvent: 25 * HOUR, created: 2 * DAY }),
        (s: Setup, id: string) => age(s.orgId, id, { created: 8 * DAY }),
        (s: Setup, id: string) => incidentsService.update(id, s.orgId, { status: 'resolved' }, s.user.id),
      ]) {
        const s = await setup();
        const rule = await s.rule('critical');
        await hit(s, [{ rule, ip: IP }]);
        await hit(s, [{ rule, ip: IP }]);
        const [first] = await incidentsOf(s.orgId);
        expect(first.detection_count).toBe(2);
        await change(s, first.id);
        await hit(s, [{ rule, ip: IP }]);
        const second = (await incidentsOf(s.orgId)).find((i) => i.id !== first.id)!;
        expect(second).toMatchObject({ previous_incident_id: first.id, detection_count: 1 });
        expect((await liveKeyRows(s.orgId)).map((k) => k.incident_id)).toEqual([second.id]);
      }
    });

    it('the tail of a resolved attack has to reach the threshold again', async () => {
      const s = await setup();
      const rule = await s.rule('high');
      await hit(s, times(3, () => ({ rule, ip: IP })));
      const [first] = await incidentsOf(s.orgId);
      await incidentsService.update(first.id, s.orgId, { status: 'resolved' }, s.user.id);
      await hit(s, times(2, () => ({ rule, ip: IP })));
      expect(await incidentsOf(s.orgId)).toHaveLength(1);
      await hit(s, [{ rule, ip: IP }]);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count).sort()).toEqual([3, 3]);
    });
  });

  it('late logs: counted by arrival, shown by their own time', async () => {
    const s = await setup();
    const rule = await s.rule('high');
    const logTime = (h: number) => new Date(Date.now() - 5 * DAY + h * HOUR);
    await hit(s, times(3, (i) => ({ rule, ip: IP, logTime: logTime(i * 4) })));
    const [incident] = await incidentsOf(s.orgId);
    expect(incident.detection_count).toBe(3);
    expect(Math.abs(new Date(incident.time_window_start!).getTime() - logTime(0).getTime())).toBeLessThan(MINUTE);
    expect(Math.abs(new Date(incident.time_window_end!).getTime() - logTime(8).getTime())).toBeLessThan(MINUTE);
    expect(Date.now() - new Date(incident.last_event_at).getTime()).toBeLessThan(MINUTE);
  });

  describe('false positive', () => {
    it('silences key and rules for a day, not other rules or addresses', async () => {
      const s = await setup();
      const [noisy, other] = [await s.rule('critical'), await s.rule('critical')];
      await hit(s, [{ rule: noisy, ip: IP }]);
      const [first] = await incidentsOf(s.orgId);
      await incidentsService.update(first.id, s.orgId, { status: 'false_positive' }, s.user.id);
      const outcome = await hit(s, times(20, () => ({ rule: noisy, ip: IP })));
      expect(outcome.muted).toHaveLength(20);
      expect(await incidentsOf(s.orgId)).toHaveLength(1);
      await hit(s, [{ rule: noisy, ip: '81.2.69.1' }, { rule: other, ip: IP }]);
      expect(await incidentsOf(s.orgId)).toHaveLength(3);

      await db.updateTable('incident_grouping_keys').set({ muted_until: new Date(Date.now() - 1) }).where('organization_id', '=', s.orgId).execute();
      const quiet = await setup();
      const rule = await quiet.rule('critical');
      await hit(quiet, [{ rule, ip: IP }]);
      await incidentsService.update((await incidentsOf(quiet.orgId))[0].id, quiet.orgId, { status: 'false_positive' }, quiet.user.id);
      await db.updateTable('incident_grouping_keys').set({ muted_until: new Date(Date.now() - 1) }).where('organization_id', '=', quiet.orgId).execute();
      await hit(quiet, [{ rule, ip: IP }]);
      expect(await incidentsOf(quiet.orgId)).toHaveLength(2);
      expect(await invariants(s.orgId, 23)).toEqual([]);
    });

    it('one attacker against a host silences none of the others, whatever ingestion adds', async () => {
      const s = await setup();
      const rule = await s.rule('critical');
      const line = (ip: string): Hit => ({ rule, message: `Failed password for root from ${ip} port 22 ssh2`, metadata: { hostname: 'web-1' } });
      await hit(s, [line(IP)]);
      const [{ id }] = await incidentsOf(s.orgId);
      await incidentsService.update(id, s.orgId, { status: 'false_positive' }, s.user.id);
      const outcome = await hit(s, times(30, (i) => line(`93.184.216.${i + 1}`)));
      expect([outcome.opened.length, outcome.muted.length]).toEqual([1, 0]);
    });

    it('a campaign marked so silences its addresses, and never a new attacker', async () => {
      const s = await setup();
      const rule = await s.rule('critical');
      await hit(s, times(10, (i) => ({ rule, ip: `81.2.69.${i}` })));
      const [campaign] = await incidentsOf(s.orgId);
      await incidentsService.update(campaign.id, s.orgId, { status: 'false_positive' }, s.user.id);
      const again = await hit(s, times(10, (i) => ({ rule, ip: `81.2.69.${i}` })));
      expect(again.muted).toHaveLength(10);
      expect(await incidentsOf(s.orgId)).toHaveLength(1);
      // One new address is an incident of its own, five more are another campaign.
      await hit(s, [{ rule, ip: IP }, { rule, ip: '81.2.69.3' }]);
      expect((await incidentsOf(s.orgId)).map((i) => i.title)).toContain(`Suspicious activity from ${IP}`);
      const mixed = await hit(s, times(10, (i) => ({ rule, ip: `81.2.69.${i + 5}` })));
      expect(mixed.muted).toHaveLength(5);
      const incidents = await incidentsOf(s.orgId);
      expect(incidents.map((i) => i.detection_count).sort((a, b) => a - b)).toEqual([1, 5, 10]);
      expect(incidents.find((i) => i.detection_count === 5)!.previous_incident_id).toBe(campaign.id);
      // The first ones stay silent next to the second campaign.
      expect((await hit(s, times(10, (i) => ({ rule, ip: `81.2.69.${i}` })))).muted).toHaveLength(10);
      expect(await invariants(s.orgId, 42)).toEqual([]);
    });
  });

  it('an incident from before 1.10 marked as false positive silences its attackers too', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    const old = await db.insertInto('incidents').values({ organization_id: s.orgId, project_id: s.projectId, title: 'old', severity: 'high', source: 'sigma' } as never).returning('id').executeTakeFirstOrThrow();
    await db
      .insertInto('detection_events')
      .values({
        time: new Date(Date.now() - DAY), organization_id: s.orgId, project_id: s.projectId, sigma_rule_id: rule.id, incident_id: old.id,
        log_id: crypto.randomUUID(), severity: 'high', rule_title: 'old', service: 'api', log_level: 'error', log_message: `from ${IP}`,
      } as never)
      .execute();
    await incidentsService.update(old.id, s.orgId, { status: 'false_positive' }, s.user.id);
    expect((await hit(s, [{ rule, ip: IP }, { rule, ip: '81.2.69.1' }])).muted).toHaveLength(1);
    expect((await incidentsOf(s.orgId)).map((i) => i.title)).toEqual(expect.arrayContaining(['old', 'Suspicious activity from 81.2.69.1']));
    expect(await incidentsOf(s.orgId)).toHaveLength(2);
  });

  describe('severity', () => {
    it('follows the worst detection until somebody sets it', async () => {
      const s = await setup();
      const [high, critical] = [await s.rule('high'), await s.rule('critical')];
      await hit(s, times(3, () => ({ rule: high, ip: IP })));
      const [{ id }] = await incidentsOf(s.orgId);
      await hit(s, [{ rule: critical, ip: IP }]);
      expect((await incidentsOf(s.orgId))[0].severity).toBe('critical');
      await incidentsService.update(id, s.orgId, { severity: 'low' }, s.user.id);
      await hit(s, [{ rule: critical, ip: IP }]);
      expect((await incidentsOf(s.orgId))[0].severity).toBe('low');
    });

    it('the description follows new rules until somebody writes it', async () => {
      const s = await setup();
      await hit(s, [{ rule: await s.rule('critical', 'A'), ip: IP }]);
      await hit(s, [{ rule: await s.rule('low', 'B'), ip: IP }]);
      const [{ id, description }] = await incidentsOf(s.orgId);
      expect(description).toBe('Rules: A, B.');
      await incidentsService.update(id, s.orgId, { description: 'mine', title: 'Mine' }, s.user.id);
      await hit(s, [{ rule: await s.rule('low', 'C'), ip: IP }]);
      expect((await incidentsOf(s.orgId))[0]).toMatchObject({ description: 'mine', title: 'Mine' });
      const history = await incidentsService.listHistory(id, s.orgId);
      expect(history!.filter((h) => h.action.endsWith('_change')).map((h) => [h.action, h.newValue, h.userId]).sort()).toEqual([
        ['description_change', 'mine', s.user.id],
        ['title_change', 'Mine', s.user.id],
      ]);
    });
  });

  it('two rules with one name, and a deleted rule: the detections stay', async () => {
    const s = await setup();
    const [a, b] = [await s.rule('high', 'Same name'), await s.rule('high', 'Same name')];
    await hit(s, [{ rule: a, ip: IP }, { rule: b, ip: IP }]);
    await db.deleteFrom('sigma_rules').where('id', '=', a.id).execute();
    expect((await incidentsOf(s.orgId))[0]).toMatchObject({ detection_count: 2, description: 'Rule: Same name.' });
    expect(await invariants(s.orgId, 2)).toEqual([]);
    await hit(s, [{ rule: b, ip: IP }]);
    expect(await invariants(s.orgId, 3)).toEqual([]);
  });

  describe('recovery', () => {
    it('groups exactly the pending ones, not those from before the upgrade', async () => {
      const s = await setup();
      const rule = await s.rule('high');
      await record(s, times(5, () => ({ rule, ip: IP })), { ago: 3 * HOUR });
      await db
        .insertInto('detection_events')
        .values(times(5, () => ({
          time: new Date(Date.now() - 3 * HOUR), organization_id: s.orgId, project_id: s.projectId, sigma_rule_id: rule.id,
          log_id: crypto.randomUUID(), severity: 'critical', rule_title: 'old', service: 'api', log_level: 'error', log_message: `from ${IP}`,
        })) as never)
        .execute();
      expect(await recoverPending()).toBe(5);
      const rows = await detectionsOf(s.orgId);
      expect(rows.filter((d) => d.grouping_state === null && d.incident_id === null)).toHaveLength(5);
      expect(rows.filter((d) => d.grouping_state === 'grouped')).toHaveLength(5);
      expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([5]);
      expect(await recoverPending()).toBe(0);
    });

    it('takes the ones that waited in the last minutes of the old version, and nothing older', async () => {
      const s = await setup();
      const [rule, quiet] = [await s.rule('critical'), await s.rule('critical')];
      await db.updateTable('sigma_rules').set({ quiet_until: new Date(Date.now() + HOUR) }).where('id', '=', quiet.id).execute();
      const old = (minutes: number, sigma_rule_id: string, ip: string) => ({
        time: new Date(Date.now() - minutes * MINUTE), organization_id: s.orgId, project_id: s.projectId, sigma_rule_id,
        log_id: crypto.randomUUID(), severity: 'critical', rule_title: 'old', service: 'api', log_level: 'error', log_message: `from ${ip}`,
      });
      await db.insertInto('detection_events').values([old(5, rule.id, IP), old(5, quiet.id, '81.2.69.1'), old(30, rule.id, '81.2.69.2')] as never).execute();
      await recoverPending();
      expect((await incidentsOf(s.orgId)).map((i) => i.title)).toEqual([`Suspicious activity from ${IP}`]);
      expect((await detectionsOf(s.orgId)).map((d) => d.grouping_state)).toEqual(expect.arrayContaining([null, 'grouped', 'apart']));
    });

    it('ends, whatever a pending detection already has', async () => {
      const s = await setup();
      const rule = await s.rule('critical');
      await hit(s, [{ rule, ip: IP }]);
      const [{ id }] = await incidentsOf(s.orgId);
      const [stuck] = await record(s, [{ rule, ip: IP }], { ago: 2 * MINUTE });
      await db.updateTable('detection_events').set({ incident_id: id }).where('id', '=', stuck).where('organization_id', '=', s.orgId).execute();
      expect(await recoverPending()).toBe(0);
      expect((await detectionsOf(s.orgId)).map((d) => d.grouping_state)).toEqual(['grouped', 'grouped']);
    }, 10_000);

    it('leaves the ones a job is still working on', async () => {
      const s = await setup();
      await record(s, [{ rule: await s.rule('critical'), ip: IP }]);
      expect(await recoverPending()).toBe(0);
      expect(await recoverPending(new Date(Date.now() + 2 * MINUTE))).toBe(1);
    });

    it('replays a long stop with the windows of the time of arrival', async () => {
      const s = await setup();
      const rule = await s.rule('high');
      for (const ago of [30, 20, 10]) await record(s, [{ rule, ip: IP }], { ago: ago * HOUR });
      await recoverPending();
      expect(await incidentsOf(s.orgId)).toEqual([]);
      expect(await invariants(s.orgId, 3)).toEqual([]);
    });
  });
});
