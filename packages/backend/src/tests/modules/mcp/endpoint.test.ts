import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { hooks } from '../../../hooks/index.js';
import { queryService } from '../../../modules/query/service.js';
import { tracesService } from '../../../modules/traces/service.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import {
  truncateAllTables,
  createTestContext,
  createTestProject,
  createTestLog,
  createTestTrace,
  createTestSpan,
  createTestAlertRule,
  createTestApiKey,
} from '../../helpers/index.js';
import { createTestSession } from '../../helpers/auth.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const ALL_TOOLS = [
  'list_projects', 'search_logs', 'get_log', 'get_log_context', 'list_services', 'top_errors', 'log_patterns',
  'search_traces', 'get_trace', 'search_spans', 'aggregate_spans', 'find_slow_traces', 'compare_periods', 'get_conversation', 'list_alert_rules', 'get_alert_history',
  'list_metrics', 'get_metric_labels', 'query_metric', 'metrics_overview',
  'wait_for_logs', 'find_correlated_logs', 'list_notification_channels',
];
const LOG_TOOLS = ['list_projects', 'search_logs', 'get_log', 'get_log_context', 'list_services', 'top_errors', 'log_patterns', 'wait_for_logs', 'find_correlated_logs'];

describe('POST /mcp', () => {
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
  afterEach(() => {
    hooks.clear();
    vi.restoreAllMocks();
  });

  async function post(headers: Record<string, string>, payload: unknown) {
    return app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, ...headers },
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
  }

  async function rpc(headers: Record<string, string>, method: string, params?: unknown) {
    const res = await post(headers, { jsonrpc: '2.0', id: 1, method, params });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  async function call(headers: Record<string, string>, name: string, args: Record<string, unknown> = {}) {
    const body = await rpc(headers, 'tools/call', { name, arguments: args });
    const result = body.result;
    const text: string = result.content[0].text;
    return { isError: result.isError === true, text, data: result.isError ? null : JSON.parse(text) };
  }

  const keyHeaders = (plainKey: string) => ({ 'x-api-key': plainKey });

  async function tokenHeaders(
    ctx: Awaited<ReturnType<typeof createTestContext>>,
    over: Partial<Parameters<typeof accessTokensService.create>[0]> = {},
  ) {
    const { token } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: ['logs', 'traces', 'alerts'],
      allProjects: true,
      projectIds: [],
      expiresAt: null,
      ...over,
    });
    return { authorization: `Bearer ${token}` };
  }

  describe('authentication', () => {
    it('401 with WWW-Authenticate without credentials', async () => {
      const res = await post({}, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.json()).toMatchObject({ error: expect.any(String), message: expect.any(String) });
    });

    it('403 for a write-only key', async () => {
      const ctx = await createTestContext();
      const write = await createTestApiKey({ projectId: ctx.project.id, type: 'write' });
      const res = await post(keyHeaders(write.plainKey), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(res.statusCode).toBe(403);
    });

    it('401 for a session token', async () => {
      const ctx = await createTestContext();
      const session = await createTestSession(ctx.user.id);
      const res = await post({ authorization: `Bearer ${session.token}` }, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(res.statusCode).toBe(401);
    });

    it('405 with Allow: POST on GET and DELETE', async () => {
      for (const method of ['GET', 'DELETE'] as const) {
        const res = await app.inject({ method, url: '/mcp' });
        expect(res.statusCode).toBe(405);
        expect(res.headers.allow).toBe('POST');
      }
    });
  });

  describe('protocol', () => {
    it('answers initialize with the logtide server info', async () => {
      const ctx = await createTestContext();
      const body = await rpc(keyHeaders(ctx.apiKey.plainKey), 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      expect(body.result.serverInfo.name).toBe('logtide');
    });

    it('lists every tool for a full key', async () => {
      const ctx = await createTestContext();
      const body = await rpc(keyHeaders(ctx.apiKey.plainKey), 'tools/list');
      expect(body.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([...ALL_TOOLS].sort());
    });

    it('lists only list_projects and the log tools for a logs-only token', async () => {
      const ctx = await createTestContext();
      const headers = await tokenHeaders(ctx, { scopes: ['logs'] });
      const body = await rpc(headers, 'tools/list');
      expect(body.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([...LOG_TOOLS].sort());
    });

    it('does not answer 500 for an unknown tool or a non-JSON body', async () => {
      const ctx = await createTestContext();
      const h = keyHeaders(ctx.apiKey.plainKey);
      const unknown = await post(h, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope', arguments: {} } });
      expect(unknown.statusCode).toBeLessThan(500);
      const body = unknown.json();
      expect(body.error !== undefined || body.result?.isError === true).toBe(true);
      const bad = await post(h, 'this is not json');
      expect(bad.statusCode).toBeLessThan(500);
    });
  });

  describe('batches', () => {
    it('rejects a JSON-RPC batch of two calls with 400 and runs no tool', async () => {
      const ctx = await createTestContext();
      const spy = vi.spyOn(queryService, 'queryLogs');
      const res = await post(keyHeaders(ctx.apiKey.plainKey), [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_logs', arguments: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_logs', arguments: {} } },
      ]);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Batch requests are not supported' },
        id: null,
      });
      expect(spy).not.toHaveBeenCalled();
    });

    it('lets a single-element array through', async () => {
      const ctx = await createTestContext();
      const res = await post(keyHeaders(ctx.apiKey.plainKey), [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
      expect(res.statusCode).toBe(200);
    });
  });

  describe('argument validation', () => {
    const BAD_UUID = 'not-a-uuid';

    it('rejects a malformed log id in get_log and get_log_context', async () => {
      const ctx = await createTestContext();
      const h = keyHeaders(ctx.apiKey.plainKey);
      for (const tool of ['get_log', 'get_log_context']) {
        const r = await call(h, tool, { logId: BAD_UUID });
        expect(r.isError).toBe(true);
        expect(r.text).toContain('logId must be a UUID');
      }
    });

    it('rejects a malformed rule id in get_alert_history', async () => {
      const ctx = await createTestContext();
      const r = await call(keyHeaders(ctx.apiKey.plainKey), 'get_alert_history', { ruleId: BAD_UUID });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('ruleId must be a UUID');
    });

    it('rejects offset 1001 and accepts 1000 on get_alert_history and search_traces', async () => {
      const ctx = await createTestContext();
      const h = keyHeaders(ctx.apiKey.plainKey);
      for (const tool of ['get_alert_history', 'search_traces']) {
        const over = await call(h, tool, { offset: 1001 });
        expect(over.isError).toBe(true);
        expect(over.text.toLowerCase()).toContain('offset');
        const ok = await call(h, tool, { offset: 1000 });
        expect(ok.isError).toBe(false);
      }
    });

    it('rejects an overlong trace id', async () => {
      const ctx = await createTestContext();
      const r = await call(keyHeaders(ctx.apiKey.plainKey), 'get_trace', { traceId: 'a'.repeat(129) });
      expect(r.isError).toBe(true);
    });

    it('rejects a window longer than 31 days in logs and traces tools, accepts exactly 31', async () => {
      const ctx = await createTestContext();
      const h = keyHeaders(ctx.apiKey.plainKey);
      const to = '2026-03-01T00:00:00.000Z';
      for (const tool of ['search_logs', 'list_services', 'top_errors', 'search_traces']) {
        const r = await call(h, tool, { from: '2026-01-28T23:59:59.000Z', to });
        expect(r.isError).toBe(true);
        expect(r.text).toBe('Time range cannot exceed 31 days');
      }
      const ok = await call(h, 'search_logs', { from: '2026-01-29T00:00:00.000Z', to });
      expect(ok.isError).toBe(false);
    });
  });

  describe('log tools', () => {
    it('search_logs returns the seeded log and defaults the limit to 50', async () => {
      const ctx = await createTestContext();
      await createTestLog({ projectId: ctx.project.id, message: 'needle in haystack', service: 'api' });
      const h = keyHeaders(ctx.apiKey.plainKey);
      const r = await call(h, 'search_logs', {});
      expect(r.isError).toBe(false);
      expect(r.data.logs).toHaveLength(1);
      expect(r.data.logs[0].message).toBe('needle in haystack');
      expect(r.data).toHaveProperty('hasMore');
      expect(r.data).toHaveProperty('nextCursor');

      const listed = await rpc(h, 'tools/list');
      const tool = listed.result.tools.find((t: { name: string }) => t.name === 'search_logs');
      expect(tool.inputSchema.properties.limit.default).toBe(50);
    });

    it('search_logs rejects limit 201 and from after to as tool errors', async () => {
      const ctx = await createTestContext();
      const h = keyHeaders(ctx.apiKey.plainKey);
      const tooMany = await call(h, 'search_logs', { limit: 201 });
      expect(tooMany.isError).toBe(true);
      const range = await call(h, 'search_logs', {
        from: '2026-01-02T00:00:00.000Z',
        to: '2026-01-01T00:00:00.000Z',
      });
      expect(range.isError).toBe(true);
      expect(range.text).toContain('from must be before to');
    });

    it('get_log returns the full message that search_logs truncated', async () => {
      const ctx = await createTestContext();
      const message = 'x'.repeat(5000);
      const seeded = await createTestLog({ projectId: ctx.project.id, message });
      const h = keyHeaders(ctx.apiKey.plainKey);
      const search = await call(h, 'search_logs', {});
      expect(search.data.logs[0].message.length).toBeLessThan(5000);
      expect(search.data.logs[0].message).toContain('call get_log for the full record');
      const full = await call(h, 'get_log', { logId: seeded.id });
      expect(full.data.message).toBe(message);
    });

    it('get_log_context, list_services and top_errors work', async () => {
      const ctx = await createTestContext();
      const t0 = Date.now();
      const logs = [];
      for (let i = 0; i < 3; i++) {
        logs.push(await createTestLog({
          projectId: ctx.project.id, service: 'svc-a', level: 'error', message: `boom ${i % 2}`,
          time: new Date(t0 - (3 - i) * 1000),
        }));
      }
      const h = keyHeaders(ctx.apiKey.plainKey);
      const context = await call(h, 'get_log_context', { logId: logs[1].id, before: 1, after: 1 });
      expect(context.isError).toBe(false);
      expect(context.data.before).toHaveLength(1);
      expect(context.data.after).toHaveLength(1);
      const services = await call(h, 'list_services', {});
      expect(JSON.stringify(services.data)).toContain('svc-a');
      const errors = await call(h, 'top_errors', {});
      expect(JSON.stringify(errors.data)).toContain('boom');
    });

    it('a multi-project token must name the project and the error lists both', async () => {
      const ctx = await createTestContext();
      const second = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id, name: 'Second' });
      const headers = await tokenHeaders(ctx, { scopes: ['logs'] });
      const r = await call(headers, 'search_logs', {});
      expect(r.isError).toBe(true);
      expect(r.text).toContain(ctx.project.id);
      expect(r.text).toContain(second.id);
    });

    it('a token reaching no projects lists none and fails tools with status 200', async () => {
      const ctx = await createTestContext();
      const headers = await tokenHeaders(ctx, { scopes: ['logs'], allProjects: false, projectIds: [] });
      const projects = await call(headers, 'list_projects', {});
      expect(projects.data.projects).toEqual([]);
      expect(projects.data.writableDataKinds).toEqual([]);
      const search = await call(headers, 'search_logs', {});
      expect(search.isError).toBe(true);
    });

    it('list_projects reports dataKinds and writableDataKinds, sorted', async () => {
      const ctx = await createTestContext();
      const { token } = await accessTokensService.create({
        ownerType: 'organization',
        organizationId: ctx.organization.id,
        userId: null,
        createdBy: ctx.user.id,
        name: 'rw',
        scopes: ['logs', 'alerts', 'dashboards'],
        writeScopes: ['dashboards', 'alerts'],
        allProjects: true,
        projectIds: [],
        expiresAt: null,
      });
      const res = await call({ authorization: `Bearer ${token}` }, 'list_projects', {});
      expect(res.data.dataKinds).toEqual(['alerts', 'dashboards', 'logs']);
      expect(res.data.writableDataKinds).toEqual(['alerts', 'dashboards']);
      const key = await call(keyHeaders(ctx.apiKey.plainKey), 'list_projects', {});
      expect(key.data.writableDataKinds).toEqual([]);
    });

    it('cannot read another project through projectId', async () => {
      const ctx = await createTestContext();
      const other = await createTestContext();
      await createTestLog({ projectId: other.project.id, message: 'secret' });
      const r = await call(keyHeaders(ctx.apiKey.plainKey), 'search_logs', { projectId: other.project.id });
      expect(r.isError).toBe(true);
      expect(r.text).not.toContain('secret');
    });
  });


  describe('request context', () => {
    it('hands the project organization to beforeQuery hooks', async () => {
      const ctx = await createTestContext();
      const seen: Array<{ organizationId: string | null; projectIds: string[] }> = [];
      hooks.register('beforeQuery', (hookCtx) => {
        seen.push({ organizationId: hookCtx.organizationId, projectIds: hookCtx.projectIds });
      });
      const r = await call(keyHeaders(ctx.apiKey.plainKey), 'search_logs', {});
      expect(r.isError).toBe(false);
      expect(seen).toEqual([{ organizationId: ctx.organization.id, projectIds: [ctx.project.id] }]);
    });

    it('writes CORS headers on a /mcp response for an allowed origin', async () => {
      const ctx = await createTestContext();
      const res = await post(
        { ...keyHeaders(ctx.apiKey.plainKey), origin: 'https://agent.example.com' },
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      );
      expect(res.statusCode).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBe('https://agent.example.com');
    });
  });

  describe('isolation', () => {
    it('get_log and get_log_context do not read a log of another project', async () => {
      const ctx = await createTestContext();
      const other = await createTestContext();
      const foreign = await createTestLog({ projectId: other.project.id, message: 'foreign-secret' });
      const h = keyHeaders(ctx.apiKey.plainKey);
      const log = await call(h, 'get_log', { projectId: ctx.project.id, logId: foreign.id });
      expect(log.isError).toBe(true);
      expect(log.text).not.toContain('foreign-secret');
      const around = await call(h, 'get_log_context', { projectId: ctx.project.id, logId: foreign.id });
      expect(around.isError).toBe(true);
      expect(around.text).not.toContain('foreign-secret');
    });

    it('get_alert_history hides history of a rule in an unreachable project of the same organization', async () => {
      const ctx = await createTestContext();
      const hidden = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      const visibleRule = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      const hiddenRule = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: hidden.id });
      await db.insertInto('alert_history').values({ rule_id: visibleRule.id, triggered_at: new Date(), log_count: 1 }).execute();
      await db.insertInto('alert_history').values({ rule_id: hiddenRule.id, triggered_at: new Date(), log_count: 2 }).execute();
      const headers = await tokenHeaders(ctx, { scopes: ['alerts'], allProjects: false, projectIds: [ctx.project.id] });
      const all = await call(headers, 'get_alert_history', {});
      expect(all.data.history.map((h: { ruleId: string }) => h.ruleId)).toEqual([visibleRule.id]);
      const byRule = await call(headers, 'get_alert_history', { ruleId: hiddenRule.id });
      expect(byRule.data.history).toEqual([]);
    });
  });

  describe('metric alert history scope', () => {
    type Ctx = Awaited<ReturnType<typeof createTestContext>>;
    async function seedMetricRule(ctx: Ctx, queryProjectIds: string[] | null) {
      const rule = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      const metricConfig = {
        query: {
          projectIds: queryProjectIds,
          queries: [{ id: 'a', metricName: 'cpu', aggregation: 'avg' }],
          formulas: [],
        },
        condition: 'above', threshold: 90, window: '5m', forEvaluations: 1, severity: 'high',
      };
      await db.updateTable('alert_rules')
        .set({ alert_type: 'metric', metric_config: JSON.stringify(metricConfig) as never })
        .where('id', '=', rule.id).execute();
      await db.insertInto('alert_history').values({
        rule_id: rule.id, triggered_at: new Date(), log_count: 0,
        metric_metadata: JSON.stringify({ value: 93.5, threshold: 90 }) as never,
      }).execute();
    }
    const history = async (ctx: Ctx) => {
      const headers = await tokenHeaders(ctx, { scopes: ['alerts'], allProjects: false, projectIds: [ctx.project.id] });
      return (await call(headers, 'get_alert_history', {})).data.history[0];
    };

    it('redacts the value of a project metric rule whose query is organization-wide', async () => {
      const ctx = await createTestContext();
      await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      await seedMetricRule(ctx, null);
      expect(await history(ctx)).toMatchObject({ value: null, valueRedacted: true });
    });

    it('shows the value when the query projectIds are all reachable', async () => {
      const ctx = await createTestContext();
      await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      await seedMetricRule(ctx, [ctx.project.id]);
      expect(await history(ctx)).toMatchObject({ value: 93.5, valueRedacted: false });
    });

    it('redacts when one query project is outside the context', async () => {
      const ctx = await createTestContext();
      const other = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      await seedMetricRule(ctx, [ctx.project.id, other.id]);
      expect(await history(ctx)).toMatchObject({ value: null, valueRedacted: true });
    });
  });

  describe('trace tools', () => {
    it('get_trace with a traces-only token returns spans and no logs key', async () => {
      const ctx = await createTestContext();
      const traceId = 'a'.repeat(32);
      await createTestTrace({ projectId: ctx.project.id, organizationId: ctx.organization.id, traceId });
      await createTestSpan({ projectId: ctx.project.id, organizationId: ctx.organization.id, traceId });
      await createTestLog({ projectId: ctx.project.id, trace_id: traceId, message: 'in trace' });
      const headers = await tokenHeaders(ctx, { scopes: ['traces'] });
      const r = await call(headers, 'get_trace', { traceId });
      expect(r.isError).toBe(false);
      expect(r.data.spans.length).toBeGreaterThan(0);
      expect(r.data).not.toHaveProperty('logs');
      expect(r.text).not.toContain('in trace');
    });

    it('get_trace includes logs when the context has the logs scope', async () => {
      const ctx = await createTestContext();
      const traceId = 'b'.repeat(32);
      await createTestTrace({ projectId: ctx.project.id, organizationId: ctx.organization.id, traceId });
      await createTestSpan({ projectId: ctx.project.id, organizationId: ctx.organization.id, traceId });
      await createTestLog({ projectId: ctx.project.id, trace_id: traceId, message: 'in trace' });
      const r = await call(keyHeaders(ctx.apiKey.plainKey), 'get_trace', { traceId });
      expect(r.data.logs).toHaveLength(1);
    });


    it('get_trace caps spans at 500 and reports the total', async () => {
      const ctx = await createTestContext();
      const traceId = 'd'.repeat(32);
      await createTestTrace({ projectId: ctx.project.id, organizationId: ctx.organization.id, traceId });
      const fake = Array.from({ length: 501 }, (_, i) => ({ span_id: String(i), trace_id: traceId }));
      vi.spyOn(tracesService, 'getTraceSpans').mockResolvedValue(fake as never);
      const r = await call(keyHeaders(ctx.apiKey.plainKey), 'get_trace', { traceId, includeLogs: false });
      expect(r.data.spans).toHaveLength(500);
      expect(r.data.spanCount).toBe(501);
      expect(r.data.spansTruncated).toBe(true);
    });

    it('get_trace reports spansTruncated false for a small trace', async () => {
      const ctx = await createTestContext();
      const traceId = 'e'.repeat(32);
      await createTestTrace({ projectId: ctx.project.id, organizationId: ctx.organization.id, traceId });
      await createTestSpan({ projectId: ctx.project.id, organizationId: ctx.organization.id, traceId });
      const r = await call(keyHeaders(ctx.apiKey.plainKey), 'get_trace', { traceId });
      expect(r.data.spanCount).toBe(1);
      expect(r.data.spansTruncated).toBe(false);
    });

    it('search_traces lists seeded traces', async () => {
      const ctx = await createTestContext();
      await createTestTrace({ projectId: ctx.project.id, organizationId: ctx.organization.id, traceId: 'c'.repeat(32) });
      const r = await call(keyHeaders(ctx.apiKey.plainKey), 'search_traces', { from: new Date(Date.now() - 86400000).toISOString() });
      expect(r.isError).toBe(false);
      expect(JSON.stringify(r.data)).toContain('c'.repeat(32));
    });
  });

  describe('alert tools', () => {
    it('list_alert_rules never exposes the webhook url or recipients', async () => {
      const ctx = await createTestContext();
      const rule = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      await db
        .updateTable('alert_rules')
        .set({ webhook_url: 'https://hooks.example.com/SECRET-HOOK', email_recipients: ['ceo@secret-corp.example'] })
        .where('id', '=', rule.id)
        .execute();
      const r = await call(keyHeaders(ctx.apiKey.plainKey), 'list_alert_rules', {});
      expect(r.isError).toBe(false);
      expect(r.text).toContain(rule.name);
      expect(r.text).not.toContain('SECRET-HOOK');
      expect(r.text).not.toContain('secret-corp');
    });

    it('list_alert_rules hides rules of unreachable projects but keeps org-wide ones', async () => {
      const ctx = await createTestContext();
      const hidden = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
      await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id, name: 'visible-rule' });
      await createTestAlertRule({ organizationId: ctx.organization.id, projectId: hidden.id, name: 'hidden-rule' });
      await createTestAlertRule({ organizationId: ctx.organization.id, projectId: null, name: 'org-wide-rule' });
      const headers = await tokenHeaders(ctx, { scopes: ['alerts'], allProjects: false, projectIds: [ctx.project.id] });
      const r = await call(headers, 'list_alert_rules', {});
      expect(r.text).toContain('visible-rule');
      expect(r.text).toContain('org-wide-rule');
      expect(r.text).not.toContain('hidden-rule');
    });

    it('get_alert_history returns history of reachable rules', async () => {
      const ctx = await createTestContext();
      const rule = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id });
      await db.insertInto('alert_history').values({ rule_id: rule.id, triggered_at: new Date(), log_count: 12 }).execute();
      const r = await call(keyHeaders(ctx.apiKey.plainKey), 'get_alert_history', {});
      expect(r.isError).toBe(false);
      expect(r.data.history).toHaveLength(1);
      expect(r.data.history[0].ruleId).toBe(rule.id);
    });
  });
});
