import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { hardDeleteProject } from '../../../modules/organizations/purge.js';
import { digestGenerator } from '../../../modules/digests/generator.js';
import { dashboardService } from '../../../modules/dashboard/service.js';
import { SiemDashboardService } from '../../../modules/siem/dashboard-service.js';
import { SiemService } from '../../../modules/siem/service.js';
import { estimateException } from '../../../modules/siem/exception-tools.js';
import { setRuleState } from '../../../modules/sigma/rule-state.js';
import { testSummaries } from '../../../modules/sigma/rule-test-summary.js';
import { processSigmaDetection } from '../../../queue/jobs/sigma-detection.js';
import { processIncidentAutoGrouping } from '../../../queue/jobs/incident-autogrouping.js';
import { createTestContext, createTestSigmaRule } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';

const queueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock('../../../queue/connection.js', async (orig) => ({
  ...((await orig()) as object),
  createQueue: vi.fn(() => ({ add: queueAdd })),
}));

let app: FastifyInstance;
beforeAll(async () => {
  app = await build({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  queueAdd.mockClear();
});

async function setup() {
  const ctx = await createTestContext();
  const orgId = ctx.organization.id;
  const projectId = ctx.project.id;
  const token = (await createTestSession(ctx.user.id)).token;
  const rule = async (title: string, state: 'test' | 'production', word = title) => {
    const row = await createTestSigmaRule({
      organizationId: orgId, projectId, title, level: 'critical', logsource: {},
      detection: { selection: { 'message|contains': word }, condition: 'selection' },
      emailRecipients: ['sec@example.com'],
    });
    await db
      .updateTable('sigma_rules')
      .set({ state, state_changed_at: new Date(Date.now() - 3_600_000), mitre_techniques: ['T1110'], mitre_tactics: ['credential-access'] })
      .where('id', '=', row.id)
      .execute();
    return row.id;
  };
  return {
    ...ctx, orgId, projectId, rule,
    get: (url: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } }),
    detect: (messages: string[], job: object = {}) =>
      processSigmaDetection({
        data: {
          organizationId: orgId,
          projectId,
          logs: messages.map((message, i) => ({
            id: crypto.randomUUID(), message, level: 'error', service: 'api', time: new Date(),
            metadata: { client_ip: `203.0.113.${i + 1}` },
          })),
        },
        ...job,
      }),
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const real = (s: Setup) => db.selectFrom('detection_events').selectAll().where('organization_id', '=', s.orgId).execute();
const inTest = (s: Setup) => db.selectFrom('test_detections').selectAll().where('organization_id', '=', s.orgId).execute();
const incidents = (s: Setup) => db.selectFrom('incidents').selectAll().where('organization_id', '=', s.orgId).execute();

describe('detections of rules in test', () => {
  it('are recorded apart, open nothing and notify nobody', async () => {
    const s = await setup();
    const id = await s.rule('probe', 'test');
    await s.detect(Array.from({ length: 6 }, () => 'a probe'));
    await processIncidentAutoGrouping({});

    expect(await real(s)).toEqual([]);
    expect(await incidents(s)).toEqual([]);
    expect(queueAdd).not.toHaveBeenCalled();
    const rows = await inTest(s);
    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatchObject({
      sigma_rule_id: id, project_id: s.projectId, severity: 'critical', service: 'api', log_message: 'a probe',
      primary_entity_type: 'ip',
    });
    expect(rows[0].grouping_key).toMatch(/^ip:203\.0\.113\./);
    const rule = await db.selectFrom('sigma_rules').select('last_fired_at').where('id', '=', id).executeTakeFirstOrThrow();
    // Not a firing: "last fired" and "never fired" are about production.
    expect(rule.last_fired_at).toBeNull();
  });

  it('never join the incident of a rule in production on the same log', async () => {
    const s = await setup();
    const test = await s.rule('probe', 'test');
    const production = await s.rule('attack', 'production', 'probe');
    await s.detect(['a probe']);
    expect((await real(s)).map((d) => d.sigma_rule_id)).toEqual([production]);
    expect((await inTest(s)).map((d) => d.sigma_rule_id)).toEqual([test]);
    const [incident] = await incidents(s);
    expect(incident).toMatchObject({ detection_count: 1 });
    expect(JSON.stringify([incident, queueAdd.mock.calls])).not.toContain(test);
  });

  it('are stored once when the job runs again', async () => {
    const s = await setup();
    await s.rule('probe', 'test');
    const job = {
      id: 'job-1', timestamp: Date.now(),
      data: { organizationId: s.orgId, projectId: s.projectId, logs: [{ id: crypto.randomUUID(), message: 'probe', service: 'api', level: 'error' }] },
    };
    await processSigmaDetection(job);
    await processSigmaDetection(job);
    expect(await inTest(s)).toHaveLength(1);
  });

  it('a rule moved to test while its logs wait in the queue already counts as test', async () => {
    const s = await setup();
    const id = await s.rule('probe', 'production');
    const { recordDetections } = await import('../../../modules/siem/grouping/record.js');
    await setRuleState([id], 'test', { organizationId: s.orgId, userId: null });
    const outcome = await recordDetections({
      organizationId: s.orgId, projectId: s.projectId,
      logs: [{ id: crypto.randomUUID(), message: 'probe' }],
      matches: [{ logIndex: 0, sigmaRuleId: id, ruleTitle: 'probe', ruleLevel: 'critical' }],
      entities: () => ({ primary: { type: 'service', value: 'api', isPublicIp: false }, all: [] }),
    });
    expect(outcome).toEqual({ ids: [null], testIds: [expect.any(String)], silent: [true] });
    expect(await real(s)).toEqual([]);
    expect(await inTest(s)).toHaveLength(1);
  });

  it('are in no total: overview, dashboards, aggregates, digest, lists', async () => {
    const s = await setup();
    const production = await s.rule('attack', 'production');
    const test = await s.rule('probe', 'test');
    await s.detect(['an attack', 'a probe', 'a probe', 'a probe']);

    const stats = await new SiemDashboardService(db).getDashboardStats({ organizationId: s.orgId, timeRange: '24h' });
    expect(stats.totalDetections).toBe(1);
    expect(stats.topThreats.map((t) => t.ruleId)).toEqual([production]);
    expect(stats.mitreHeatmap.reduce((n, c) => n + c.count, 0)).toBe(1);
    expect(stats.timeline.reduce((n, b) => n + b.count, 0)).toBe(1);

    for (const view of ['detection_events_hourly_stats', 'detection_events_daily_stats', 'detection_events_rule_stats']) {
      const { rows } = await sql<{ n: number }>`
        SELECT COALESCE(SUM(detection_count), 0)::int AS n FROM ${sql.table(view)} WHERE organization_id = ${s.orgId}`.execute(db);
      expect(rows[0].n, view).toBe(1);
    }

    const events = JSON.stringify(await dashboardService.getTimelineEvents(s.orgId, s.projectId));
    expect(events).not.toContain('"detections":4');

    const digest = await (digestGenerator as any).calculateSecuritySummary(s.orgId, {
      from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 60_000),
    });
    expect(JSON.stringify(digest)).not.toContain('probe');

    const listed = await new SiemService(db).getDetectionEvents({ organizationId: s.orgId });
    expect(listed.map((d) => d.sigmaRuleId)).toEqual([production]);

    const plain = (await s.get(`/api/v1/siem/detections?organizationId=${s.orgId}`)).json();
    expect(plain.total).toBe(1);
    expect(JSON.stringify(plain)).not.toContain(test);
  });

  it('are always shown as test: with the filter, in groups and on the rule', async () => {
    const s = await setup();
    await s.rule('attack', 'production');
    const id = await s.rule('probe', 'test');
    await s.detect(['an attack', 'a probe', 'a probe']);

    const list = (await s.get(`/api/v1/siem/detections?organizationId=${s.orgId}&test=true`)).json();
    expect(list.total).toBe(2);
    expect(list.detections.every((d: any) => d.isTest === true && d.sigmaRuleId === id && d.incidentId === null)).toBe(true);
    const filtered = (await s.get(`/api/v1/siem/detections?organizationId=${s.orgId}&test=true&entityType=ip&entityValue=203.0.113.2`)).json();
    expect(filtered.total).toBe(1);
    const groups = (await s.get(`/api/v1/siem/detections/groups?organizationId=${s.orgId}&test=true`)).json();
    expect(groups.groups.reduce((n: number, g: any) => n + g.count, 0)).toBe(2);

    const matches = (query: string) => s.get(`/api/v1/sigma/rules/${id}/matches?organizationId=${s.orgId}${query}`);
    expect((await matches('')).json().total).toBe(0);
    expect((await matches('&test=true')).json()).toMatchObject({ total: 2, matches: [{ isTest: true }, { isTest: true }] });
    const rule = (await s.get(`/api/v1/sigma/rules/${id}?organizationId=${s.orgId}`)).json().rule;
    expect(rule).toMatchObject({ hits7d: 0, testHits7d: 2 });
  });

  it('are what an exception of a rule in test is estimated on', async () => {
    const s = await setup();
    const id = await s.rule('probe', 'test');
    await s.detect(['a probe', 'a probe']);
    const estimate = await estimateException(s.orgId, id, [{ field: 'entity.ip', operator: 'equals', values: ['203.0.113.1'] }]);
    expect(estimate).toMatchObject({ scanned: 2, excluded: 1 });
  });

  it('stay in their organization and go away with the project and the rule', async () => {
    const s = await setup();
    const other = await setup();
    const id = await s.rule('probe', 'test');
    await s.detect(['a probe']);
    expect((await other.get(`/api/v1/siem/detections?organizationId=${s.orgId}&test=true`)).statusCode).toBe(403);
    expect((await other.get(`/api/v1/siem/detections?organizationId=${other.orgId}&test=true&ruleId=${id}`)).json().total).toBe(0);
    expect(await testSummaries(other.orgId, [id])).toEqual([]);

    await db.deleteFrom('sigma_rules').where('id', '=', id).execute();
    expect(await inTest(s)).toEqual([]);
    await s.rule('probe', 'test');
    await s.detect(['a probe']);
    await hardDeleteProject(s.projectId);
    expect(await inTest(s)).toEqual([]);
  });
});

describe('one source for each detection made in test', () => {
  it('is held by the database: never none, never two', async () => {
    const s = await setup();
    const rule = await s.rule('probe', 'test');
    const detector = await db
      .insertInto('detectors')
      .values({ organization_id: s.orgId, type: 'impossible_travel', name: 'Travel', state: 'test' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const insert = (source: { sigma_rule_id: string | null; detector_id?: string }) =>
      db
        .insertInto('test_detections')
        .values({
          time: new Date(), organization_id: s.orgId, project_id: s.projectId, ...source, log_id: crypto.randomUUID(),
          severity: 'high', rule_title: 'x', rule_description: null, mitre_tactics: null, mitre_techniques: null,
          service: 'api', log_level: 'info', log_message: 'x', trace_id: null, matched_fields: null,
        })
        .execute();
    await insert({ sigma_rule_id: rule });
    await insert({ sigma_rule_id: null, detector_id: detector.id });
    await expect(insert({ sigma_rule_id: null })).rejects.toThrow(/test_detections_one_source/);
    await expect(insert({ sigma_rule_id: rule, detector_id: detector.id })).rejects.toThrow(/test_detections_one_source/);
    const both = (await s.get(`/api/v1/siem/detections?organizationId=${s.orgId}&test=true`)).json();
    expect(both.detections.map((d: any) => d.sourceKind).sort()).toEqual(['detector', 'sigma']);
  });
});

describe('summary before production', () => {
  it('counts since the rule entered test, by service, with the incidents it would have opened', async () => {
    const s = await setup();
    const id = await s.rule('probe', 'test');
    await s.detect(['a probe', 'a probe']);
    // From an earlier time in test.
    await db
      .insertInto('test_detections')
      .values({
        time: new Date(Date.now() - 2 * 3_600_000), organization_id: s.orgId, project_id: s.projectId, sigma_rule_id: id,
        log_id: crypto.randomUUID(), severity: 'critical', rule_title: 'probe', rule_description: null, mitre_tactics: null,
        mitre_techniques: null, service: 'old', log_level: 'error', log_message: 'x', trace_id: null, matched_fields: null,
        grouping_key: 'ip:203.0.113.99',
      })
      .execute();
    const { summary } = (await s.get(`/api/v1/sigma/rules/${id}/test-summary?organizationId=${s.orgId}`)).json();
    expect(summary).toMatchObject({
      ruleId: id, state: 'test', detections: 2, services: [{ service: 'api', detections: 2 }],
      incidents: 2, incidentsAtLeast: false,
    });
    expect(new Date(summary.since).getTime()).toBeLessThan(Date.now() - 3_000_000);
  });

  it('is zero for a rule that found nothing', async () => {
    const s = await setup();
    const id = await s.rule('probe', 'test');
    expect(await testSummaries(s.orgId, [id])).toMatchObject([{ detections: 0, services: [], lastDetectionAt: null, incidents: 0 }]);
  });
});
