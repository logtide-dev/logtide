/**
 * The score beside rule grouping: what it must not swallow, what closing an
 * incident resets, what is kept of a user's name and what may leave LogTide.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { db } from '../../../../database/index.js';
import { incidentsService } from '../../../../modules/incidents/service.js';
import { flushNotices } from '../../../../modules/siem/grouping/notify.js';
import { createFromDetections } from '../../../../modules/siem/incident-actions.js';
import { entitiesOf } from '../../../../modules/siem/grouping/entity.js';
import { groupDetections } from '../../../../modules/siem/grouping/group.js';
import { recordDetections } from '../../../../modules/siem/grouping/record.js';
import { MAX_HISTORY } from '../../../../modules/siem/risk/history.js';
import { saveRiskSettings } from '../../../../modules/siem/risk/settings.js';
import { limits, MAX_PER_JOB, sweepRisk } from '../../../../modules/siem/risk/open.js';
import { notificationChannelsService } from '../../../../modules/notification-channels/service.js';
import { listEntities, forgetEntities, resetEntity } from '../../../../modules/siem/risk/entities.js';
import { cleanRiskData } from '../../../../modules/siem/risk/retention.js';
import { webhookDispatcher } from '../../../../modules/webhooks/index.js';
import { incidentNotificationQueue, processIncidentNotification } from '../../../../queue/jobs/incident-notification.js';
import { DAY, incidentsOf, invariants, quietConsole, record, setup, times, type Setup } from '../grouping/helpers.js';
import { batch, enable, evaluateRisk, riskIncidents, score } from './helpers.js';

const host = { metadata: { host: 'web-1' } };
const close = (s: Setup, id: string, status: 'resolved' | 'false_positive') =>
  incidentsService.update(id, s.orgId, { status }, s.user.id);

describe('risk score beside rule grouping', () => {
  beforeEach(() => {
    quietConsole();
    vi.spyOn(incidentNotificationQueue, 'add').mockResolvedValue({} as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it('a second attacker on a host with an open incident opens and tells as with the score off', async () => {
    const seen: unknown[] = [];
    for (const on of [false, true]) {
      const s = await setup();
      if (on) await enable(s);
      await batch(s, [{ rule: await s.rule('critical', 'Old'), ip: '81.2.69.10', ...host }]);
      const [first] = await incidentsOf(s.orgId);
      await incidentsService.update(first.id, s.orgId, { status: 'investigating' }, s.user.id);
      const brute = await s.rule('medium', 'Brute force');
      for (let i = 0; i < 30; i++) await batch(s, [{ rule: brute, ip: '81.2.70.99', ...host }]);
      expect(await invariants(s.orgId, 31)).toEqual([]);
      seen.push(
        (await incidentsOf(s.orgId)).map((i) => [i.title, i.detection_count, i.severity, i.pending_notice?.kind ?? null])
      );
    }
    expect(seen[0]).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
  });

  it.each(['resolved', 'false_positive'] as const)(
    'closing an incident as %s closes it for every entity in it',
    async (status) => {
      const s = await setup();
      await enable(s);
      const attacker = { ip: '81.2.69.10', ...host };
      await batch(s, [
        { rule: await s.rule('high'), ...attacker },
        { rule: await s.rule('high'), ...attacker },
        { rule: await s.rule('medium'), ...attacker },
      ]);
      expect((await score(s, 'host', 'web-1')).score).toBeGreaterThan(80);
      await close(s, (await incidentsOf(s.orgId))[0].id, status);
      expect((await score(s, 'host', 'web-1')).score).toBe(0);
      for (let i = 0; i < 3; i++) await batch(s, [{ rule: await s.rule('low'), ...host }]);
      expect(await riskIncidents(s.orgId)).toEqual([]);
      expect((await score(s, 'host', 'web-1')).score).toBe(18);
    }
  );

  it('closing an incident that only names a host takes away what is inside it, no more', async () => {
    for (const status of ['resolved', 'false_positive'] as const) {
      const s = await setup();
      await enable(s);
      for (let i = 0; i < 6; i++) await batch(s, [{ rule: await s.rule('medium'), ip: `81.2.72.${10 + i}`, ...host }]);
      const noise = await batch(s, [{ rule: await s.rule('low'), ip: '81.2.73.1', ...host }]);
      const id = await createFromDetections({ organizationId: s.orgId, detectionIds: noise }, { userId: s.user.id });
      await close(s, id, status);
      expect((await score(s, 'host', 'web-1')).score).toBe(90);
      await batch(s, [{ rule: await s.rule('medium'), ip: '81.2.72.30', ...host }]);
      expect((await riskIncidents(s.orgId)).map((i) => i.title)).toEqual(['High risk host: web-1']);
    }
  });

  it('signals without an address, on a host somebody else is being told about, open and tell as with the score off', async () => {
    const seen: unknown[] = [];
    for (const on of [false, true]) {
      const s = await setup();
      if (on) await enable(s);
      await batch(s, [{ rule: await s.rule('critical', 'Old'), ip: '81.2.69.10', ...host }]);
      const [first] = await incidentsOf(s.orgId);
      await incidentsService.update(first.id, s.orgId, { status: 'investigating' }, s.user.id);
      const malware = await s.rule('medium', 'New malware');
      for (let i = 0; i < 12; i++) await batch(s, [{ rule: malware, ...host }]);
      seen.push((await incidentsOf(s.orgId)).map((i) => [i.title, i.detection_count, i.pending_notice?.kind ?? null]));
    }
    expect(seen[0]).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
  });

  it('an incident that holds no detection says what it stands for', async () => {
    const s = await setup();
    await enable(s);
    for (let i = 0; i < 9; i++) {
      await batch(s, [{ rule: await s.rule('medium', `Probe ${i}`), ip: `81.2.71.${10 + i}`, ...host }]);
    }
    const [incident] = await riskIncidents(s.orgId);
    expect(incident).toMatchObject({ detection_count: 0, affected_services: ['api'] });
    expect(incident.time_window_start).not.toBeNull();
    expect(incident.description).toMatch(/detections from \d addresses, between .+ and .+ UTC\./);
    expect(incident.description).toContain('/dashboard/security/entities/detail?type=host&value=web-1&projectId=');
    await flushNotices(s.orgId);
    const job = vi.mocked(incidentNotificationQueue.add).mock.calls.map((c) => c[1] as any).find((j) => j.incidentId === incident.id);
    expect(job.description).toBe(incident.description);
  });

  it('an entity with more detections than can be read is summed by the database', async () => {
    const s = await setup();
    await enable(s);
    await sql`
      INSERT INTO detection_events (time, organization_id, project_id, sigma_rule_id, log_id, severity, rule_title,
        service, log_level, log_message, category, entities, primary_entity_type, primary_entity_value,
        grouping_state, grouping_key)
      SELECT now() - make_interval(secs => i), ${s.orgId}, ${s.projectId}, md5('noise')::uuid, gen_random_uuid(), 'low',
        'Noise', 'api', 'info', 'x', 'security',
        jsonb_build_array(jsonb_build_object('type', 'host', 'value', 'web-1', 'isPublicIp', false)),
        'host', 'web-1', 'apart', 'rule:x:host:web-1'
      FROM generate_series(1, ${sql.lit(MAX_HISTORY)}) i`.execute(db);
    const strong = [await s.rule('high'), await s.rule('high'), await s.rule('high')];
    const ids = await record(s, strong.map((rule) => ({ rule, ...host })));
    await db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('id', 'in', ids).execute();
    await evaluateRisk(s.orgId, ids, { sweep: true });
    // The three attacks under the noise are not lost, and the number is exact.
    const [incident] = await riskIncidents(s.orgId);
    expect(incident.description).toContain('At least ');
    const entity = await score(s, 'host', 'web-1');
    expect(entity).toMatchObject({ partial: false, history: [] });
    // 120 from the attacks, the rest from the noise, which decays by the hour.
    expect(entity.score).toBeGreaterThan(150);
    expect(entity.contributions[0]).toMatchObject({ severity: 'high', repeat: 1 });
    expect(entity.contributions.reduce((sum, c) => sum + c.points, entity.otherPoints)).toBe(entity.score);
  }, 120_000);

  it('file changes below high count as one rule, however many Wazuh reports', async () => {
    const s = await setup();
    await enable(s);
    const receiver = await db
      .insertInto('receivers')
      .values({ project_id: s.projectId, name: 'w', adapter_type: 'wazuh', token_hash: crypto.randomUUID() })
      .returning('id')
      .executeTakeFirstOrThrow();
    const changed = [];
    for (const externalId of ['550', '553', '554']) {
      changed.push(
        await db
          .insertInto('external_rules')
          .values({ organization_id: s.orgId, project_id: s.projectId, receiver_id: receiver.id, external_id: externalId, title: `File ${externalId}`, severity: 'medium' })
          .returning('id')
          .executeTakeFirstOrThrow()
      );
    }
    const log = { id: crypto.randomUUID(), service: 'wazuh', level: 'warn', message: 'changed', metadata: { host: 'web-1' }, time: new Date() };
    const { ids } = await recordDetections({
      organizationId: s.orgId,
      projectId: s.projectId,
      logs: [log],
      matches: times(60, (i) => ({
        logIndex: 0,
        source: { kind: 'external' as const, externalRuleId: changed[i % 3].id },
        ruleTitle: 'File changed',
        ruleLevel: 'medium',
        matchedFields: { wazuh_group: 'syscheck' },
      })),
      entities: () => entitiesOf(log, { proxies: [] }),
    });
    await groupDetections(ids as string[], s.orgId);
    // One rule would give 70: and file changes add 50 at most.
    expect((await score(s, 'host', 'web-1')).score).toBe(50);
    expect(await riskIncidents(s.orgId)).toEqual([]);
  });

  it('a large job evaluates only so many entities and leaves the rest to the recovery job', async () => {
    const s = await setup();
    await enable(s);
    const rule = await s.rule('critical');
    const ids = await record(s, times(1_000, (i) => ({ rule, ip: `93.0.${i >> 8}.${i & 255}`, metadata: { host: `h${i}` } })));
    await db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('organization_id', '=', s.orgId).execute();
    const outcome = await evaluateRisk(s.orgId, ids);
    expect(outcome.evaluated).toBeGreaterThan(0);
    expect(outcome.evaluated).toBeLessThanOrEqual(MAX_PER_JOB);
    expect(outcome.deferred).toBe(2_000 - outcome.evaluated);
    // The most severe and the attackers first.
    expect((await riskIncidents(s.orgId)).every((i) => i.title.startsWith('High risk address'))).toBe(true);
  }, 120_000);

  it('the recovery job goes on from where it stopped, through more than one pass', async () => {
    const s = await setup();
    await enable(s);
    const at = (seconds: number) => sql`now() - make_interval(secs => ${seconds}::float8)`;
    const weak = (from: number, rows: number) => sql`
      INSERT INTO detection_events (time, organization_id, project_id, sigma_rule_id, log_id, severity, rule_title,
        service, log_level, log_message, category, entities, primary_entity_type, primary_entity_value,
        grouping_state, grouping_key)
      SELECT ${at(from)} + make_interval(secs => i * 0.000002), ${s.orgId}, ${s.projectId}, md5('weak')::uuid,
        gen_random_uuid(), 'informational', 'Weak', 'api', 'info', 'x', 'security',
        jsonb_build_array(jsonb_build_object('type', 'host', 'value', 'quiet-' || (i % 3), 'isPublicIp', false)),
        'host', 'quiet-' || (i % 3), 'apart', 'rule:x:host:quiet-' || (i % 3)
      FROM generate_series(1, ${sql.lit(rows)}) i`.execute(db);
    // 6,000 weak ones wait in front of what should open.
    await weak(300, 6_000);
    const strong = [await s.rule('high'), await s.rule('high'), await s.rule('high')];
    const ids = await record(s, strong.map((rule) => ({ rule, ...host })), { ago: 200_000 });
    await db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('id', 'in', ids).execute();
    const pass = () => sweepRisk(new Date(Date.now() - 60_000), { pages: 2, pageSize: 1_000 });
    // Where it got to is kept with the settings, not in the worker.
    const place = async () =>
      (
        await db
          .selectFrom('organization_detection_settings')
          .select(sql<string | null>`risk_swept_until::text`.as('at'))
          .where('organization_id', '=', s.orgId)
          .executeTakeFirstOrThrow()
      ).at;
    await pass();
    const first = await place();
    expect(first).not.toBeNull();
    await pass();
    await pass();
    expect(await riskIncidents(s.orgId)).toEqual([]);
    await pass();
    expect((await riskIncidents(s.orgId)).map((i) => i.title)).toEqual(['High risk host: web-1']);
    expect((await place())! > first!).toBe(true);
    // Off and on again, it has nothing to catch up with.
    await saveRiskSettings(s.orgId, { entities: false }, s.user.id);
    await saveRiskSettings(s.orgId, { entities: true }, s.user.id);
    expect(await place()).toBeNull();
  }, 120_000);

  it.each(['its own incident', 'a campaign'])(
    'new signs that join %s are told whenever they would be with the score off',
    async (kind) => {
      const told: number[] = [];
      for (const on of [false, true]) {
        const s = await setup();
        if (on) await enable(s);
        if (kind === 'a campaign') {
          const spread = await s.rule('medium', 'Campaign');
          for (let k = 0; k < 2; k++) await batch(s, times(6, (i) => ({ rule: spread, metadata: { host: `web-${i + 1}` } })));
        } else {
          await batch(s, [{ rule: await s.rule('critical', 'Malware'), ...host }]);
        }
        const quiet = () =>
          db.updateTable('incidents').set({ pending_notice: null, notified_at: new Date(), status: 'investigating' }).where('organization_id', '=', s.orgId).execute();
        const pending = async () => (await incidentsOf(s.orgId)).filter((i) => i.pending_notice !== null);
        await quiet();
        if (kind === 'a campaign') {
          for (let i = 0; i < 6; i++) await batch(s, [{ rule: await s.rule('medium', `One ${i}`), ...host }]);
          // Over the threshold: told once, on the campaign.
          if (on) {
            const [notice] = (await pending()).map((i) => i.pending_notice!);
            expect(notice.kind).toBe('updated');
            expect(notice.rules).toContain('the risk score of host web-1 reached its threshold');
          }
          await quiet();
        }
        const malware = await s.rule('medium', 'New malware');
        let notices = 0;
        for (let i = 0; i < 12; i++) {
          await batch(s, [{ rule: malware, ...host }]);
          notices += (await pending()).length;
          await quiet();
        }
        told.push(notices);
      }
      expect(told).toEqual([1, 1]);
    },
    60_000
  );

  it('a false positive silences the rules of what the score added, too', async () => {
    const s = await setup();
    await enable(s);
    await batch(s, [{ rule: await s.rule('critical', 'Malware'), ...host }]);
    const [own] = await incidentsOf(s.orgId);
    const persistence = await s.rule('medium', 'Persistence');
    await batch(s, [{ rule: persistence, ...host }]);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([2]);
    await close(s, own.id, 'false_positive');
    for (let i = 0; i < 8; i++) await batch(s, [{ rule: persistence, ...host }]);
    expect(await incidentsOf(s.orgId)).toHaveLength(1);
    expect(await invariants(s.orgId, 10)).toEqual([]);
  });

  it('false positives add up on a key, and taking one back keeps the other', async () => {
    const s = await setup();
    await enable(s);
    const [one, two] = [await s.rule('medium', 'One'), await s.rule('medium', 'Two')];
    const marked: string[] = [];
    for (const rule of [one, two]) {
      await batch(s, [{ rule: await s.rule('critical', `Malware ${marked.length}`), ...host }]);
      const open = (await incidentsOf(s.orgId)).find((i) => i.status === 'open')!;
      await batch(s, [{ rule, ...host }]);
      await close(s, open.id, 'false_positive');
      marked.push(open.id);
    }
    const silenced = async (rule: string) =>
      (
        await db
          .selectFrom('incident_grouping_keys')
          .select(['muted_rule_ids', 'muted_until'])
          .where('organization_id', '=', s.orgId)
          .where('grouping_key', '=', `rule:${one.id}:host:web-1`)
          .where('released_at', 'is', null)
          .executeTakeFirstOrThrow()
      ).muted_rule_ids?.includes(rule) ?? false;
    expect(await silenced(one.id)).toBe(true);
    // The second takes the key of the first rule too: what was silenced stays.
    await batch(s, [{ rule: await s.rule('critical', 'Third'), ...host }]);
    const third = (await incidentsOf(s.orgId)).find((i) => i.status === 'open')!;
    await batch(s, [{ rule: one, ...host }]);
    await close(s, third.id, 'false_positive');
    expect(await silenced(one.id)).toBe(true);
    await incidentsService.update(third.id, s.orgId, { status: 'open' }, s.user.id);
    expect(await silenced(one.id)).toBe(true);
  });

  it('names a long host in full in the notice, so that redaction finds it', async () => {
    const s = await setup();
    await enable(s);
    const name = `host-${'x'.repeat(200)}`;
    const on = { metadata: { host: name } };
    // An incident of the host itself, well under the threshold.
    const five = await s.rule('medium');
    await batch(s, times(5, () => ({ rule: five, ...on })));
    await db.updateTable('incidents').set({ pending_notice: null }).where('organization_id', '=', s.orgId).execute();
    const rules = [];
    for (let i = 0; i < 20; i++) rules.push(await s.rule('low'));
    for (const rule of rules) await batch(s, [{ rule, ...on }]);
    const told = (await incidentsOf(s.orgId)).flatMap((i) => i.pending_notice?.rules ?? []);
    expect(told).toContain(`the risk score of host ${name} reached its threshold`);
  });

  it('file changes alone open nothing, however many, and add to real signs', async () => {
    const s = await setup();
    await enable(s);
    await sql`
      INSERT INTO detection_events (time, organization_id, project_id, external_rule_id, log_id, severity, rule_title,
        service, log_level, log_message, category, matched_fields, entities, primary_entity_type, primary_entity_value,
        grouping_state, grouping_key)
      SELECT now() - make_interval(secs => i * 0.2), ${s.orgId}, ${s.projectId}, md5('fim')::uuid, gen_random_uuid(),
        'medium', 'Changed', 'wazuh', 'warn', 'x', 'security', '{"wazuh_group":"syscheck"}'::jsonb,
        '[{"type":"host","value":"web-1","isPublicIp":false}]'::jsonb, 'host', 'web-1', 'apart', 'rule:fim:host:web-1'
      FROM generate_series(1, 1500) i`.execute(db);
    const [{ id }] = await db.selectFrom('detection_events').select('id').where('organization_id', '=', s.orgId).limit(1).execute();
    await evaluateRisk(s.orgId, [id]);
    expect((await score(s, 'host', 'web-1')).score).toBe(50);
    expect(await riskIncidents(s.orgId)).toEqual([]);
    await batch(s, [{ rule: await s.rule('high'), ...host }, { rule: await s.rule('high'), ...host }]);
    expect((await score(s, 'host', 'web-1')).score).toBe(130);
  });

  it('slow sums wait for the share of their organization, and none is dropped', async () => {
    const s = await setup();
    await enable(s);
    const before = { ...limits };
    // Every entity with more than 10 detections is summed by the database.
    Object.assign(limits, { history: 10, sharePerMinuteMs: 0, sumsPerMinuteMs: 0 });
    try {
      const rules = [];
      for (let i = 0; i < 20; i++) rules.push(await s.rule('low'));
      // 20 rules on each of 5 hosts: 120 points each.
      const ids = await record(s, times(100, (i) => ({ rule: rules[Math.floor(i / 5)], metadata: { host: `h${i % 5}` } })));
      await db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('organization_id', '=', s.orgId).execute();
      const job = await evaluateRisk(s.orgId, ids);
      expect(job.deferred).toBe(5);
      expect(await riskIncidents(s.orgId)).toEqual([]);
      // No share left: the recovery job keeps them.
      await sweepRisk(new Date(Date.now() + 1_000));
      expect(await riskIncidents(s.orgId)).toEqual([]);
      // Enough to pay off what the job spent, however soon the next pass comes.
      limits.sumsPerMinuteMs = 1e12;
      await sweepRisk(new Date(Date.now() + 2_000));
      expect((await riskIncidents(s.orgId)).map((i) => i.title).sort()).toEqual(
        times(5, (i) => `High risk host: h${i}`)
      );
    } finally {
      Object.assign(limits, before);
    }
  }, 120_000);

  it('a false positive marked between the sum and the locks is not missed', async () => {
    const s = await setup();
    await enable(s);
    const before = { ...limits };
    try {
      // An incident of the host itself, then the database sums it.
      await batch(s, [{ rule: await s.rule('critical', 'Own'), ...host }]);
      const [own] = await incidentsOf(s.orgId);
      const rules = [];
      for (let i = 0; i < 20; i++) rules.push(await s.rule('low'));
      const ids = await record(s, rules.map((rule) => ({ rule, ...host })));
      await db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('id', 'in', ids).execute();
      await db.deleteFrom('incident_grouping_keys').where('organization_id', '=', s.orgId).where('grouping_key', 'like', 'risk:%').execute();
      limits.history = 10;
      let marked = false;
      limits.afterSum = async () => {
        if (marked) return;
        marked = true;
        await close(s, own.id, 'false_positive');
      };
      await evaluateRisk(s.orgId, ids, { sweep: true });
      expect(marked).toBe(true);
      // Counted again after the mark: the critical is gone, what is left is not yet 100 with it.
      expect((await incidentsOf(s.orgId)).filter((i) => i.status === 'open')).toEqual([]);
    } finally {
      Object.assign(limits, before);
    }
  });

  it('the recovery job reads on past an entity it still owes a sum', async () => {
    const s = await setup();
    await enable(s);
    const before = { ...limits };
    Object.assign(limits, { history: 10, sharePerMinuteMs: 0, sumsPerMinuteMs: 0 });
    try {
      const apart = () => db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('organization_id', '=', s.orgId).execute();
      const rules = async (n: number, level: 'low' | 'high') => {
        const found = [];
        for (let i = 0; i < n; i++) found.push(await s.rule(level));
        return found;
      };
      const noisy = await record(s, (await rules(20, 'low')).map((rule) => ({ rule, metadata: { host: 'noisy' } })));
      await apart();
      await evaluateRisk(s.orgId, noisy);
      // Another host no job looked at, further ahead than one page.
      await record(s, (await rules(3, 'high')).map((rule) => ({ rule, metadata: { host: 'web-2' } })));
      await apart();
      await sweepRisk(new Date(Date.now() + 1_000), { pageSize: 5 });
      expect((await riskIncidents(s.orgId)).map((i) => i.title)).toEqual(['High risk host: web-2']);
    } finally {
      Object.assign(limits, before);
    }
  });

  it('noise that goes on does not keep the recovery job from the sums', async () => {
    const s = await setup();
    await enable(s);
    const before = { ...limits };
    // Every computation counts as slow, and jobs have no share left at all.
    Object.assign(limits, { history: 10, slowMs: -1, sharePerMinuteMs: 0 });
    try {
      const rules = [];
      for (let i = 0; i < 20; i++) rules.push(await s.rule('low'));
      const hosts = 6;
      const noise = async () => {
        const ids = await record(s, times(20 * hosts, (i) => ({ rule: rules[Math.floor(i / hosts)], metadata: { host: `h${i % hosts}` } })));
        await db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('id', 'in', ids).execute();
        return evaluateRisk(s.orgId, ids);
      };
      // The first jobs find out which hosts are too many to read; from then on they read none.
      for (let i = 0; i < hosts + 1; i++) await noise();
      const later = await noise();
      expect(later.deferred).toBe(hosts);
      await sweepRisk(new Date(Date.now() + 1_000));
      await noise();
      expect((await riskIncidents(s.orgId)).map((i) => i.title).sort()).toEqual(times(hosts, (i) => `High risk host: h${i}`));
    } finally {
      Object.assign(limits, before);
    }
  }, 120_000);

  it('forgets a reset, and the name in it, after 21 days', async () => {
    const s = await setup();
    const entity = { type: 'user' as const, value: 'mario' };
    await resetEntity({ organizationId: s.orgId, projectId: s.projectId, entity, reason: 'checked', userId: s.user.id });
    const rows = () => db.selectFrom('entity_risk_resets').select('id').where('organization_id', '=', s.orgId).execute();
    await cleanRiskData(new Date(Date.now() + 20 * DAY));
    expect(await rows()).toHaveLength(1);
    await cleanRiskData(new Date(Date.now() + 22 * DAY));
    expect(await rows()).toEqual([]);
  });

  it('does not say in a notice who a risk incident of a user is about', async () => {
    const s = await setup();
    await enable(s, { users: true });
    const rules = [];
    for (let i = 0; i < 20; i++) rules.push(await s.rule('low'));
    await batch(s, times(20, (i) => ({ rule: rules[i], metadata: { user: 'mario' } })));
    const [incident] = await riskIncidents(s.orgId);
    expect(incident.title).toBe('A user account reached the risk threshold');
    await flushNotices(s.orgId);

    const channel = await notificationChannelsService.createChannel(s.orgId, {
      name: 'ops',
      type: 'webhook',
      config: { url: 'https://example.com/hook' },
    });
    await db.insertInto('incident_channels').values({ incident_id: incident.id, channel_id: channel.id }).execute();
    const sent = vi.spyOn(webhookDispatcher, 'enqueue').mockResolvedValue(undefined as never);
    const job = vi.mocked(incidentNotificationQueue.add).mock.calls.map((c) => c[1] as any).find((j) => j.incidentId === incident.id);
    await processIncidentNotification({ id: 'j', name: 'new-incident', data: job } as never);

    expect(sent).toHaveBeenCalled();
    const out = JSON.stringify(sent.mock.calls);
    expect(out).toContain('A user account reached the risk threshold');
    expect(out).toContain(incident.id);
    expect(out).not.toContain('mario');
    const inApp = await db.selectFrom('notifications').select('title').where('organization_id', '=', s.orgId).execute();
    expect(inApp.map((n) => n.title)).toContain('A user account reached the risk threshold');
  });

  it('computes the list once a minute, until something changes it', async () => {
    const s = await setup();
    await enable(s);
    const list = () =>
      listEntities({ organizationId: s.orgId, types: ['host'], includeExcluded: false, limit: 10, offset: 0 });
    await batch(s, [{ rule: await s.rule('low'), ...host }]);
    const [first, second] = await Promise.all([list(), list()]);
    expect(first.entities[0].score).toBe(6);
    expect(second).toEqual(first);
    await batch(s, [{ rule: await s.rule('low'), ...host }]);
    expect((await list()).entities[0].score).toBe(6);
    forgetEntities(s.orgId);
    expect((await list()).entities[0].score).toBe(12);
  });
});
