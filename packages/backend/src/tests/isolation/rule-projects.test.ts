import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('../../modules/sigma/github-client.js', async (orig) => ({
  ...((await orig()) as object),
  sigmahqClient: { getLatestCommit: vi.fn(async () => 'c1'), fetchRule: vi.fn(async () => '') },
}));

import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import { build } from '../../server.js';
import { alertsService } from '../../modules/alerts/service.js';
import { baselineCalculator } from '../../modules/alerts/baseline-calculator.js';
import { notificationsService } from '../../modules/notifications/service.js';
import { previewTravel } from '../../modules/siem/detectors/travel/analyst.js';
import { travelConfigSchema } from '../../modules/siem/detectors/travel/config.js';
import { SigmaDetectionEngine } from '../../modules/sigma/detection-engine.js';
import { computeProjectReadiness } from '../../modules/sigma/logsource/readiness.js';
import { createTestAlertRule, createTestLog, createTestSigmaRule, truncateAllTables } from '../helpers/index.js';
import { createTestSession } from '../helpers/auth.js';
import { getRuleRow, setRuleLifecycle } from '../modules/alerts/lifecycle-test-helpers.js';
import { createIsolatedTenants, type IsolatedTenants } from './helpers.js';

const YAML = 'title: Finds a needle\nlogsource: {}\ndetection:\n  s:\n    message|contains: needle\n  condition: s\n';

let app: FastifyInstance;
let t: IsolatedTenants;
let own: string;
let other: string;
let headers: { authorization: string };

beforeAll(async () => {
  app = await build({ logger: false });
  await app.ready();
});
afterAll(() => app.close());
beforeEach(async () => {
  await truncateAllTables();
  t = await createIsolatedTenants();
  own = t.orgA.projects[0].id;
  other = t.orgB.projects[0].id;
  headers = { authorization: `Bearer ${(await createTestSession(t.orgA.ownerUserId)).token}` };
});
afterEach(() => vi.restoreAllMocks());

const post = (url: string, body: object) =>
  app.inject({ method: 'POST', url: `/api/v1${url}`, headers, payload: { organizationId: t.orgA.id, ...body } });
const get = (url: string) => app.inject({ method: 'GET', url: `/api/v1${url}?organizationId=${t.orgA.id}`, headers });
const write = async (projectId: string, message: string) =>
  (await reservoir.ingestReturning([{ time: new Date(), projectId, service: 'web', level: 'error', message, metadata: {} }])).rows[0].id;

const ruleOn = () =>
  createTestSigmaRule({
    organizationId: t.orgA.id, projectId: other, logsource: {},
    detection: { s: { 'message|contains': 'needle' }, condition: 's' },
  });

describe('the project of a Sigma rule is one of its organization', () => {
  it('at import and synchronization', async () => {
    for (const [url, body] of [
      ['/sigma/import', { yaml: YAML }],
      ['/sigma/sync', { selection: { rules: ['rules/linux/a.yml'] }, autoCreateAlerts: true }],
    ] as const) {
      const answer = await post(url, { ...body, projectId: other });
      expect([answer.statusCode, answer.json()]).toEqual([404, { error: 'Project not found' }]);
    }
    for (const table of ['sigma_rules', 'alert_rules'] as const) {
      expect(await db.selectFrom(table).select('id').where('organization_id', '=', t.orgA.id).execute()).toEqual([]);
    }
    expect((await post('/sigma/import', { yaml: YAML, projectId: own })).statusCode).toBe(200);
  });

  it('for its samples', async () => {
    const logId = await write(other, 'a needle');
    const rule = await ruleOn();
    const samples = `/sigma/rules/${rule.id}/samples`;
    expect((await post(samples, { logId, shouldMatch: true })).statusCode).toBe(400);
    expect((await post(samples, { logId, projectId: other, shouldMatch: true })).statusCode).toBe(404);
    expect((await post(samples, { logId, projectId: own, shouldMatch: true })).statusCode).toBe(404);
    expect((await get(samples)).json().samples).toEqual([]);

    const pasted = await post(samples, { log: 'a needle', shouldMatch: true });
    expect(pasted.json().sample).toMatchObject({ projectId: null, passed: true });
    const mine = await write(own, 'a needle');
    expect((await post(samples, { logId: mine, projectId: own, shouldMatch: true })).json().sample).toMatchObject({ projectId: own, passed: true });
    expect((await post(`${samples}/run`, {})).statusCode).toBe(200);
  });

  it('for its preview, evaluation, readiness and pages', async () => {
    await write(other, 'a needle');
    const rule = await ruleOn();
    expect((await post(`/sigma/rules/${rule.id}/preview`, { range: '24h' })).json()).toMatchObject({ scanned: 0, matches: 0, samples: [] });

    const log = { message: 'a needle', service: 'web' };
    for (const organizationId of [t.orgA.id, t.orgB.id]) {
      const found = await SigmaDetectionEngine.evaluateBatch([log], organizationId, organizationId === t.orgA.id ? own : other);
      expect([...found.values()].some((r) => r.matched)).toBe(false);
    }
    await computeProjectReadiness(t.orgB.id, other, new Date());
    await computeProjectReadiness(t.orgA.id, own, new Date());
    expect(await db.selectFrom('sigma_rule_readiness').select('sigma_rule_id').where('sigma_rule_id', '=', rule.id).execute()).toEqual([]);

    const detail = await get(`/sigma/rules/${rule.id}`);
    expect(detail.statusCode).toBe(200);
    const { name } = await db.selectFrom('projects').select('name').where('id', '=', other).executeTakeFirstOrThrow();
    expect(detail.body).not.toContain(name);
    expect((await get(`/sigma/rules/${rule.id}/test-summary`)).statusCode).toBe(200);
    expect((await get('/sigma/rules')).statusCode).toBe(200);
  });
});

