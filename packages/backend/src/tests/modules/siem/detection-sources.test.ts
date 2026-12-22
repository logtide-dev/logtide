/**
 * Every reader of detections with one of each source: a Sigma rule, a detector
 * and a rule of an external tool.
 */
import crypto from 'crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { fetchPanelData } from '../../../modules/custom-dashboards/panel-data-service.js';
import { dashboardService } from '../../../modules/dashboard/service.js';
import { digestGenerator } from '../../../modules/digests/generator.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import { viewDetection } from '../../../modules/mcp/views/security.js';
import { SiemDashboardService } from '../../../modules/siem/dashboard-service.js';
import { groupedDetections, listDetections, summarizeIncident } from '../../../modules/siem/detections-query.js';
import { sourceId, type DetectionSource } from '../../../modules/siem/detection-source.js';
import { estimateException } from '../../../modules/siem/exception-tools.js';
import { entitiesOf } from '../../../modules/siem/grouping/entity.js';
import { groupDetections } from '../../../modules/siem/grouping/group.js';
import { recordDetections } from '../../../modules/siem/grouping/record.js';
import { mergeIncidents } from '../../../modules/siem/incident-actions.js';
import { sigmaExceptionsService } from '../../../modules/sigma/exceptions-service.js';
import { createTestSession } from '../../helpers/auth.js';
import { incidentsOf, invariants, quietConsole, setup, type Setup } from './grouping/helpers.js';

const IP = '81.2.69.160';
const KINDS = ['sigma', 'detector', 'external'] as const;

async function detector(s: Setup, overrides: Record<string, unknown> = {}) {
  return db
    .insertInto('detectors')
    .values({
      organization_id: s.orgId,
      project_id: s.projectId,
      type: 'impossible_travel',
      name: 'Travel',
      state: 'production',
      ...overrides,
    } as never)
    .returningAll()
    .executeTakeFirstOrThrow();
}

