import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { metricsService } from '../../../modules/metrics/service.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { truncateAllTables, createTestContext } from '../../helpers/index.js';
import {
  MAX_OVERVIEW_METRICS_PER_SERVICE,
  MAX_OVERVIEW_SERVICES,
  MAX_POINTS_PER_SERIES,
  viewMetricSeries,
  viewMetricsOverview,
} from '../../../modules/mcp/views/metrics.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const METRIC_TOOLS = ['list_metrics', 'get_metric_labels', 'query_metric', 'metrics_overview'];

describe('MCP metric tools', () => {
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

  async function rpc(headers: Record<string, string>, method: string, params?: unknown) {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, ...headers },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  async function call(headers: Record<string, string>, name: string, args: Record<string, unknown> = {}) {
    const body = await rpc(headers, 'tools/call', { name, arguments: args });
    const text: string = body.result.content[0].text;
    return { isError: body.result.isError === true, text, data: body.result.isError ? null : JSON.parse(text) };
  }

  const keyHeaders = (plainKey: string) => ({ 'x-api-key': plainKey });

  async function ingest(ctx: Awaited<ReturnType<typeof createTestContext>>, metricName: string, host: string) {
    const now = Date.now();
    await metricsService.ingestMetrics(
      [10, 20, 30].map((value, i) => ({
        time: new Date(now - (3 - i) * 60_000),
        organizationId: ctx.organization.id,
        projectId: ctx.project.id,
        metricName,
        metricType: 'gauge' as const,
        value,
        serviceName: 'svc-a',
        attributes: { host },
      })),
      ctx.project.id,
      ctx.organization.id,
    );
  }

  it('lists the four tools for a full API key', async () => {
    const ctx = await createTestContext();
    const body = await rpc(keyHeaders(ctx.apiKey.plainKey), 'tools/list');
    const names: string[] = body.result.tools.map((t: { name: string }) => t.name);
    for (const n of METRIC_TOOLS) expect(names).toContain(n);
    const tools = body.result.tools.filter((t: { name: string }) => METRIC_TOOLS.includes(t.name));
    for (const t of tools) expect(t.annotations.readOnlyHint).toBe(true);
  });

  it('does not list them for a token without metrics', async () => {
    const ctx = await createTestContext();
    const { token } = await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: ['logs'],
      allProjects: true,
      projectIds: [],
      expiresAt: null,
    });
    const body = await rpc({ authorization: `Bearer ${token}` }, 'tools/list');
    const names: string[] = body.result.tools.map((t: { name: string }) => t.name);
    for (const n of METRIC_TOOLS) expect(names).not.toContain(n);
  });

  it('returns the own project data', async () => {
    const ctx = await createTestContext();
    await ingest(ctx, 'cpu.load', 'h1');
    const h = keyHeaders(ctx.apiKey.plainKey);

    const names = await call(h, 'list_metrics', {});
    expect(names.data.metrics.map((m: { name: string }) => m.name)).toContain('cpu.load');
    const filtered = await call(h, 'list_metrics', { search: 'nomatch' });
    expect(filtered.data.metrics).toEqual([]);

    const keys = await call(h, 'get_metric_labels', { metricName: 'cpu.load' });
    expect(keys.data.labelKeys).toContain('host');
    const values = await call(h, 'get_metric_labels', { metricName: 'cpu.load', labelKey: 'host' });
    expect(values.data.values).toEqual(['h1']);

    const q = await call(h, 'query_metric', { metricName: 'cpu.load', aggregation: 'max', groupBy: ['host'], filters: { host: ['h1'] } });
    expect(q.isError).toBe(false);
    expect(q.data.series.length).toBe(1);
    expect(q.data.series[0].labels).toEqual({ host: 'h1' });
    expect(Math.max(...q.data.series[0].points.map((p: { value: number }) => p.value))).toBe(30);
    expect(q.data.truncated).toBe(false);

    const zoned = await call(h, 'query_metric', {
      metricName: 'cpu.load',
      aggregation: 'max',
      timezone: 'Europe/Rome',
      from: new Date(Date.now() - 20 * 86_400_000).toISOString(),
    });
    expect(zoned.data).toMatchObject({ interval: '1d', dayZone: 'Europe/Rome' });
    expect((await call(h, 'query_metric', { metricName: 'cpu.load', aggregation: 'max', timezone: 'Mars/Olympus' })).isError).toBe(true);

    const o = await call(h, 'metrics_overview', {});
    expect(o.isError).toBe(false);
    expect(o.data.services[0].serviceName).toBe('svc-a');
    expect(o.data.services[0].metrics[0].metricName).toBe('cpu.load');
  });

  it('answers not accessible for another project', async () => {
    const ctx = await createTestContext();
    const other = await createTestContext();
    await ingest(other, 'secret.metric', 'h9');
    const h = keyHeaders(ctx.apiKey.plainKey);
    const calls: Array<[string, Record<string, unknown>]> = [
      ['list_metrics', {}],
      ['get_metric_labels', { metricName: 'secret.metric' }],
      ['query_metric', { metricName: 'secret.metric', aggregation: 'avg' }],
      ['metrics_overview', {}],
    ];
    for (const [name, args] of calls) {
      const r = await call(h, name, { ...args, projectId: other.project.id });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('not accessible');
      expect(r.text).not.toContain('secret.metric');
    }
  });

  it('rejects a 40-day window', async () => {
    const ctx = await createTestContext();
    const to = new Date();
    const from = new Date(to.getTime() - 40 * 24 * 3600 * 1000);
    const r = await call(keyHeaders(ctx.apiKey.plainKey), 'list_metrics', { from: from.toISOString(), to: to.toISOString() });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('31 days');
  });

  it('caps series and points with truncated: true', async () => {
    const ctx = await createTestContext();
    const now = Date.now();
    const records = [];
    for (let s = 0; s < 25; s++) {
      records.push({
        time: new Date(now - 60_000),
        organizationId: ctx.organization.id,
        projectId: ctx.project.id,
        metricName: 'many',
        metricType: 'gauge' as const,
        value: s + 1,
        serviceName: 'svc-a',
        attributes: { host: `h${s}` },
      });
    }
    await metricsService.ingestMetrics(records, ctx.project.id, ctx.organization.id);
    const q = await call(keyHeaders(ctx.apiKey.plainKey), 'query_metric', { metricName: 'many', aggregation: 'max', groupBy: ['host'] });
    expect(q.data.series.length).toBe(20);
    expect(q.data.truncated).toBe(true);
  });

  it('caps points per series at 300 and keeps the newest, with truncated: true', () => {
    // The automatic bucket size never yields this many points, so the cap is a safeguard: test the view.
    const start = Date.UTC(2026, 0, 1);
    const buckets = Array.from({ length: 400 }, (_, i) => ({
      bucket: new Date(start + i * 60_000),
      value: i,
      labels: { host: 'h1' },
    }));
    const { series, truncated } = viewMetricSeries(buckets as never);
    expect(series).toHaveLength(1);
    expect(series[0].points).toHaveLength(MAX_POINTS_PER_SERIES);
    expect(series[0].points[MAX_POINTS_PER_SERIES - 1].value).toBe(399);
    expect(series[0].points[0].value).toBe(100);
    expect(truncated).toBe(true);
    expect(viewMetricSeries(buckets.slice(0, 300) as never).truncated).toBe(false);
  });

  it('caps the overview at 50 services and 50 metrics per service', () => {
    const metric = (n: number) => ({
      metricName: `m${n}`,
      metricType: 'gauge',
      latestValue: 1,
      avgValue: 1,
      minValue: 1,
      maxValue: 1,
      pointCount: 1,
    });
    const service = (n: number, metrics: number) => ({
      serviceName: `s${n}`,
      metrics: Array.from({ length: metrics }, (_, i) => metric(i)),
    });
    const wide = viewMetricsOverview({ services: Array.from({ length: 60 }, (_, i) => service(i, 1)) } as never);
    expect(wide.services).toHaveLength(MAX_OVERVIEW_SERVICES);
    expect(wide.truncated).toBe(true);
    const deep = viewMetricsOverview({ services: [service(0, 70)] } as never);
    expect(deep.services[0].metrics).toHaveLength(MAX_OVERVIEW_METRICS_PER_SERVICE);
    expect(deep.truncated).toBe(true);
    const small = viewMetricsOverview({ services: [service(0, 3)] } as never);
    expect(small.truncated).toBe(false);
  });
});
