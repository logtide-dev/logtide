import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

const { add } = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('../../../queue/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../queue/connection.js')>();
  return { ...actual, createQueue: vi.fn(() => ({ add })) };
});

import Fastify, { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { sql } from 'kysely';
import { db } from '../../../database/index.js';
import { alertsRoutes } from '../../../modules/alerts/index.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { auditLogService } from '../../../modules/audit-log/index.js';
import { contextPlugin } from '../../../context/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { createTestAlertRule, createTestContext, createTestLog } from '../../helpers/factories.js';

const MIGRATION_090 = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../migrations/090_span_alerts.sql'
);

async function createTestSession(userId: string) {
  const token = crypto.randomBytes(32).toString('hex');
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token, expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000) })
    .execute();
  return token;
}

function spanConfig(o: Record<string, unknown> = {}) {
  return {
    measure: 'p95Ms',
    filters: { service: ['api'], operation: 'GET /users' },
    groupBy: ['operation'],
    condition: 'above',
    threshold: 500,
    window: '5m',
    forEvaluations: 2,
    severity: 'high',
    minSpans: 10,
    ...o,
  };
}

function spanBody(organizationId: string, projectId: string | undefined, o: Record<string, unknown> = {}) {
  return {
    organizationId,
    name: 'Slow users',
    alertType: 'span',
    ...(projectId ? { projectId } : {}),
    spanConfig: spanConfig(),
    channelIds: [],
    ...o,
  };
}