async function externalRule(s: Setup, title = 'Wazuh 5710') {
  const receiver = await db
    .insertInto('receivers')
    .values({ project_id: s.projectId, name: 'Wazuh', adapter_type: 'generic', token_hash: crypto.randomUUID() })
    .returning('id')
    .executeTakeFirstOrThrow();
  return db
    .insertInto('external_rules')
    .values({
      organization_id: s.orgId,
      project_id: s.projectId,
      receiver_id: receiver.id,
      external_id: '5710',
      title,
      severity: 'high',
      mitre_tactics: ['credential_access'],
      mitre_techniques: ['T1110'],
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

interface Source {
  source: DetectionSource;
  title: string;
}

async function sources(s: Setup): Promise<Record<(typeof KINDS)[number], Source>> {
  const rule = await s.rule('high', 'Sigma brute force');
  const d = await detector(s);
  const x = await externalRule(s);
  return {
    sigma: { source: { kind: 'sigma', ruleId: rule.id }, title: 'Sigma brute force' },
    detector: { source: { kind: 'detector', detectorId: d.id }, title: 'Travel' },
    external: { source: { kind: 'external', externalRuleId: x.id }, title: 'Wazuh 5710' },
  };
}

async function record(
  s: Setup,
  hits: (Source & { ip?: string; severity?: string; user?: string })[],
  job?: { id: string; queuedAt: Date }
) {
  const logs = hits.map((h) => ({
    id: crypto.randomUUID(),
    service: 'sshd',
    level: 'error',
    message: 'Failed password',
    metadata: { client_ip: h.ip ?? IP, ...(h.user && { user: h.user }) },
    time: new Date(),
  }));
  const outcome = await recordDetections({
    organizationId: s.orgId,
    projectId: s.projectId,
    logs,
    matches: hits.map((h, logIndex) => ({
      logIndex,
      source: h.source,
      ruleTitle: h.title,
      ruleLevel: h.severity ?? 'high',
      mitreTechniques: ['T1110'],
      matchedFields: { client_ip: h.ip ?? IP },
    })),
    entities: (m) => entitiesOf(logs[m.logIndex], { proxies: [] }),
    job,
  });
  return { ...outcome, logs };
}

async function recordAndGroup(s: Setup, hits: Parameters<typeof record>[1]) {
  const { ids } = await record(s, hits);
  const kept = ids.filter((id): id is string => id !== null);
  return { ids: kept, outcome: await groupDetections(kept, s.orgId) };
}

const rowsOf = (s: Setup) =>
  db.selectFrom('detection_events').selectAll().where('organization_id', '=', s.orgId).execute();

describe('detections of every source', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  async function client(userId: string) {
    const { token } = await createTestSession(userId);
    return async (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
      const res = await app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });
      return { status: res.statusCode, body: res.body ? res.json() : null };
    };
  }

  it('are stored with exactly one source column', async () => {
    const s = await setup();
    const all = await sources(s);
    await record(s, KINDS.map((k) => all[k]));
    const rows = await rowsOf(s);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect([row.sigma_rule_id, row.detector_id, row.external_rule_id].filter(Boolean)).toHaveLength(1);
    }
    expect(rows.map((r) => r.detector_id).filter(Boolean)).toEqual([sourceId(all.detector.source)]);
  });

  it('are stored once when the job runs again', async () => {
    const s = await setup();
    const all = await sources(s);
    const job = { id: crypto.randomUUID(), queuedAt: new Date() };
    const logs = [{ id: crypto.randomUUID(), service: 'sshd', level: 'error', message: 'x', metadata: { client_ip: IP }, time: new Date() }];
    const once = () =>
      recordDetections({
        organizationId: s.orgId,
        projectId: s.projectId,
        logs,
        matches: KINDS.map((k) => ({ logIndex: 0, source: all[k].source, ruleTitle: all[k].title, ruleLevel: 'high' })),
        entities: (m) => entitiesOf(logs[m.logIndex], { proxies: [] }),
        job,
      });
    const first = await once();
    const second = await once();
    expect(second.ids).toEqual(first.ids);
    expect(await rowsOf(s)).toHaveLength(3);
  });

  it('of one attacker make one incident, and every reader shows them', async () => {
    const s = await setup();
    const all = await sources(s);
    await recordAndGroup(s, KINDS.map((k) => all[k]));
    const incidents = await incidentsOf(s.orgId);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ source: 'sigma', detection_count: 3 });
    expect(await invariants(s.orgId, 3)).toEqual([]);

    const list = await listDetections({ organizationId: s.orgId }, { limit: 10, offset: 0 });
    expect(list.total).toBe(3);
    for (const kind of KINDS) {
      const id = sourceId(all[kind].source);
      const found = list.detections.find((d) => d.ruleId === id)!;
      expect(found).toMatchObject({ sourceKind: kind, ruleTitle: all[kind].title, sigmaRuleId: kind === 'sigma' ? id : null });
      expect(viewDetection(found)).toMatchObject({ sourceKind: kind, ruleId: id });
      const filtered = await listDetections({ organizationId: s.orgId, ruleIds: [id] }, { limit: 10, offset: 0 });
      expect(filtered.detections.map((d) => d.ruleId)).toEqual([id]);
      const byRule = await incidentsService.list({ organizationId: s.orgId, ruleId: id });
      expect(byRule.total).toBe(1);
    }
    expect((await incidentsService.list({ organizationId: s.orgId, ruleId: crypto.randomUUID() })).total).toBe(0);

    const grouped = await groupedDetections({ organizationId: s.orgId }, { limit: 10, offset: 0 });
    expect(grouped.total).toBe(3);
    expect(grouped.groups.map((g) => [g.sourceKind, g.ruleId, g.count]).sort()).toEqual(
      KINDS.map((k) => [k, sourceId(all[k].source), 1]).sort()
    );

    const summary = await summarizeIncident(s.orgId, incidents[0].id);
    expect(summary.rules.map((r) => [r.sourceKind, r.ruleId, r.deleted]).sort()).toEqual(
      KINDS.map((k) => [k, sourceId(all[k].source), false]).sort()
    );

    const stats = await new SiemDashboardService(db).getDashboardStats({ organizationId: s.orgId, timeRange: '24h' });
    expect(stats.totalDetections).toBe(3);
    expect(stats.topThreats.map((t) => [t.sourceKind, t.ruleId]).sort()).toEqual(
      KINDS.map((k) => [k, sourceId(all[k].source)]).sort()
    );
    expect(stats.mitreHeatmap).toContainEqual(expect.objectContaining({ technique: 'T1110', count: 3 }));

    const digest = (await digestGenerator.buildReportData(s.orgId, 'Org', 'daily')).security!;
    expect(digest.totalDetections).toBe(3);
    expect(digest.topRules.map((r) => r.ruleTitle).sort()).toEqual(KINDS.map((k) => all[k].title).sort());

    const timeline = await dashboardService.getTimelineEvents(s.orgId);
    expect(timeline.reduce((sum, t) => sum + t.detections, 0)).toBe(3);

    const panel = (await fetchPanelData(
      { type: 'detection_events', title: 'Detections', source: 'detections', projectId: null, timeRange: '24h', severity: ['critical', 'high', 'medium', 'low'] } as never,
      { organizationId: s.orgId, userId: s.user.id } as never
    )) as { totalDetections: number };
    expect(panel.totalDetections).toBe(3);
  });

  it('are added to an incident from a row of the grouped list, by rule id or by the older field', async () => {
    const s = await setup();
    const all = await sources(s);
    // Not grouped yet: a detector would open its incident at once, however low.
    await record(s, KINDS.map((k) => ({ ...all[k], severity: 'low' })));
    const owner = await client(s.user.id);
    const list = await owner('GET', `/api/v1/siem/detections/groups?organizationId=${s.orgId}`);
    expect(list.body.total).toBe(3);
    const target = await owner('POST', '/api/v1/incidents', { organizationId: s.orgId, title: 'By hand', severity: 'high' });
    const added = await owner('POST', `/api/v1/incidents/${target.body.id}/detections`, {
      organizationId: s.orgId,
      // A Sigma row can still be named by sigmaRuleId alone.
      detectionGroups: list.body.groups.map(({ ruleId, ...g }: any) => (g.sigmaRuleId ? g : { ...g, ruleId })),
    });
    expect(added).toMatchObject({ status: 200, body: { added: 3 } });
  });

  it('are kept apart after "false positive", whatever their source', async () => {
    const s = await setup();
    const all = await sources(s);
    await recordAndGroup(s, KINDS.map((k) => all[k]));
    const [incident] = await incidentsOf(s.orgId);
    await incidentsService.update(incident.id, s.orgId, { status: 'false_positive' }, s.user.id);
    const again = await recordAndGroup(s, KINDS.map((k) => all[k]));
    expect(again.outcome.muted.sort()).toEqual(again.ids.sort());
    expect(await incidentsOf(s.orgId)).toHaveLength(1);
  });

  it('take exceptions: proposed, estimated, created, listed, applied and removed', async () => {
    const s = await setup();
    const all = await sources(s);
    await recordAndGroup(s, KINDS.map((k) => all[k]));
    const [incident] = await incidentsOf(s.orgId);
    const owner = await client(s.user.id);

    const proposals = await owner('GET', `/api/v1/incidents/${incident.id}/false-positive?organizationId=${s.orgId}`);
    expect(proposals.body.proposals).toHaveLength(3);
    for (const proposal of proposals.body.proposals) {
      expect(proposal).toMatchObject({ deleted: false, estimate: { excluded: 1 } });
    }
    const marked = await owner('POST', `/api/v1/incidents/${incident.id}/false-positive`, {
      organizationId: s.orgId,
      exceptions: proposals.body.proposals.map((p: any) => ({ ruleId: p.ruleId, conditions: p.conditions })),
    });
    expect(marked.status).toBe(200);
    expect(marked.body.exceptions.map((e: any) => e.sourceKind).sort()).toEqual([...KINDS].sort());

    const listed = await owner('GET', `/api/v1/siem/exceptions?organizationId=${s.orgId}`);
    expect(listed.body.total).toBe(3);
    expect(listed.body.exceptions.map((e: any) => e.ruleTitle).sort()).toEqual(KINDS.map((k) => all[k].title).sort());

    // The Sigma job filters its own matches before storing; the others are filtered here.
    const after = await record(s, [all.detector, all.external]);
    expect(after.ids).toEqual([null, null]);
    expect((await record(s, [{ ...all.external, ip: '81.2.69.161' }])).ids[0]).not.toBeNull();

    for (const kind of KINDS) {
      const id = sourceId(all[kind].source);
      expect((await estimateException(s.orgId, id, [{ field: 'service', operator: 'equals', values: ['sshd'] }])).excluded).toBeGreaterThan(0);
      expect(await sigmaExceptionsService.countForRule(id, s.orgId)).toBe(1);
      const own = await owner('GET', `/api/v1/sigma/rules/${id}/exceptions?organizationId=${s.orgId}`);
      expect(own.body.exceptions).toHaveLength(1);
      const removed = await owner('DELETE', `/api/v1/sigma/rules/${id}/exceptions/${own.body.exceptions[0].id}?organizationId=${s.orgId}`);
      expect(removed.status).toBe(200);
    }
  });

  it('of another organization name no source', async () => {
    const s = await setup();
    const other = await setup();
    const theirs = await sources(other);
    expect((await record(s, KINDS.map((k) => theirs[k]))).ids).toEqual([null, null, null]);
  });

  it('of a detector open an incident at once, in production only', async () => {
    const s = await setup();
    const inState = async (state: string, extra: Record<string, unknown> = {}) => {
      const d = await detector(s, { state, ...extra });
      return { source: { kind: 'detector', detectorId: d.id } as const, title: state, severity: 'medium' };
    };
    // Draft and off store nothing.
    expect((await record(s, [await inState('draft'), await inState('off')])).ids).toEqual([null, null]);
    // Test stores and tells nobody.
    const test = await record(s, [await inState('test')]);
    expect(test).toMatchObject({ ids: [null], testIds: [expect.any(String)], silent: [true] });
    // One that only tells its channels opens nothing either.
    await recordAndGroup(s, [await inState('production', { opens_incident: false })]);
    expect(await incidentsOf(s.orgId)).toHaveLength(0);
    // One medium detection is under every threshold of the rules.
    await recordAndGroup(s, [await inState('production')]);
    expect(await incidentsOf(s.orgId)).toHaveLength(1);
  });

  it('leave the shared address of a detector on the incident that survives a merge', async () => {
    const s = await setup();
    const d = await detector(s);
    const source = { kind: 'detector', detectorId: d.id } as const;
    await recordAndGroup(s, [{ source, title: 'Travel', user: 'anna' }, { source, title: 'Travel', user: 'luca' }]);
    const [older, newer] = await incidentsOf(s.orgId);
    await db
      .insertInto('detector_addresses')
      .values({ organization_id: s.orgId, detector_id: d.id, ip: IP, incident_id: newer.id } as never)
      .execute();
    const merged = await mergeIncidents(s.orgId, [older.id, newer.id], { userId: s.user.id });
    const row = await db.selectFrom('detector_addresses').select('incident_id').where('organization_id', '=', s.orgId).executeTakeFirstOrThrow();
    expect(row.incident_id).toBe(merged!.targetId);
  });

  it('of impossible travel make one incident per user, never a campaign', async () => {
    const s = await setup();
    const d = await detector(s);
    const source = { kind: 'detector', detectorId: d.id } as const;
    const hit = (user: string, ip: string) => ({ source, title: 'Travel', user, ip });
    // One user from many addresses, many users, and two users behind one address.
    await recordAndGroup(s, Array.from({ length: 6 }, (_, i) => hit('mario', `81.2.71.${i + 1}`)));
    await recordAndGroup(s, Array.from({ length: 6 }, (_, i) => hit(`user${i}`, `81.2.72.${i + 1}`)));
    await recordAndGroup(s, [hit('anna', IP), hit('luca', IP)]);
    const incidents = await incidentsOf(s.orgId);
    expect(incidents).toHaveLength(9);
    expect(incidents.filter((i) => i.title.includes('many addresses'))).toEqual([]);
    expect(incidents.find((i) => i.title === 'Travel: user mario')?.detection_count).toBe(6);
  });

  it('of a volume detector are about reliability and open nothing', async () => {
    const s = await setup();
    const d = await detector(s, { type: 'log_volume', name: 'Volume' });
    await recordAndGroup(s, [{ source: { kind: 'detector', detectorId: d.id }, title: 'Volume' }]);
    expect((await rowsOf(s))[0]).toMatchObject({ category: 'reliability', grouping_state: 'apart' });
    expect(await incidentsOf(s.orgId)).toHaveLength(0);
  });

  it('of one external rule from many addresses make one campaign', async () => {
    const s = await setup();
    const x = await externalRule(s);
    const source = { kind: 'external', externalRuleId: x.id } as const;
    await recordAndGroup(s, Array.from({ length: 8 }, (_, i) => ({ source, title: 'Wazuh 5710', ip: `81.2.70.${i + 1}` })));
    const incidents = await incidentsOf(s.orgId);
    expect(incidents.map((i) => [i.title, i.detection_count])).toEqual([['Wazuh 5710 from many addresses', 8]]);
  });

  it('stay readable when their source is deleted, and go with the organization', async () => {
    const s = await setup();
    const all = await sources(s);
    await recordAndGroup(s, KINDS.map((k) => all[k]));
    await db.deleteFrom('sigma_rules').where('organization_id', '=', s.orgId).execute();
    await db.deleteFrom('detectors').where('organization_id', '=', s.orgId).execute();
    await db.deleteFrom('external_rules').where('organization_id', '=', s.orgId).execute();
    const [incident] = await incidentsOf(s.orgId);
    const summary = await summarizeIncident(s.orgId, incident.id);
    expect(summary.rules.map((r) => r.deleted)).toEqual([true, true, true]);
    await db.deleteFrom('organizations').where('id', '=', s.orgId).execute();
    expect(await rowsOf(s)).toEqual([]);
  });
});

