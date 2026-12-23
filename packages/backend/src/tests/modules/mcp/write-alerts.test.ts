import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { capabilities } from '../../../capabilities/facade.js';
import {
  truncateAllTables,
  createTestContext,
  createTestProject,
  createTestAlertRule,
  createTestUser,
} from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

describe('MCP alert write tools', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await truncateAllTables();
  });

  async function raw(headers: Record<string, string>, method: string, params?: unknown) {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, ...headers },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  /** Tool failures: an isError result, or a protocol error when the SDK rejects the call itself. */
  async function call(headers: Record<string, string>, name: string, args: Record<string, unknown> = {}) {
    const body = await raw(headers, 'tools/call', { name, arguments: args });
    if (body.error) return { isError: true, text: String(body.error.message), data: null };
    const text: string = body.result.content[0].text;
    const isError = body.result.isError === true;
    return { isError, text, data: isError ? null : JSON.parse(text) };
  }

  async function token(
    ctx: Awaited<ReturnType<typeof createTestContext>>,
    over: { writeScopes?: 'alerts'[]; allProjects?: boolean; projectIds?: string[]; scopes?: ('logs' | 'traces' | 'alerts' | 'metrics')[] } = {},
  ) {
    const { token: plain } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: over.scopes ?? ['logs', 'alerts', 'metrics'],
      writeScopes: over.writeScopes ?? ['alerts'],
      allProjects: over.allProjects ?? true,
      projectIds: over.projectIds ?? [],
      expiresAt: null,
    });
    return { authorization: `Bearer ${plain}` };
  }

  const rule = (extra: Record<string, unknown> = {}) => ({
    name: 'High errors',
    level: ['error'],
    threshold: 5,
    timeWindow: 10,
    ...extra,
  });

  function metricConfig(projectIds: string[] | null) {
    return {
      query: {
        projectIds,
        queries: [{ id: 'A', metricName: 'system.cpu.utilization', aggregation: 'avg', filters: [], groupBy: [] }],
        formulas: [],
        interval: 'auto',
        compareTo: 'none',
        display: 'lines',
      },
      condition: 'above',
      threshold: 0.9,
      window: '5m',
      forEvaluations: 3,
      severity: 'high',
    };
  }
  const metricRule = (projectIds: string[] | null, extra: Record<string, unknown> = {}) => ({
    name: 'CPU high',
    alertType: 'metric',
    metricConfig: metricConfig(projectIds),
    ...extra,
  });

  /** Organization with projects A, B and C, plus a token reaching A and B only. */
  async function partialReach() {
    const ctx = await createTestContext();
    const b = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const c = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const partial = await token(ctx, { allProjects: false, projectIds: [ctx.project.id, b.id] });
    return { ctx, a: ctx.project, b, c, partial };
  }

  async function ruleCount(organizationId: string): Promise<number> {
    const rows = await db.selectFrom('alert_rules').select('id').where('organization_id', '=', organizationId).execute();
    return rows.length;
  }

  it('creates a rule in its own project, lists it and writes an mcp audit row', async () => {
    const ctx = await createTestContext();
    const h = await token(ctx);
    const res = await call(h, 'create_alert_rule', rule({ projectId: ctx.project.id }));
    expect(res.isError).toBe(false);
    expect(res.data.rule).toMatchObject({ name: 'High errors', scope: 'project', projectId: ctx.project.id, enabled: true });

    const list = await call(h, 'list_alert_rules');
    expect((list.data.rules as { id: string }[]).map((r) => r.id)).toContain(res.data.rule.id);

    const audit = await db
      .selectFrom('audit_log')
      .selectAll()
      .where('organization_id', '=', ctx.organization.id)
      .where('action', '=', 'rule.created')
      .executeTakeFirst();
    expect(audit?.resource_id).toBe(res.data.rule.id);
    expect(audit?.metadata).toMatchObject({ via: 'mcp', name: 'High errors', alertType: 'threshold' });
  });

  it('refuses rule writes from a member personal token and allows them for an admin', async () => {
    const ctx = await createTestContext();
    const personal = async (role: 'member' | 'admin') => {
      const user = await createTestUser({ email: `${role}-${Math.random().toString(36).slice(2)}@example.com` });
      await db
        .insertInto('organization_members')
        .values({ organization_id: ctx.organization.id, user_id: user.id, role })
        .execute();
      const { token: plain } = await accessTokensService.create({
        ownerType: 'user',
        organizationId: null,
        userId: user.id,
        createdBy: user.id,
        name: 'p',
        scopes: ['logs', 'alerts'],
        writeScopes: ['alerts'],
        allProjects: true,
        projectIds: [],
        expiresAt: null,
      });
      return { authorization: `Bearer ${plain}` };
    };
    const existing = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });

    const member = await personal('member');
    const created = await call(member, 'create_alert_rule', rule({ projectId: ctx.project.id }));
    expect(created.isError).toBe(true);
    expect(created.text).toContain('owner or admin');
    expect(await ruleCount(ctx.organization.id)).toBe(1);
    const updated = await call(member, 'update_alert_rule', { ruleId: existing.id, name: 'Renamed' });
    expect(updated.isError).toBe(true);
    const snoozed = await call(member, 'snooze_alert_rule', { ruleId: existing.id, until: null });
    expect(snoozed.isError).toBe(true);

    const admin = await personal('admin');
    expect((await call(admin, 'create_alert_rule', rule({ projectId: ctx.project.id }))).isError).toBe(false);
    expect((await call(admin, 'update_alert_rule', { ruleId: existing.id, name: 'Renamed' })).isError).toBe(false);
  });

  it('creates an organization-wide rule with full reach and attaches a channel', async () => {
    const ctx = await createTestContext();
    const channel = await notificationChannelsService.createChannel(ctx.organization.id, {
      name: 'Mail',
      type: 'email',
      config: { recipients: ['ops@example.com'] },
    });
    const res = await call(await token(ctx), 'create_alert_rule', rule({ channelIds: [channel.id] }));
    expect(res.isError).toBe(false);
    expect(res.data.rule.scope).toBe('organization');
    expect(res.data.rule.channels.map((c: { id: string }) => c.id)).toEqual([channel.id]);
    expect(res.text).not.toContain('ops@example.com');
  });

  it('refuses a project of another organization and creates nothing', async () => {
    const ctx = await createTestContext();
    const other = await createTestContext();
    const res = await call(await token(ctx), 'create_alert_rule', rule({ projectId: other.project.id }));
    expect(res.isError).toBe(true);
    expect(res.text).toContain('not found or not accessible');
    expect(await ruleCount(other.organization.id)).toBe(0);
    expect(await ruleCount(ctx.organization.id)).toBe(0);
  });

  it('refuses an organization-wide rule for partial reach', async () => {
    const ctx = await createTestContext();
    await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const h = await token(ctx, { allProjects: false, projectIds: [ctx.project.id] });
    const res = await call(h, 'create_alert_rule', rule());
    expect(res.isError).toBe(true);
    expect(res.text).toContain('every project of the organization');
    expect(await ruleCount(ctx.organization.id)).toBe(0);
  });

  it('refuses at alerts.max_rules and creates nothing', async () => {
    const ctx = await createTestContext();
    await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
    await db
      .insertInto('organization_entitlements')
      .values({ organization_id: ctx.organization.id, capability: 'alerts.max_rules', enabled: null, limit_value: 1 })
      .execute();
    capabilities.invalidate(ctx.organization.id);
    const res = await call(await token(ctx), 'create_alert_rule', rule({ projectId: ctx.project.id }));
    expect(res.isError).toBe(true);
    expect(await ruleCount(ctx.organization.id)).toBe(1);
  });

  it('refuses a channel of another organization and creates nothing', async () => {
    const ctx = await createTestContext();
    const other = await createTestContext();
    const foreign = await notificationChannelsService.createChannel(other.organization.id, {
      name: 'Foreign',
      type: 'email',
      config: { recipients: ['x@example.com'] },
    });
    const res = await call(await token(ctx), 'create_alert_rule', rule({ projectId: ctx.project.id, channelIds: [foreign.id] }));
    expect(res.isError).toBe(true);
    expect(res.text).toContain('destinations do not belong');
    expect(await ruleCount(ctx.organization.id)).toBe(0);
  });

  it('does not offer write tools to a read-only token or an API key, and writes nothing', async () => {
    const ctx = await createTestContext();
    for (const h of [await token(ctx, { writeScopes: [] }), { 'x-api-key': ctx.apiKey.plainKey }]) {
      const listed = await raw(h, 'tools/list');
      const names = (listed.result.tools as { name: string }[]).map((t) => t.name);
      expect(names).not.toContain('create_alert_rule');
      const res = await call(h, 'create_alert_rule', rule({ projectId: ctx.project.id }));
      expect(res.isError).toBe(true);
    }
    expect(await ruleCount(ctx.organization.id)).toBe(0);
  });

  it('rejects webhookUrl and emailRecipients and has neither in the schema', async () => {
    const ctx = await createTestContext();
    const h = await token(ctx);
    for (const extra of [{ webhookUrl: 'https://example.com/hook' }, { emailRecipients: ['a@example.com'] }]) {
      const res = await call(h, 'create_alert_rule', rule({ projectId: ctx.project.id, ...extra }));
      expect(res.isError).toBe(true);
    }
    expect(await ruleCount(ctx.organization.id)).toBe(0);

    const listed = await raw(h, 'tools/list');
    const tools = (listed.result.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[]).filter((t) =>
      ['create_alert_rule', 'update_alert_rule', 'snooze_alert_rule'].includes(t.name),
    );
    expect(tools).toHaveLength(3);
    for (const t of tools) {
      expect(t.inputSchema.properties).not.toHaveProperty('webhookUrl');
      expect(t.inputSchema.properties).not.toHaveProperty('emailRecipients');
    }
  });

  it('updates a rule including enabled and channels', async () => {
    const ctx = await createTestContext();
    const created = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
    const channel = await notificationChannelsService.createChannel(ctx.organization.id, {
      name: 'Mail',
      type: 'email',
      config: { recipients: ['ops@example.com'] },
    });
    const res = await call(await token(ctx), 'update_alert_rule', {
      ruleId: created.id,
      name: 'Renamed',
      enabled: false,
      channelIds: [channel.id],
    });
    expect(res.isError).toBe(false);
    expect(res.data.rule).toMatchObject({ id: created.id, name: 'Renamed', enabled: false });
    expect(res.data.rule.channels).toHaveLength(1);
    const audit = await db
      .selectFrom('audit_log')
      .selectAll()
      .where('action', '=', 'rule.updated')
      .where('organization_id', '=', ctx.organization.id)
      .executeTakeFirst();
    expect(audit?.metadata).toMatchObject({ via: 'mcp', updatedFields: ['name', 'enabled', 'channelIds'] });
  });

  it('does not reach or change a rule of an unreachable project, nor an organization-wide one for partial reach', async () => {
    const ctx = await createTestContext();
    const hidden = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const inHidden = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: hidden.id, name: 'Hidden' });
    const orgWide = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: null, name: 'Wide' });
    const h = await token(ctx, { allProjects: false, projectIds: [ctx.project.id] });
    for (const target of [inHidden, orgWide]) {
      const res = await call(h, 'update_alert_rule', { ruleId: target.id, name: 'Changed' });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('not found or not accessible');
      const snooze = await call(h, 'snooze_alert_rule', { ruleId: target.id, until: new Date(Date.now() + 3600_000).toISOString() });
      expect(snooze.isError).toBe(true);
    }
    const rows = await db.selectFrom('alert_rules').select(['name', 'snoozed_until']).where('organization_id', '=', ctx.organization.id).execute();
    expect(rows.map((r) => r.name).sort()).toEqual(['Hidden', 'Wide']);
    expect(rows.every((r) => r.snoozed_until === null)).toBe(true);
  });

  it('snoozes a rule, ends the snooze and refuses more than 365 days or the past', async () => {
    const ctx = await createTestContext();
    const created = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
    const h = await token(ctx);
    const until = new Date(Date.now() + 3600_000).toISOString();
    const ok = await call(h, 'snooze_alert_rule', { ruleId: created.id, until });
    expect(ok.isError).toBe(false);
    expect(ok.data.rule.snoozedUntil).toBe(until);

    const tooFar = await call(h, 'snooze_alert_rule', { ruleId: created.id, until: new Date(Date.now() + 400 * 86_400_000).toISOString() });
    expect(tooFar.isError).toBe(true);
    expect(tooFar.text).toContain('365 days');
    const past = await call(h, 'snooze_alert_rule', { ruleId: created.id, until: new Date(Date.now() - 3600_000).toISOString() });
    expect(past.isError).toBe(true);

    const ended = await call(h, 'snooze_alert_rule', { ruleId: created.id, until: null });
    expect(ended.isError).toBe(false);
    expect(ended.data.rule.snoozedUntil).toBeNull();
  });

  it('refuses a metric rule over two reachable projects for partial reach and creates nothing', async () => {
    const { ctx, a, b, partial } = await partialReach();
    const res = await call(partial, 'create_alert_rule', metricRule([a.id, b.id]));
    expect(res.isError).toBe(true);
    expect(res.text).toContain('every project of the organization');
    expect(await ruleCount(ctx.organization.id)).toBe(0);
  });

  it('creates a metric rule over a single reachable project for partial reach, with or without projectId', async () => {
    const { a, b, partial } = await partialReach();
    const withoutId = await call(partial, 'create_alert_rule', metricRule([a.id]));
    expect(withoutId.isError).toBe(false);
    expect(withoutId.data.rule).toMatchObject({ scope: 'project', projectId: a.id, alertType: 'metric' });
    const withId = await call(partial, 'create_alert_rule', metricRule([b.id], { projectId: b.id }));
    expect(withId.isError).toBe(false);
    expect(withId.data.rule.projectId).toBe(b.id);
  });

  it('refuses a projectId that differs from the metric query project', async () => {
    const { ctx, a, b, partial } = await partialReach();
    const res = await call(partial, 'create_alert_rule', metricRule([a.id], { projectId: b.id }));
    expect(res.isError).toBe(true);
    expect(res.text).toContain('single project named in the metric query');
    expect(await ruleCount(ctx.organization.id)).toBe(0);
  });

  it('refuses a metric rule over an unreachable single project', async () => {
    const { ctx, c, partial } = await partialReach();
    const res = await call(partial, 'create_alert_rule', metricRule([c.id]));
    expect(res.isError).toBe(true);
    expect(await ruleCount(ctx.organization.id)).toBe(0);
  });

  it('refuses to widen a single-project metric rule to two projects and leaves it unchanged', async () => {
    const { ctx, a, b, partial } = await partialReach();
    const created = await call(partial, 'create_alert_rule', metricRule([a.id]));
    const res = await call(partial, 'update_alert_rule', { ruleId: created.data.rule.id, metricConfig: metricConfig([a.id, b.id]) });
    expect(res.isError).toBe(true);
    const row = await db.selectFrom('alert_rules').select(['project_id', 'metric_config']).where('id', '=', created.data.rule.id).executeTakeFirstOrThrow();
    expect(row.project_id).toBe(a.id);
    expect((row.metric_config as { query: { projectIds: string[] } }).query.projectIds).toEqual([a.id]);
    expect(await ruleCount(ctx.organization.id)).toBe(1);
  });

  it('needs the metrics kind for metric rules and the logs kind for log rules, on create and update', async () => {
    const ctx = await createTestContext();
    const full = await token(ctx);
    const noMetrics = await token(ctx, { scopes: ['logs', 'alerts'] });
    const noLogs = await token(ctx, { scopes: ['metrics', 'alerts'] });
    const metricMsg = 'This credential needs the metrics data kind to manage this type of alert rule';
    const logsMsg = 'This credential needs the logs data kind to manage this type of alert rule';

    const m = await call(noMetrics, 'create_alert_rule', metricRule([ctx.project.id]));
    expect(m.isError).toBe(true);
    expect(m.text).toBe(metricMsg);
    const l = await call(noLogs, 'create_alert_rule', rule({ projectId: ctx.project.id }));
    expect(l.isError).toBe(true);
    expect(l.text).toBe(logsMsg);
    expect(await ruleCount(ctx.organization.id)).toBe(0);

    const metricRuleCreated = await call(full, 'create_alert_rule', metricRule([ctx.project.id]));
    const logRuleCreated = await call(full, 'create_alert_rule', rule({ projectId: ctx.project.id }));
    const um = await call(noMetrics, 'update_alert_rule', { ruleId: metricRuleCreated.data.rule.id, enabled: false });
    expect(um.text).toBe(metricMsg);
    const ul = await call(noLogs, 'update_alert_rule', { ruleId: logRuleCreated.data.rule.id, enabled: false });
    expect(ul.text).toBe(logsMsg);
    const rows = await db.selectFrom('alert_rules').select('enabled').where('organization_id', '=', ctx.organization.id).execute();
    expect(rows.every((r) => r.enabled === true)).toBe(true);
    // The matching kind still works.
    expect((await call(noLogs, 'update_alert_rule', { ruleId: metricRuleCreated.data.rule.id, enabled: false })).isError).toBe(false);
  });

  it('lets a full-reach token create and widen metric rules over several projects', async () => {
    const ctx = await createTestContext();
    const b = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const h = await token(ctx);
    const created = await call(h, 'create_alert_rule', metricRule([ctx.project.id]));
    expect(created.isError).toBe(false);
    const widened = await call(h, 'update_alert_rule', { ruleId: created.data.rule.id, metricConfig: metricConfig([ctx.project.id, b.id]) });
    expect(widened.isError).toBe(false);
    expect(widened.data.rule.scope).toBe('organization');
    const wide = await call(h, 'create_alert_rule', metricRule(null, { name: 'All hosts' }));
    expect(wide.isError).toBe(false);
    expect(wide.data.rule.scope).toBe('organization');
  });

  describe('span rules', () => {
    const spanConfig = (o: Record<string, unknown> = {}) => ({
      measure: 'p95Ms',
      filters: { service: ['api'] },
      groupBy: ['operation'],
      condition: 'above',
      threshold: 500,
      window: '5m',
      forEvaluations: 2,
      severity: 'high',
      minSpans: 10,
      ...o,
    });
    const spanRule = (projectId: string | undefined, extra: Record<string, unknown> = {}) => ({
      name: 'Slow API',
      alertType: 'span',
      ...(projectId ? { projectId } : {}),
      spanConfig: spanConfig(),
      ...extra,
    });

    const ALL = ['logs', 'traces', 'alerts', 'metrics'] as ('logs' | 'traces' | 'alerts' | 'metrics')[];

    it('MR01 creates a span rule with traces read and alerts write, and audits it', async () => {
      const ctx = await createTestContext();
      const h = await token(ctx, { scopes: ['traces', 'alerts'] });
      const res = await call(h, 'create_alert_rule', spanRule(ctx.project.id));
      expect(res.isError, res.text).toBe(false);
      expect(res.data.rule).toMatchObject({
        alertType: 'span',
        scope: 'project',
        projectId: ctx.project.id,
        condition: { metric: null, threshold: null, span: { measure: 'p95Ms', operator: 'above', threshold: 500 } },
      });
      const row = await db.selectFrom('alert_rules').select(['time_window', 'span_config']).where('id', '=', res.data.rule.id).executeTakeFirstOrThrow();
      expect(row.time_window).toBe(5);
      expect(row.span_config).toMatchObject({ measure: 'p95Ms', minSpans: 10 });
      const audit = await db.selectFrom('audit_log').selectAll().where('action', '=', 'rule.created').executeTakeFirstOrThrow();
      expect(audit.metadata).toMatchObject({ via: 'mcp', alertType: 'span', threshold: 500 });
    });

    it('MR01 needs the traces data kind, on create and update', async () => {
      const ctx = await createTestContext();
      const noTraces = await token(ctx, { scopes: ['logs', 'alerts', 'metrics'] });
      const full = await token(ctx, { scopes: ['logs', 'traces', 'alerts', 'metrics'] });
      const msg = 'This credential needs the traces data kind to manage this type of alert rule';
      const refused = await call(noTraces, 'create_alert_rule', spanRule(ctx.project.id));
      expect(refused.isError).toBe(true);
      expect(refused.text).toBe(msg);
      expect(await ruleCount(ctx.organization.id)).toBe(0);

      const created = await call(full, 'create_alert_rule', spanRule(ctx.project.id));
      const update = await call(noTraces, 'update_alert_rule', { ruleId: created.data.rule.id, enabled: false });
      expect(update.text).toBe(msg);
      const row = await db.selectFrom('alert_rules').select('enabled').where('id', '=', created.data.rule.id).executeTakeFirstOrThrow();
      expect(row.enabled).toBe(true);
      // The kind of the rule decides: a log rule needs logs, not traces.
      const logRule = await call(full, 'create_alert_rule', rule({ projectId: ctx.project.id }));
      const onlyTraces = await token(ctx, { scopes: ['traces', 'alerts'] });
      expect((await call(onlyTraces, 'update_alert_rule', { ruleId: logRule.data.rule.id, enabled: false })).text).toBe(
        'This credential needs the logs data kind to manage this type of alert rule',
      );
    });

    it('MR02 a missing or unreachable project is refused and creates nothing', async () => {
      const { ctx, a, b, c } = await partialReach();
      const partial = await token(ctx, { allProjects: false, projectIds: [a.id, b.id], scopes: ALL });
      const none = await call(partial, 'create_alert_rule', spanRule(undefined));
      expect(none.isError).toBe(true);
      expect(none.text).toContain('Project not found or not accessible');
      const unreachable = await call(partial, 'create_alert_rule', spanRule(c.id));
      expect(unreachable.isError).toBe(true);
      expect(unreachable.text).toContain('Project not found or not accessible');
      expect(await ruleCount(ctx.organization.id)).toBe(0);
    });

    it('refuses a bad spanConfig, a missing one and log fields, creating nothing', async () => {
      const ctx = await createTestContext();
      const h = await token(ctx, { scopes: ALL });
      const bad = await call(h, 'create_alert_rule', spanRule(ctx.project.id, { spanConfig: spanConfig({ measure: 'p90Ms' }) }));
      expect(bad.isError).toBe(true);
      const three = await call(h, 'create_alert_rule', spanRule(ctx.project.id, { spanConfig: spanConfig({ groupBy: ['service', 'operation', 'kind'] }) }));
      expect(three.isError).toBe(true);
      const missing = await call(h, 'create_alert_rule', { name: 'x', alertType: 'span', projectId: ctx.project.id });
      expect(missing.isError).toBe(true);
      expect(missing.text).toContain('Span alerts require spanConfig');
      const logField = await call(h, 'create_alert_rule', spanRule(ctx.project.id, { level: ['error'] }));
      expect(logField.isError).toBe(true);
      const unknownKey = await call(h, 'create_alert_rule', spanRule(ctx.project.id, { spanConfig: { ...spanConfig(), extra: 1 } }));
      expect(unknownKey.isError).toBe(true);
      const onLog = await call(h, 'create_alert_rule', rule({ projectId: ctx.project.id, spanConfig: spanConfig() }));
      expect(onLog.isError).toBe(true);
      expect(await ruleCount(ctx.organization.id)).toBe(0);
    });

    it('updates the config, keeps the project and type, and refuses a type change', async () => {
      const ctx = await createTestContext();
      const h = await token(ctx, { scopes: ALL });
      const created = await call(h, 'create_alert_rule', spanRule(ctx.project.id));
      const id = created.data.rule.id;
      const res = await call(h, 'update_alert_rule', { ruleId: id, spanConfig: spanConfig({ window: '15m', threshold: 800 }) });
      expect(res.isError, res.text).toBe(false);
      expect(res.data.rule).toMatchObject({ projectId: ctx.project.id, condition: { span: { window: '15m', threshold: 800 } } });
      const row = await db.selectFrom('alert_rules').select('time_window').where('id', '=', id).executeTakeFirstOrThrow();
      expect(row.time_window).toBe(15);

      const toLog = await call(h, 'update_alert_rule', { ruleId: id, alertType: 'threshold' });
      expect(toLog.isError).toBe(true);
      expect(toLog.text).toContain('A rule cannot be changed to or from a metric or span alert');
    });
  });

  it('refuses an update with a channel of another organization and keeps the rule channels', async () => {
    const ctx = await createTestContext();
    const other = await createTestContext();
    const own = await notificationChannelsService.createChannel(ctx.organization.id, { name: 'Own', type: 'email', config: { recipients: ['a@example.com'] } });
    const foreign = await notificationChannelsService.createChannel(other.organization.id, { name: 'Foreign', type: 'email', config: { recipients: ['b@example.com'] } });
    const h = await token(ctx);
    const created = await call(h, 'create_alert_rule', rule({ projectId: ctx.project.id, channelIds: [own.id] }));
    const res = await call(h, 'update_alert_rule', { ruleId: created.data.rule.id, name: 'Renamed', channelIds: [foreign.id] });
    expect(res.isError).toBe(true);
    const links = await db.selectFrom('alert_rule_channels').select('channel_id').where('alert_rule_id', '=', created.data.rule.id).execute();
    expect(links.map((l) => l.channel_id)).toEqual([own.id]);
    const row = await db.selectFrom('alert_rules').select('name').where('id', '=', created.data.rule.id).executeTakeFirstOrThrow();
    expect(row.name).toBe('High errors');
  });
});