describe('span alert rule routes', () => {
  let app: FastifyInstance;
  let orgId: string;
  let projectId: string;
  let userId: string;
  let token: string;
  let recordSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    app = Fastify();
    await app.register(contextPlugin);
    await app.register(alertsRoutes, { prefix: '/api/v1/alerts' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    add.mockReset().mockResolvedValue(undefined);
    await db.deleteFrom('organization_entitlements').execute();
    const ctx = await createTestContext();
    orgId = ctx.organization.id;
    projectId = ctx.project.id;
    userId = ctx.user.id;
    token = await createTestSession(userId);
    capabilities.invalidate(orgId);
    recordSpy = vi.spyOn(auditLogService, 'record').mockResolvedValue(undefined as never);
  });

  afterEach(() => {
    recordSpy.mockRestore();
  });

  const post = (payload: unknown, t = token) =>
    app.inject({ method: 'POST', url: '/api/v1/alerts', headers: { Authorization: `Bearer ${t}` }, payload });
  const put = (id: string, payload: unknown) =>
    app.inject({
      method: 'PUT',
      url: `/api/v1/alerts/${id}?organizationId=${orgId}`,
      headers: { Authorization: `Bearer ${token}` },
      payload,
    });
  const get = (id: string) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/alerts/${id}?organizationId=${orgId}`,
      headers: { Authorization: `Bearer ${token}` },
    });
  const ruleCount = async () =>
    Number((await db.selectFrom('alert_rules').select((eb) => eb.fn.countAll().as('n')).where('organization_id', '=', orgId).executeTakeFirst())?.n ?? 0);

  it('AR01 creates a span rule', async () => {
    const res = await post(spanBody(orgId, projectId));
    expect(res.statusCode).toBe(201);
    const rule = res.json().alertRule;
    expect(rule).toMatchObject({
      alertType: 'span',
      projectId,
      timeWindow: 5,
      threshold: 0,
      level: [],
      query: null,
      metricConfig: null,
      lastError: null,
      lastErrorAt: null,
      spanConfig: spanConfig(),
      channelIds: [],
      triggersLast24h: 0,
    });
    expect(recordSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'rule.created',
        target: { type: 'alert_rule', id: rule.id },
        organizationId: orgId,
        metadata: expect.objectContaining({ alertType: 'span', threshold: 500 }),
      })
    );
  });

  it('AR01 applies the config defaults and stores the window minutes', async () => {
    const res = await post(
      spanBody(orgId, projectId, {
        spanConfig: { measure: 'count', condition: 'below', threshold: 1, window: '1h', forEvaluations: 1 },
      })
    );
    expect(res.statusCode).toBe(201);
    expect(res.json().alertRule).toMatchObject({
      timeWindow: 60,
      spanConfig: { filters: {}, groupBy: [], severity: 'high', minSpans: 10 },
    });
  });

  describe('AR02 invalid bodies leave the table unchanged', () => {
    const cases: Array<[string, (o: string, p: string) => Record<string, unknown>, string?]> = [
      ['no projectId', (o) => spanBody(o, undefined), 'A span alert belongs to one project'],
      ['null projectId', (o) => spanBody(o, undefined, { projectId: null }), 'A span alert belongs to one project'],
      ['no spanConfig', (o, p) => ({ ...spanBody(o, p), spanConfig: undefined })],
      ['unknown measure', (o, p) => spanBody(o, p, { spanConfig: spanConfig({ measure: 'p90Ms' }) })],
      ['three group-by values', (o, p) => spanBody(o, p, { spanConfig: spanConfig({ groupBy: ['service', 'operation', 'kind'] }) })],
      ['empty attr group', (o, p) => spanBody(o, p, { spanConfig: spanConfig({ groupBy: ['attr:'] }) })],
      ['error rate 101', (o, p) => spanBody(o, p, { spanConfig: spanConfig({ measure: 'errorRate', threshold: 101 }) })],
      ['error rate -1', (o, p) => spanBody(o, p, { spanConfig: spanConfig({ measure: 'errorRate', threshold: -1 }) })],
      ['minSpans 0', (o, p) => spanBody(o, p, { spanConfig: spanConfig({ minSpans: 0 }) })],
      ['minSpans 100001', (o, p) => spanBody(o, p, { spanConfig: spanConfig({ minSpans: 100001 }) })],
      [
        'min duration above max',
        (o, p) => spanBody(o, p, { spanConfig: spanConfig({ filters: { minDurationMs: 500, maxDurationMs: 100 } }) }),
      ],
      [
        '101 services',
        (o, p) =>
          spanBody(o, p, { spanConfig: spanConfig({ filters: { service: Array.from({ length: 101 }, (_, i) => `s${i}`) } }) }),
      ],
      ['forEvaluations 11', (o, p) => spanBody(o, p, { spanConfig: spanConfig({ forEvaluations: 11 }) })],
      ['a log field (level)', (o, p) => spanBody(o, p, { level: ['error'] })],
      ['a log field (threshold)', (o, p) => spanBody(o, p, { threshold: 5 })],
      ['a metric config', (o, p) => spanBody(o, p, { metricConfig: {} })],
      ['a text query', (o, p) => spanBody(o, p, { query: 'timeout' })],
    ];

    for (const [name, build, message] of cases) {
      it(name, async () => {
        const res = await post(build(orgId, projectId));
        expect(res.statusCode).toBe(400);
        if (message) expect(res.json().error).toBe(message);
        expect(await ruleCount()).toBe(0);
      });
    }

    it('an attr grammar error answers with the position', async () => {
      const res = await post(spanBody(orgId, projectId, { spanConfig: spanConfig({ filters: { attr: 'http.status_code:' } }) }));
      expect(res.statusCode).toBe(400);
      expect(JSON.stringify(res.json())).toMatch(/position/);
      expect(await ruleCount()).toBe(0);
    });
  });

  it('AR03 a project of another organization is 403', async () => {
    const other = await createTestContext();
    const res = await post(spanBody(orgId, other.project.id));
    expect(res.statusCode).toBe(403);
    expect(await ruleCount()).toBe(0);
  });

  describe('AR04 alerts.max_rules counts span rules', () => {
    async function cap(organizationId: string, limit: number) {
      await db
        .insertInto('organization_entitlements')
        .values({ organization_id: organizationId, capability: 'alerts.max_rules', enabled: null, limit_value: limit })
        .execute();
      capabilities.invalidate(organizationId);
    }

    it('at limit: refused with the capability code', async () => {
      await cap(orgId, 1);
      await createTestAlertRule({ organizationId: orgId, projectId });
      const res = await post(spanBody(orgId, projectId));
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('capability.alerts.max_rules.limit_reached');
    });

    it('under limit: created, then it counts toward the cap', async () => {
      await cap(orgId, 2);
      await createTestAlertRule({ organizationId: orgId, projectId });
      expect((await post(spanBody(orgId, projectId))).statusCode).toBe(201);
      expect((await post(spanBody(orgId, projectId))).statusCode).toBe(403);
    });

    it('unlimited by default', async () => {
      for (let i = 0; i < 3; i++) expect((await post(spanBody(orgId, projectId))).statusCode).toBe(201);
    });

    it('another organization is unaffected', async () => {
      await cap(orgId, 1);
      const other = await createTestContext();
      await createTestAlertRule({ organizationId: other.organization.id, projectId: other.project.id });
      await createTestAlertRule({ organizationId: other.organization.id, projectId: other.project.id });
      expect((await post(spanBody(orgId, projectId))).statusCode).toBe(201);
    });
  });

  describe('AR05 update', () => {
    it('changes the config and the time window follows', async () => {
      const rule = (await post(spanBody(orgId, projectId))).json().alertRule;
      const res = await put(rule.id, {
        name: 'Slower',
        spanConfig: spanConfig({ window: '15m', threshold: 800, measure: 'avgMs', groupBy: [] }),
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().alertRule).toMatchObject({
        name: 'Slower',
        projectId,
        timeWindow: 15,
        spanConfig: { window: '15m', threshold: 800 },
      });
    });

    it('an invalid config on update is 400 and the rule is unchanged', async () => {
      const rule = (await post(spanBody(orgId, projectId))).json().alertRule;
      const res = await put(rule.id, { spanConfig: spanConfig({ measure: 'p90Ms' }) });
      expect(res.statusCode).toBe(400);
      const after = (await get(rule.id)).json().alertRule;
      expect(after.spanConfig).toEqual(spanConfig());
    });

    it('the project cannot change', async () => {
      const rule = (await post(spanBody(orgId, projectId))).json().alertRule;
      const res = await put(rule.id, { projectId: '00000000-0000-4000-8000-000000000000', name: 'x' });
      expect(res.statusCode).toBe(200);
      expect(res.json().alertRule.projectId).toBe(projectId);
    });

    it('the type cannot change to or from span', async () => {
      const span = (await post(spanBody(orgId, projectId))).json().alertRule;
      const toLog = await put(span.id, { alertType: 'threshold' });
      expect(toLog.statusCode).toBe(400);
      expect(toLog.json().error).toBe('A rule cannot be changed to or from a metric or span alert');

      const logRule = await createTestAlertRule({ organizationId: orgId, projectId });
      const toSpan = await put(logRule.id, { alertType: 'span', spanConfig: spanConfig() });
      expect(toSpan.statusCode).toBe(400);
      expect(toSpan.json().error).toBe('A rule cannot be changed to or from a metric or span alert');
      expect((await get(logRule.id)).json().alertRule.alertType).toBe('threshold');
    });

    it('spanConfig on a log rule is 400', async () => {
      const logRule = await createTestAlertRule({ organizationId: orgId, projectId });
      expect((await put(logRule.id, { spanConfig: spanConfig() })).statusCode).toBe(400);
    });

    it('log fields on a span rule are 400', async () => {
      const span = (await post(spanBody(orgId, projectId))).json().alertRule;
      expect((await put(span.id, { level: ['error'] })).statusCode).toBe(400);
      expect((await put(span.id, { threshold: 3 })).statusCode).toBe(400);
    });
  });

  it('AR06 renotify is accepted on a span rule, a query is not', async () => {
    const ok = await post(spanBody(orgId, projectId, { renotifyMinutes: 15 }));
    expect(ok.statusCode).toBe(201);
    expect(ok.json().alertRule.renotifyMinutes).toBe(15);
    const rule = ok.json().alertRule;
    expect((await put(rule.id, { renotifyMinutes: 30 })).json().alertRule.renotifyMinutes).toBe(30);
    expect((await put(rule.id, { query: 'timeout' })).statusCode).toBe(400);
  });

  it('AR07 list and get return spanConfig and a null lastError', async () => {
    const created = (await post(spanBody(orgId, projectId))).json().alertRule;
    const got = (await get(created.id)).json().alertRule;
    expect(got).toMatchObject({ spanConfig: spanConfig(), lastError: null, lastErrorAt: null });

    await db
      .updateTable('alert_rules')
      .set({ last_error: 'The span query took too long.', last_error_at: new Date('2026-12-16T10:00:00.000Z') })
      .where('id', '=', created.id)
      .execute();
    const list = await app.inject({
      method: 'GET',
      url: `/api/v1/alerts?organizationId=${orgId}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    const row = list.json().alertRules.find((r: { id: string }) => r.id === created.id);
    expect(row).toMatchObject({
      spanConfig: spanConfig(),
      lastError: 'The span query took too long.',
      lastErrorAt: '2026-12-16T10:00:00.000Z',
    });

    const log = await createTestAlertRule({ organizationId: orgId, projectId });
    const logRow = (await get(log.id)).json().alertRule;
    expect(logRow).toMatchObject({ spanConfig: null, lastError: null, lastErrorAt: null });
  });

  describe('AR08 disabling or deleting a firing span rule', () => {
    const firedAt = new Date(Date.now() - 10 * 60_000);

    async function firingRule() {
      const rule = (await post(spanBody(orgId, projectId))).json().alertRule;
      await db
        .updateTable('alert_rules')
        .set({ state: 'firing', last_triggered_at: firedAt, last_notified_at: firedAt })
        .where('id', '=', rule.id)
        .execute();
      const rows = [
        { key: JSON.stringify(['GET /users']), label: 'GET /users', notified: true },
        { key: JSON.stringify(['GET /orders']), label: 'GET /orders', notified: true },
        { key: JSON.stringify(['GET /quiet']), label: 'GET /quiet', notified: false },
      ];
      for (const r of rows) {
        await db
          .insertInto('alert_metric_instances')
          .values({
            rule_id: rule.id,
            organization_id: orgId,
            group_key: r.key,
            labels: JSON.stringify({ 'group.operation': r.label }),
            state: 'firing',
            consecutive_breaches: 2,
            last_value: 650,
            last_triggered_at: firedAt,
            last_notified_at: r.notified ? firedAt : null,
          })
          .execute();
      }
      return rule.id as string;
    }

    it('disable queues one resolve per notified instance and forgets the instances', async () => {
      const id = await firingRule();
      const res = await put(id, { enabled: false });
      expect(res.statusCode).toBe(200);
      expect(res.json().alertRule).toMatchObject({ enabled: false, state: 'ok' });

      // two notified instances, the third never notified anyone
      expect(add).toHaveBeenCalledTimes(2);
    });

    it('queues exactly the notified instances as span resolves', async () => {
      const id = await firingRule();
      await alertsService.updateAlertRule(id, orgId, { enabled: false });
      const data = add.mock.calls.map((c) => c[1]);
      expect(data.every((d) => d.kind === 'resolved' && d.alert_type === 'span' && d.rule_id === id)).toBe(true);
      expect(data.map((d) => d.metric.group_key).sort()).toEqual(
        [JSON.stringify(['GET /orders']), JSON.stringify(['GET /users'])].sort()
      );
      expect(data[0].metric).toMatchObject({
        source: 'p95 duration',
        unit: 'ms',
        condition: 'above',
        threshold: 500,
        window: '5m',
        reason: 'recovered',
      });
      const left = await db.selectFrom('alert_metric_instances').select('group_key').where('rule_id', '=', id).execute();
      expect(left).toEqual([]);
    });

    it('delete is audited and queues the resolves', async () => {
      const id = await firingRule();
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/alerts/${id}?organizationId=${orgId}`,
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(204);
      expect(add).toHaveBeenCalledTimes(2);
      expect(recordSpy).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'rule.deleted', target: { type: 'alert_rule', id }, organizationId: orgId })
      );
    });
  });

  it('AR09 update and delete are audited', async () => {
    const rule = (await post(spanBody(orgId, projectId))).json().alertRule;
    await put(rule.id, { name: 'renamed' });
    expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'rule.updated', target: { type: 'alert_rule', id: rule.id } }));
    await app.inject({
      method: 'DELETE',
      url: `/api/v1/alerts/${rule.id}?organizationId=${orgId}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({ action: 'rule.deleted' }));
  });

  it('a span rule is skipped by the log evaluation loop', async () => {
    const rule = (await post(spanBody(orgId, projectId))).json().alertRule;
    const results = await alertsService.checkAlertRules({ now: new Date() });
    expect(results.filter((r) => r.rule_id === rule.id)).toEqual([]);
    const row = await db.selectFrom('alert_rules').select(['state', 'last_evaluated_at']).where('id', '=', rule.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ state: 'ok', last_evaluated_at: null });
  });

  it('a foreign organization member cannot read the rule', async () => {
    const rule = (await post(spanBody(orgId, projectId))).json().alertRule;
    const other = await createTestContext();
    const otherToken = await createTestSession(other.user.id);
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/alerts/${rule.id}?organizationId=${other.organization.id}`,
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    expect(res.statusCode).toBe(404);
  });

  describe('a worker of an earlier version', () => {
    const storedThreshold = async (id: string) =>
      (await db.selectFrom('alert_rules').select('threshold').where('id', '=', id).executeTakeFirstOrThrow()).threshold;
    /**
     * What 1.8.2 does with a rule type it does not know: checkRule counts the
     * logs of the window and compares `count >= rule.threshold`. That method is
     * unchanged since, only this version no longer calls it for span rules.
     */
    const oldWorker = async (id: string) => {
      const row = await db.selectFrom('alert_rules').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
      return (alertsService as any).checkRule(row, [projectId], new Date());
    };

    it('never fires a span rule, also not after an update', async () => {
      const rule = (await post(spanBody(orgId, projectId))).json().alertRule;
      for (let i = 0; i < 3; i++) await createTestLog({ projectId, level: 'error' });
      expect(await storedThreshold(rule.id)).toBe(2147483647);
      expect(await oldWorker(rule.id)).toBeNull();

      // A rule saved by an earlier build of this version is repaired by an edit.
      await db.updateTable('alert_rules').set({ threshold: 0 }).where('id', '=', rule.id).execute();
      const updated = await alertsService.updateAlertRule(rule.id, orgId, { spanConfig: spanConfig({ threshold: 1 }) });
      expect(updated?.threshold).toBe(0);
      expect(await storedThreshold(rule.id)).toBe(2147483647);
      expect(await oldWorker(rule.id)).toBeNull();
      expect(await db.selectFrom('alert_history').select('id').where('rule_id', '=', rule.id).execute()).toEqual([]);

      // The comparison is real: with the old stored value it fires.
      await db.updateTable('alert_rules').set({ threshold: 0 }).where('id', '=', rule.id).execute();
      expect(await oldWorker(rule.id)).toMatchObject({ kind: 'triggered' });
    });

    it('the stored number stays out of the API, the list and the history', async () => {
      const rule = (await post(spanBody(orgId, projectId))).json().alertRule;
      await db.insertInto('alert_history').values({ rule_id: rule.id, triggered_at: new Date(), log_count: 0, metric_metadata: null }).execute();
      expect(rule.threshold).toBe(0);
      expect((await alertsService.getAlertRules(orgId)).map((r) => r.threshold)).toEqual([0]);
      expect((await alertsService.getAlertHistory(orgId)).history.map((h) => h.threshold)).toEqual([0]);
      const scoped = await alertsService.getAlertHistoryForProjects({
        organizationId: orgId, projectIds: [projectId], includeOrgWide: true, limit: 10, offset: 0,
      });
      expect(scoped.history.map((h) => h.threshold)).toEqual([0]);
    });

    it.each(['090_span_alerts.sql', '092_span_alert_timeouts.sql'])('%s repairs stored rules and leaves the others', async (file) => {
      const rule = (await post(spanBody(orgId, projectId))).json().alertRule;
      const log = await createTestAlertRule({ organizationId: orgId, projectId, threshold: 7 });
      await db.updateTable('alert_rules').set({ threshold: 0 }).where('id', '=', rule.id).execute();
      await sql.raw(readFileSync(MIGRATION_090.replace('090_span_alerts.sql', file), 'utf8')).execute(db);
      expect(await storedThreshold(rule.id)).toBe(2147483647);
      expect(await storedThreshold(log.id)).toBe(7);
    });
  });

  describe('AR10 migration 090', () => {
    it('is idempotent', async () => {
      await sql.raw(readFileSync(MIGRATION_090, 'utf8')).execute(db);
      await sql.raw(readFileSync(MIGRATION_090, 'utf8')).execute(db);
      expect((await post(spanBody(orgId, projectId))).statusCode).toBe(201);
    });

    it('applies on a database with rules of every type', async () => {
      const log = await createTestAlertRule({ organizationId: orgId, projectId });
      const roc = await createTestAlertRule({
        organizationId: orgId,
        projectId,
        alertType: 'rate_of_change',
        baselineType: 'rolling_7d_avg',
        deviationMultiplier: 2,
      });
      await sql.raw(readFileSync(MIGRATION_090, 'utf8')).execute(db);
      const rows = await db.selectFrom('alert_rules').select(['id', 'alert_type', 'span_config']).where('organization_id', '=', orgId).execute();
      expect(rows.map((r) => r.id).sort()).toEqual([log.id, roc.id].sort());
      expect(rows.every((r) => r.span_config === null)).toBe(true);
    });

    it('the span checks reject a span rule without a project or a config, and a log rule with a config', async () => {
      const base = { organization_id: orgId, name: 'raw', level: [] as never, threshold: 0, time_window: 5, email_recipients: [] };
      await expect(
        db
          .insertInto('alert_rules')
          .values({ ...base, alert_type: 'span', project_id: null, span_config: JSON.stringify(spanConfig()) })
          .execute()
      ).rejects.toThrow(/chk_alert_rules_span_project/);
      await expect(
        db.insertInto('alert_rules').values({ ...base, alert_type: 'span', project_id: projectId }).execute()
      ).rejects.toThrow(/chk_alert_rules_span_config/);
      await expect(
        db
          .insertInto('alert_rules')
          .values({ ...base, alert_type: 'threshold', project_id: projectId, span_config: JSON.stringify(spanConfig()) })
          .execute()
      ).rejects.toThrow(/chk_alert_rules_span_config/);
    });

    it('a span rule may carry renotify but not a query', async () => {
      const base = {
        organization_id: orgId,
        name: 'raw',
        level: [] as never,
        threshold: 0,
        time_window: 5,
        email_recipients: [],
        alert_type: 'span' as const,
        project_id: projectId,
        span_config: JSON.stringify(spanConfig()),
      };
      await db.insertInto('alert_rules').values({ ...base, renotify_minutes: 15 }).execute();
      await expect(
        db.insertInto('alert_rules').values({ ...base, query: 'timeout' }).execute()
      ).rejects.toThrow(/chk_alert_rules_threshold_only/);
    });
  });
});