describe('the project of an alert rule is one of its organization', () => {
  const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);
  const historyOf = (id: string) => db.selectFrom('alert_history').select('log_count').where('rule_id', '=', id).execute();
  const logs = async (projectId: string) => {
    for (let i = 0; i < 3; i++) {
      await createTestLog({ projectId, level: 'error', message: 'a needle', time: new Date(NOW.getTime() - 60_000) });
    }
  };

  it('at every evaluation, also after a change of the rule', async () => {
    await logs(other);
    await logs(own);
    const stored = await createTestAlertRule({ organizationId: t.orgA.id, projectId: other, threshold: 1 });
    const mine = await createTestAlertRule({ organizationId: t.orgA.id, projectId: own, threshold: 1 });
    const count = vi.spyOn(reservoir, 'count');
    const fired = await alertsService.checkAlertRules({ now: NOW });
    expect(fired.map((r) => r.rule_id)).toEqual([mine.id]);
    expect(count.mock.calls.map(([params]) => params.projectId).flat()).toEqual([own]);
    expect(await historyOf(stored.id)).toEqual([]);

    const patch = await app.inject({
      method: 'PUT', url: `/api/v1/alerts/${stored.id}`, headers, query: { organizationId: t.orgA.id },
      payload: { query: 'needle' },
    });
    expect(patch.statusCode).toBe(200);
    expect((await getRuleRow(stored.id)).query).toBe('needle');
    await alertsService.checkAlertRules({ now: new Date(NOW.getTime() + 60_000) });
    expect(await historyOf(stored.id)).toEqual([]);
  });

  it('for the state and the rate of change', async () => {
    await logs(other);
    const firing = await createTestAlertRule({ organizationId: t.orgA.id, projectId: other, threshold: 1 });
    await setRuleLifecycle(firing.id, { state: 'firing', last_triggered_at: new Date(NOW.getTime() - 600_000), last_notified_at: new Date(NOW.getTime() - 600_000) });
    await createTestAlertRule({
      organizationId: t.orgA.id, projectId: other, alertType: 'rate_of_change', baselineType: 'rolling_7d_avg', deviationMultiplier: 2,
    });
    const calculate = vi.spyOn(baselineCalculator, 'calculate');
    const rate = vi.spyOn(baselineCalculator, 'getCurrentHourlyRate');
    await alertsService.checkAlertRules({ now: NOW });
    expect((await getRuleRow(firing.id)).state).toBe('ok');
    expect(calculate.mock.calls.map(([, projects]) => projects)).toEqual([[]]);
    expect(rate).not.toHaveBeenCalled();
  });

  it('in the history and the notifications', async () => {
    const stored = await createTestAlertRule({ organizationId: t.orgA.id, projectId: other });
    await db.insertInto('alert_history').values({ rule_id: stored.id, triggered_at: NOW, log_count: 3 }).execute();
    const { history } = await alertsService.getAlertHistory(t.orgA.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ projectName: null });

    for (const projectId of [other, own]) {
      await notificationsService.createNotification({
        userId: t.orgA.ownerUserId, type: 'alert', title: 'x', message: 'x', organizationId: t.orgA.id, projectId,
      });
    }
    const { notifications } = await notificationsService.getUserNotifications(t.orgA.ownerUserId);
    const names = new Map(notifications.map((n) => [n.projectId, n.projectName ?? null]));
    expect(names.get(other)).toBeNull();
    expect(names.get(own)).toEqual(expect.any(String));
  });

  it('in the preview', async () => {
    await logs(other);
    const preview = await alertsService.previewAlertRule({
      organizationId: t.orgA.id, projectId: other, level: ['error'], threshold: 1, timeWindow: 5, previewRange: '1d',
    } as never);
    expect(preview.summary.totalTriggers).toBe(0);
  });
});

it('the project of a sign-in detector is one of its organization', async () => {
  const query = vi.spyOn(reservoir, 'query');
  const config = travelConfigSchema.parse({ signIns: [{ query: 'needle', userFields: ['user'], ipFields: ['ip'] }] });
  expect(await previewTravel(t.orgA.id, { projectId: other, config })).toMatchObject({ logs: 0, signIns: 0 });
  expect(query).not.toHaveBeenCalled();
});
