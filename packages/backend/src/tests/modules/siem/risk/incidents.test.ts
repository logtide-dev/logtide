/** When the score opens or joins an incident, and what counts towards it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../database/index.js';
import { entitiesOf } from '../../../../modules/siem/grouping/entity.js';
import { groupDetections } from '../../../../modules/siem/grouping/group.js';
import { recordDetections } from '../../../../modules/siem/grouping/record.js';
import { incidentsService } from '../../../../modules/incidents/service.js';
import { createFromDetections, deleteIncident } from '../../../../modules/siem/incident-actions.js';
import { recoverPending } from '../../../../modules/siem/grouping/recover.js';
import { age, DAY, HOUR, incidentsOf, invariants, MINUTE, quietConsole, record, setup, times, type Rule, type Setup } from '../grouping/helpers.js';
import { batch, enable, evaluateRisk, IP, riskIncidents, riskKeys, score } from './helpers.js';

async function rules(s: Setup, n: number, level: 'low' | 'medium' | 'high' | 'critical' = 'low') {
  const found: Rule[] = [];
  for (let i = 0; i < n; i++) found.push(await s.rule(level, `Rule ${i}`));
  return found;
}

const on = (rs: Rule[], n: number, extra: Record<string, unknown>) => times(n, (i) => ({ rule: rs[i % rs.length], ...extra }));
const host = (name = 'web-1') => ({ metadata: { host: name } });
const resolve = (s: Setup, id: string) => incidentsService.update(id, s.orgId, { status: 'resolved' }, s.user.id);

describe('risk score incidents', () => {
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  it('does nothing until somebody turns it on', async () => {
    const s = await setup();
    await batch(s, on(await rules(s, 20), 20, { ip: IP }));
    expect(await incidentsOf(s.orgId)).toEqual([]);
  });

  it('counts only what was recorded after it was turned on', async () => {
    const s = await setup();
    const rs = await rules(s, 20);
    await batch(s, on(rs, 16, { ip: IP }), { ago: HOUR });
    await enable(s, { since: new Date(Date.now() - MINUTE) });
    await batch(s, [{ rule: rs[16], ip: IP }, { rule: rs[17], ip: IP }]);
    expect(await incidentsOf(s.orgId)).toEqual([]);
    expect((await score(s, 'ip', IP)).score).toBe(12);
  });

  it('20 low signals from 20 rules open one incident, once', async () => {
    const s = await setup();
    await enable(s);
    const ids = await batch(s, on(await rules(s, 20), 20, { ip: IP }));
    const [incident, ...others] = await incidentsOf(s.orgId);
    expect(others).toEqual([]);
    expect(incident).toMatchObject({
      title: `High risk address: ${IP}`, source: 'sigma', severity: 'high', status: 'open', detection_count: 20,
      project_id: s.projectId, description: expect.stringContaining('The risk score reached 120 (threshold 100).'),
    });
    expect(await riskKeys(s.orgId)).toEqual([{ grouping_key: `risk:ip:${IP}`, incident_id: incident.id }]);
    // The job running again, or the recovery job, changes nothing.
    await evaluateRisk(s.orgId, ids);
    await evaluateRisk(s.orgId, ids);
    expect(await incidentsOf(s.orgId)).toHaveLength(1);
    expect(await invariants(s.orgId, 20)).toEqual([]);
    // What comes next joins it.
    await batch(s, [{ rule: await s.rule('low'), ip: IP }]);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([21]);
    expect(await invariants(s.orgId, 21)).toEqual([]);
  });

  it('20 low signals from 4 rules open nothing', async () => {
    const s = await setup();
    await enable(s);
    await batch(s, on(await rules(s, 4), 20, { ip: IP }));
    expect(await incidentsOf(s.orgId)).toEqual([]);
  });

  it('300 medium alerts of one rule stay under the threshold', async () => {
    const s = await setup();
    await enable(s);
    await batch(s, on(await rules(s, 1, 'medium'), 300, host()));
    expect(await riskKeys(s.orgId)).toEqual([]);
    expect(await riskIncidents(s.orgId)).toEqual([]);
    expect((await score(s, 'host', 'web-1')).score).toBe(94);
  });

  it('50 medium alerts of 5 rules join the incident that already concerns the host', async () => {
    const s = await setup();
    await enable(s);
    await batch(s, on(await rules(s, 5, 'medium'), 50, host()));
    const all = await incidentsOf(s.orgId);
    expect((await score(s, 'host', 'web-1')).score).toBeGreaterThanOrEqual(100);
    expect(await riskIncidents(s.orgId)).toEqual([]);
    const [key] = await riskKeys(s.orgId);
    expect(key.grouping_key).toBe('risk:host:web-1');
    expect(all.map((i) => i.id)).toContain(key.incident_id);
    expect(await invariants(s.orgId, 50)).toEqual([]);
  });

  it('one critical detection does not open an incident for every entity it names', async () => {
    const s = await setup();
    await enable(s, { users: true });
    await batch(s, [{ rule: await s.rule('critical'), ip: IP, metadata: { host: 'web-1', user: 'mario' } }]);
    const [incident, ...others] = await incidentsOf(s.orgId);
    expect(others).toEqual([]);
    // Only the attacker's: for the host and the user it is somebody else's incident.
    expect((await riskKeys(s.orgId)).map((k) => [k.grouping_key, k.incident_id])).toEqual([[`risk:ip:${IP}`, incident.id]]);
    // Closed: none of them opens it again.
    await resolve(s, incident.id);
    const ids = (await db.selectFrom('detection_events').select('id').where('organization_id', '=', s.orgId).execute()).map((r) => r.id);
    await evaluateRisk(s.orgId, ids);
    expect(await incidentsOf(s.orgId)).toHaveLength(1);
  });

  it('a critical recorded late still opens', async () => {
    const s = await setup();
    await enable(s);
    const ids = await record(s, [{ rule: await s.rule('critical'), ...host() }], { ago: 3 * DAY });
    await db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('organization_id', '=', s.orgId).execute();
    await evaluateRisk(s.orgId, ids);
    expect(await riskIncidents(s.orgId)).toHaveLength(1);
  });

  it('two workers never open two incidents for one entity, nor for two that share what happened', async () => {
    for (let round = 0; round < 3; round++) {
      const s = await setup();
      await enable(s);
      const rs = await rules(s, 24);
      const hits = rs.map((rule) => ({ rule, ip: IP, ...host() }));
      const first = await record(s, hits.slice(0, 12));
      const second = await record(s, hits.slice(12));
      await db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('organization_id', '=', s.orgId).execute();
      await Promise.all([evaluateRisk(s.orgId, first), evaluateRisk(s.orgId, second), evaluateRisk(s.orgId, [...first, ...second])]);
      expect(await incidentsOf(s.orgId)).toHaveLength(1);
      expect((await riskKeys(s.orgId)).map((k) => k.grouping_key)).toEqual([`risk:ip:${IP}`]);
      expect((await incidentsOf(s.orgId))[0].detection_count).toBe(24);
    }
  });

  it('the recovery job looks again at what was never evaluated', async () => {
    const s = await setup();
    await enable(s);
    await record(s, on(await rules(s, 20), 20, host()), { ago: 5 * MINUTE });
    await db.updateTable('detection_events').set({ grouping_state: 'apart' }).where('organization_id', '=', s.orgId).execute();
    await recoverPending();
    await recoverPending();
    expect(await riskIncidents(s.orgId)).toHaveLength(1);
  });

  it('joins a campaign the address is part of', async () => {
    const s = await setup();
    await enable(s);
    const spray = await s.rule('high', 'Spray');
    await batch(s, times(6, (i) => ({ rule: spray, ip: `81.2.69.${10 + i}` })));
    const [campaign] = await incidentsOf(s.orgId);
    await batch(s, on(await rules(s, 12), 12, { ip: '81.2.69.10' }));
    expect(await incidentsOf(s.orgId)).toHaveLength(1);
    expect((await riskKeys(s.orgId)).map((k) => k.incident_id)).toContain(campaign.id);
    expect(await invariants(s.orgId, 18)).toEqual([]);
  });

  it('after closing, earlier detections no longer count', async () => {
    const s = await setup();
    await enable(s);
    const rs = await rules(s, 20);
    await batch(s, on(rs, 20, host()));
    const [first] = await riskIncidents(s.orgId);
    await resolve(s, first.id);
    expect((await score(s, 'host', 'web-1')).score).toBe(0);
    await batch(s, on(rs, 16, host()));
    expect(await incidentsOf(s.orgId)).toHaveLength(1);
    expect((await score(s, 'host', 'web-1')).score).toBe(96);
    await batch(s, [{ rule: rs[16], ...host() }]);
    const second = (await riskIncidents(s.orgId)).find((i) => i.id !== first.id)!;
    expect(second).toMatchObject({ previous_incident_id: first.id, detection_count: 17 });
  });

  it('a false positive takes its points away at once and opens nothing again', async () => {
    const s = await setup();
    await enable(s);
    const rs = await rules(s, 20);
    await batch(s, on(rs, 20, { ip: IP }));
    const [incident] = await riskIncidents(s.orgId);
    await incidentsService.update(incident.id, s.orgId, { status: 'false_positive' }, s.user.id);
    expect((await score(s, 'ip', IP)).score).toBe(0);
    // The same rules are silenced for a day, for the score too.
    await batch(s, on(rs, 20, { ip: IP }));
    expect((await score(s, 'ip', IP)).score).toBe(0);
    expect(await incidentsOf(s.orgId)).toHaveLength(1);
  });

  it('muted, quiet and test detections count nothing', async () => {
    const s = await setup();
    await enable(s);
    const quiet = await s.rule('critical', 'Quiet');
    await db.updateTable('sigma_rules').set({ quiet_until: new Date(Date.now() + DAY) }).where('id', '=', quiet.id).execute();
    await batch(s, [{ rule: quiet, ...host() }]);
    const detector = await db
      .insertInto('detectors')
      .values({ organization_id: s.orgId, project_id: s.projectId, type: 'impossible_travel', name: 'Travel', state: 'test' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const log = { id: crypto.randomUUID(), service: 'sshd', level: 'info', message: 'login', metadata: { host: 'web-1' }, time: new Date() };
    const { ids } = await recordDetections({
      organizationId: s.orgId, projectId: s.projectId, logs: [log],
      matches: [{ logIndex: 0, source: { kind: 'detector', detectorId: detector.id }, ruleTitle: 'Travel', ruleLevel: 'critical' }],
      entities: () => entitiesOf(log, { proxies: [] }),
    });
    await evaluateRisk(s.orgId, ids.filter((id): id is string => id !== null));
    expect(await incidentsOf(s.orgId)).toEqual([]);
    expect((await score(s, 'host', 'web-1')).score).toBe(0);
  });

  it('keeps the label of the closed incidents whose rules it names', async () => {
    const s = await setup();
    await enable(s);
    const rs = await rules(s, 20);
    const ids = await batch(s, rs.slice(0, 10).map((rule) => ({ rule, ip: IP, ...host() })));
    const id = await createFromDetections({ organizationId: s.orgId, detectionIds: ids }, { userId: s.user.id });
    await db.updateTable('incidents').set({ tlp: 'RED' }).where('id', '=', id).execute();
    await resolve(s, id);
    // The same host again. The closed incident was about the address: what was in it counts nothing
    // but keeps its number, so the same rules bring less the second time.
    await batch(s, [...rs, ...rs].map((rule) => ({ rule, ...host() })));
    expect(await riskIncidents(s.orgId)).toMatchObject([{ title: 'High risk host: web-1', tlp: 'RED' }]);
  });

  it('an incident opened by hand counts for what it holds, and closing it resets', async () => {
    const s = await setup();
    await enable(s);
    const rs = await rules(s, 20);
    const ids = await batch(s, on(rs, 10, host()));
    const id = await createFromDetections({ organizationId: s.orgId, detectionIds: ids }, { userId: s.user.id });
    await batch(s, rs.slice(10).map((rule) => ({ rule, ...host() })));
    expect(await incidentsOf(s.orgId)).toHaveLength(1);
    expect(await riskKeys(s.orgId)).toEqual([{ grouping_key: 'risk:host:web-1', incident_id: id }]);
    await resolve(s, id);
    expect((await score(s, 'host', 'web-1')).score).toBe(0);
  });

  it('deleted incidents take their detections out of the score', async () => {
    const s = await setup();
    await enable(s);
    await batch(s, on(await rules(s, 20), 20, host()));
    const [incident] = await riskIncidents(s.orgId);
    await deleteIncident(s.orgId, incident.id, { userId: s.user.id });
    expect((await score(s, 'host', 'web-1')).score).toBe(0);
  });

  it('an entity with an open incident keeps joining it, however old', async () => {
    const s = await setup();
    await enable(s);
    await batch(s, on(await rules(s, 20), 20, host()));
    const [incident] = await riskIncidents(s.orgId);
    await age(s.orgId, incident.id, { created: 20 * DAY, lastEvent: 10 * DAY });
    await batch(s, [{ rule: await s.rule('low'), ...host() }]);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([21]);
  });

  it('gives the same score whatever the order of arrival', async () => {
    const results: number[] = [];
    for (const reversed of [false, true]) {
      const s = await setup();
      await enable(s);
      const rs = await rules(s, 3, 'medium');
      const list = times(9, (i) => ({ hit: { rule: rs[i % 3], ...host() }, ago: (i + 1) * 2 * HOUR }));
      for (const { hit, ago } of reversed ? [...list].reverse() : list) await batch(s, [hit], { ago });
      results.push((await score(s, 'host', 'web-1')).score);
    }
    expect(results[0]).toBeGreaterThan(0);
    expect(results[1]).toBe(results[0]);
  });

  it('takes the alerts of an external security tool, and leaves monitoring tools out', async () => {
    const s = await setup();
    await enable(s);
    // An incident of a monitoring tool about the same host is not the entity's.
    const monitoring = await db
      .insertInto('incidents')
      .values({ organization_id: s.orgId, project_id: s.projectId, title: 'Grafana: web-1 down', severity: 'critical', source: 'external' })
      .returning('id')
      .executeTakeFirstOrThrow();
    expect((await score(s, 'host', 'web-1')).score).toBe(0);

    const receiver = await db
      .insertInto('receivers')
      .values({ project_id: s.projectId, name: 'Wazuh', adapter_type: 'wazuh', token_hash: crypto.randomUUID() })
      .returning('id')
      .executeTakeFirstOrThrow();
    const wazuh = await db
      .insertInto('external_rules')
      .values({ organization_id: s.orgId, project_id: s.projectId, receiver_id: receiver.id, external_id: '5710', title: 'Rootkit', severity: 'critical' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const log = { id: crypto.randomUUID(), service: 'wazuh', level: 'error', message: 'rootkit', metadata: { host: 'web-1' }, time: new Date() };
    const { ids } = await recordDetections({
      organizationId: s.orgId, projectId: s.projectId, logs: [log],
      matches: [{ logIndex: 0, source: { kind: 'external', externalRuleId: wazuh.id }, ruleTitle: 'Rootkit', ruleLevel: 'critical' }],
      entities: () => entitiesOf(log, { proxies: [] }),
    });
    await groupDetections(ids.filter((id): id is string => id !== null), s.orgId);
    expect((await score(s, 'host', 'web-1')).score).toBe(100);
    const [key] = await riskKeys(s.orgId);
    expect(key.grouping_key).toBe('risk:host:web-1');
    expect(key.incident_id).not.toBe(monitoring.id);
    expect(await incidentsOf(s.orgId)).toHaveLength(2);
  });

  it('a long or hostile name is one entity like any other', async () => {
    const s = await setup();
    await enable(s);
    const name = `<img src=x onerror=alert(1)>'; drop table logs; -- "\\ %_ ${'é'.repeat(400)}`;
    await batch(s, on(await rules(s, 20), 20, host(name)));
    const [incident] = await riskIncidents(s.orgId);
    expect(incident.title.length).toBeLessThanOrEqual(500);
    const [key] = await riskKeys(s.orgId);
    expect(key.grouping_key).toMatch(/^risk:host:sha256:[0-9a-f]{64}$/);
    const stored = name.toLowerCase().slice(0, 256).trim();
    expect((await score(s, 'host', stored)).score).toBe(120);
  });
});
