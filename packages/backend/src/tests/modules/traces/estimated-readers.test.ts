import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { fetchPanelData } from '../../../modules/custom-dashboards/panel-data-service.js';
import { getSourceTraceSeries } from '../../../modules/metrics/sources/traces.js';
import { listServices } from '../../../modules/metrics/sources/service.js';
import { aggregateTraces, type TransformedSpan } from '../../../modules/otlp/trace-transformer.js';
import { tracesService } from '../../../modules/traces/service.js';
import { createTestContext } from '../../helpers/factories.js';

const HOUR = 3600_000;

describe('estimated numbers of the span readers', () => {
  let app: any;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let now: number;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await db.deleteFrom('traces').execute();
    ctx = await createTestContext();
    now = Date.now();
  });
  afterEach(() => vi.restoreAllMocks());

  /** One span in a trace of its own, kept at every rate. */
  const store = async (operation: string, traceSampleRate: number, extra: Partial<TransformedSpan> = {}) => {
    const span: TransformedSpan = {
      trace_id: crypto.randomBytes(9).toString('hex') + 'f'.repeat(14),
      span_id: crypto.randomBytes(8).toString('hex'),
      service_name: 'api',
      operation_name: operation,
      start_time: new Date(now - 60_000).toISOString(),
      end_time: new Date(now - 59_900).toISOString(),
      duration_ms: 100,
      kind: 'SERVER',
      status_code: 'OK',
      ...extra,
    };
    await tracesService.ingestSpans([span], aggregateTraces([span]), ctx.project.id, ctx.organization.id, {
      traceSampleRate,
    });
  };

  const get = async (path: string, query: Record<string, string> = {}) => {
    const res = await app.inject({
      method: 'GET',
      url: path,
      headers: { 'x-api-key': ctx.apiKey.plainKey },
      query: {
        projectId: ctx.project.id,
        from: new Date(now - HOUR).toISOString(),
        to: new Date(now + HOUR).toISOString(),
        ...query,
      },
    });
    expect(res.statusCode, res.payload).toBe(200);
    return res.json();
  };

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const { token } = (await accessTokensService.create({
      ownerType: 'organization',
      organizationId: ctx.organization.id,
      userId: null,
      createdBy: ctx.user.id,
      name: 't',
      scopes: ['traces'] as never,
      allProjects: false,
      projectIds: [ctx.project.id],
      expiresAt: null,
    })) as { token: string };
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { projectId: ctx.project.id, ...args } },
      },
    });
    return JSON.parse(res.json().result.content[0].text);
  };

  it('ER01 span aggregate and heatmap bodies', async () => {
    await store('exact', 100);
    let body = await get('/api/v1/spans/aggregate', { groupBy: 'operation' });
    expect(body.estimated).toBe(false);
    expect(body.groups[0]).toMatchObject({ count: 1, stored: 1, estimated: false });
    expect((await get('/api/v1/spans/heatmap')).estimated).toBe(false);

    await store('sampled', 10);
    body = await get('/api/v1/spans/aggregate', { groupBy: 'operation', series: 'true' });
    expect(body.estimated).toBe(true);
    expect(body.groups.map((g: any) => [g.values[0], g.count, g.stored, g.estimated])).toEqual([
      ['sampled', 10, 1, true],
      ['exact', 1, 1, false],
    ]);
    const heatmap = await get('/api/v1/spans/heatmap');
    expect(heatmap.estimated).toBe(true);
    expect(heatmap.cells.reduce((sum: number, c: any) => sum + c.count, 0)).toBe(11);
  });

  it('ER02 operation rows and the latency histogram carry the flag of the storage layer', async () => {
    const stat = { service: 'api', count: 1, errorCount: 0, avgMs: 1, p50Ms: 1, p95Ms: 1, p99Ms: 1 };
    vi.spyOn(reservoir, 'getOperationStats').mockResolvedValue([
      { ...stat, operation: 'sampled', count: 10, estimated: true },
      { ...stat, operation: 'exact' },
    ] as never);
    const { operations } = await get('/api/v1/traces/operations');
    const row = (name: string) => operations.find((o: any) => o.operation === name);
    expect(row('sampled').estimated).toBe(true);
    expect('estimated' in row('exact')).toBe(false);

    const histogram = vi.spyOn(reservoir, 'getLatencyHistogram');
    histogram.mockResolvedValueOnce({ bounds: [1], counts: [10, 0], estimated: true } as never);
    expect(await get('/api/v1/traces/latency-histogram')).toEqual({ bounds: [1], counts: [10, 0], estimated: true });
    histogram.mockResolvedValueOnce({ bounds: [1], counts: [1, 0] });
    expect(await get('/api/v1/traces/latency-histogram')).toEqual({ bounds: [1], counts: [1, 0] });
  });

  it('ER03 MCP aggregate_spans, find_slow_traces and compare_periods', async () => {
    await store('sampled', 10);
    const aggregate = await callTool('aggregate_spans', { groupBy: ['operation'] });
    expect(aggregate.estimated).toBe(true);
    expect(aggregate.groups[0]).toMatchObject({ values: ['sampled'], count: 10, stored: 1, estimated: true });

    const slow = await callTool('find_slow_traces', { service: 'api' });
    expect(slow.operations[0]).toMatchObject({ operation: 'sampled', count: 10, stored: 1, estimated: true });

    const op = { service: 'api', count: 1, errorCount: 0, errorRate: 0, avgMs: 1, p50Ms: 1, p95Ms: 1, p99Ms: 1, throughputPerMin: 1 };
    const operations = vi.spyOn(tracesService, 'getOperations');
    // One read per window: the flag of either side marks the row.
    operations.mockResolvedValueOnce([{ ...op, operation: 'now' , estimated: true }, { ...op, operation: 'never' }]);
    operations.mockResolvedValueOnce([{ ...op, operation: 'before', estimated: true }, { ...op, operation: 'now' }]);
    const compared = await callTool('compare_periods', {});
    const flags = Object.fromEntries(compared.rows.map((r: any) => [r.operation, r.estimated]));
    expect(flags).toEqual({ now: true, before: true, never: undefined });
  });

  it('ER05 dashboard trace panels', async () => {
    const bucket = { time: new Date(now), spanCount: 10, errorCount: 0, p50: 1, p95: 1, p99: 1 };
    const series = vi.spyOn(reservoir, 'getSpanTimeseries');
    const scope = { organizationId: ctx.organization.id, userId: ctx.user.id };
    const panel = (type: 'trace_volume' | 'trace_latency') =>
      fetchPanelData(
        {
          type,
          title: 't',
          source: 'traces',
          projectId: ctx.project.id,
          serviceName: null,
          timeRange: '24h',
          ...(type === 'trace_volume' ? { showErrors: true } : { showPercentiles: ['p95'] }),
        } as never,
        scope,
      ) as Promise<{ estimated: boolean }>;
    for (const type of ['trace_volume', 'trace_latency'] as const) {
      series.mockResolvedValueOnce([bucket, { ...bucket, estimated: true }] as never);
      expect((await panel(type)).estimated).toBe(true);
      series.mockResolvedValueOnce([bucket]);
      expect((await panel(type)).estimated).toBe(false);
    }
  });

  it('ER06 the trace list, facets, stats and span list count stored spans', async () => {
    for (let i = 0; i < 3; i++) await store('sampled', 10);
    const list = await get('/api/v1/traces');
    expect(list.total).toBe(3);
    expect(list.traces.map((t: any) => t.span_count)).toEqual([1, 1, 1]);
    const facets = await get('/api/v1/traces/facets');
    expect(JSON.stringify(facets)).toContain('"count":3');
    expect(JSON.stringify(facets)).not.toContain('30');
    expect(await get('/api/v1/traces/stats')).toMatchObject({ total_traces: 3, total_spans: 3 });
    expect((await get('/api/v1/spans')).total).toBe(3);
  });

  it('ER07 source pages of the metrics section', async () => {
    const sources = {
      organizationId: ctx.organization.id,
      projectIds: [ctx.project.id],
      from: new Date(now - HOUR),
      to: new Date(now),
    };
    const bucket = { time: new Date(now - 60_000), spanCount: 10, errorCount: 0, p50: 1, p95: 1, p99: 1 };
    const series = vi.spyOn(reservoir, 'getSpanTimeseries');
    series.mockResolvedValueOnce([{ ...bucket, estimated: true }] as never);
    expect((await getSourceTraceSeries(sources, 'service', 'api')).estimated).toBe(true);
    series.mockResolvedValueOnce([bucket]);
    expect('estimated' in (await getSourceTraceSeries(sources, 'service', 'api'))).toBe(false);

    await store('op', 10);
    const health = { serviceName: 'api', totalCalls: 10, totalErrors: 0, avgLatencyMs: 1, p95LatencyMs: 1 };
    const stat = { service: 'api', operation: 'op', count: 10, errorCount: 0, avgMs: 1, p50Ms: 1, p95Ms: 1, p99Ms: 1 };
    const healthStats = vi.spyOn(reservoir, 'getServiceHealthStats').mockResolvedValue([health]);
    const operationStats = vi.spyOn(reservoir, 'getOperationStats');
    const headline = async () => (await listServices(sources)).find((s) => s.name === 'api')!;

    operationStats.mockResolvedValue([{ ...stat, estimated: true }] as never);
    let api = await headline();
    expect(api.requestRate.estimated).toBe(true);
    expect(api.errorRate.estimated).toBe(true);
    // Percentiles are computed on the stored spans.
    expect('estimated' in api.p95).toBe(false);

    operationStats.mockResolvedValue([stat]);
    api = await headline();
    expect('estimated' in api.requestRate).toBe(false);

    // A service without entry spans falls back to its health stats.
    operationStats.mockResolvedValue([]);
    healthStats.mockResolvedValue([{ ...health, estimated: true }] as never);
    expect((await headline()).requestRate.estimated).toBe(true);
  });
});