describe('the Source filter and the name behind a source id', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  async function get(userId: string, url: string) {
    const { token } = await createTestSession(userId);
    const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
    return { status: res.statusCode, body: res.json() };
  }

  async function wazuhRule(s: Setup) {
    const receiver = await db
      .insertInto('receivers')
      .values({ project_id: s.projectId, name: 'Wazuh server', adapter_type: 'wazuh', token_hash: crypto.randomUUID() })
      .returning('id')
      .executeTakeFirstOrThrow();
    const rule = await db
      .insertInto('external_rules')
      .values({
        organization_id: s.orgId,
        project_id: s.projectId,
        receiver_id: receiver.id,
        external_id: '5712',
        title: 'sshd brute force',
        severity: 'high',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { id: rule.id, receiverId: receiver.id };
  }

  it('separates Sigma rules, detectors, Wazuh and other receivers', async () => {
    const s = await setup();
    const all = await sources(s);
    const wazuh = await wazuhRule(s);
    await record(s, [
      ...KINDS.map((k) => all[k]),
      { source: { kind: 'external', externalRuleId: wazuh.id }, title: 'sshd brute force' },
    ]);

    const of = async (source: string) => {
      const res = await get(s.user.id, `/api/v1/siem/detections/groups?organizationId=${s.orgId}&source=${source}`);
      expect(res.status).toBe(200);
      return res.body.groups.map((g: { ruleId: string }) => g.ruleId).sort();
    };
    expect(await of('sigma')).toEqual([sourceId(all.sigma.source)]);
    expect(await of('detector')).toEqual([sourceId(all.detector.source)]);
    expect(await of('wazuh')).toEqual([wazuh.id]);
    expect(await of('external')).toEqual([sourceId(all.external.source)]);
    expect(await of('sigma,detector')).toEqual([sourceId(all.sigma.source), sourceId(all.detector.source)].sort());
    const bad = await get(s.user.id, `/api/v1/siem/detections/groups?organizationId=${s.orgId}&source=nope`);
    expect(bad.status).toBe(400);

    // Only Wazuh makes detections: without its receiver a rule is still one of Wazuh.
    await db.deleteFrom('receivers').where('id', '=', wazuh.receiverId).execute();
    expect(await of('wazuh')).toEqual([wazuh.id]);
  });

  it('names a source of the organization only, for its members only', async () => {
    const s = await setup();
    const all = await sources(s);
    for (const kind of KINDS) {
      const id = sourceId(all[kind].source);
      const res = await get(s.user.id, `/api/v1/siem/detection-sources/${id}?organizationId=${s.orgId}`);
      expect(res).toEqual({ status: 200, body: { kind, title: all[kind].title } });
    }
    const id = sourceId(all.detector.source);
    const other = await setup();
    expect((await get(other.user.id, `/api/v1/siem/detection-sources/${id}?organizationId=${s.orgId}`)).status).toBe(403);
    expect((await get(other.user.id, `/api/v1/siem/detection-sources/${id}?organizationId=${other.orgId}`)).status).toBe(404);
    const anonymous = await app.inject({ method: 'GET', url: `/api/v1/siem/detection-sources/${id}?organizationId=${s.orgId}` });
    expect(anonymous.statusCode).toBe(401);
  });
});
