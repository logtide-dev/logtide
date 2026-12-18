import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DIGEST_SECTION_DEFAULTS } from '@logtide/shared';
import crypto from 'node:crypto';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { generateDigestEmail } from '../../../lib/email-templates.js';
import { DigestGeneratorService } from '../../../modules/digests/generator.js';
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

  it('ER02 operation rows and the latency histogram', async () => {
    await store('exact', 100);
    expect('estimated' in (await get('/api/v1/traces/latency-histogram'))).toBe(false);

    await store('sampled', 10, { status_code: 'ERROR' });
    const { operations } = await get('/api/v1/traces/operations');
    const row = (name: string) => operations.find((o: any) => o.operation === name);
    expect(row('sampled')).toMatchObject({ count: 10, errorCount: 10, errorRate: 1, p95Ms: 100, estimated: true });
    expect(row('exact').count).toBe(1);
    expect('estimated' in row('exact')).toBe(false);

    const histogram = await get('/api/v1/traces/latency-histogram');
    expect(histogram.estimated).toBe(true);
    expect(histogram.counts.reduce((sum: number, c: number) => sum + c, 0)).toBe(11);
  });

  it('ER03 MCP aggregate_spans, find_slow_traces and compare_periods', async () => {
    await store('sampled', 10);
    const aggregate = await callTool('aggregate_spans', { groupBy: ['operation'] });
    expect(aggregate.estimated).toBe(true);
    expect(aggregate.groups[0]).toMatchObject({ values: ['sampled'], count: 10, stored: 1, estimated: true });

    const slow = await callTool('find_slow_traces', { service: 'api' });
    expect(slow.operations[0]).toMatchObject({ operation: 'sampled', count: 10, stored: 1, estimated: true });

    // One window each: the flag of either side marks the row.
    const earlier = { start_time: new Date(now - 90 * 60_000).toISOString(), end_time: new Date(now - 90 * 60_000 + 100).toISOString() };
    await store('was sampled', 10, earlier);
    await store('was sampled', 100);
    await store('exact', 100);
    const compared = await callTool('compare_periods', {});
    const rows = Object.fromEntries(compared.rows.map((r: any) => [r.operation, r]));
    expect(rows['sampled']).toMatchObject({ estimated: true, count: { baseline: null, current: 10 } });
    expect(rows['was sampled']).toMatchObject({ estimated: true, count: { baseline: 10, current: 1 } });
    expect('estimated' in rows['exact']).toBe(false);
  });

  it('ER04 digest traces section', async () => {
    const digest = async () => {
      const report = await new DigestGeneratorService().buildReportData(ctx.organization.id, 'Org', 'daily', {
        ...DIGEST_SECTION_DEFAULTS,
        traces: true,
      });
      return generateDigestEmail({ ...report, unsubscribeUrl: 'https://x.test/u', dashboardUrl: 'https://x.test/d' }).text;
    };
    await store('exact', 100);
    const exact = await digest();
    expect(exact).toContain('Spans: 1\n');
    expect(exact).not.toContain('(estimated)');
    await store('sampled', 10);
    const sampled = await digest();
    expect(sampled).toContain('Spans: 11 (estimated)\n');
    expect(sampled).toContain('api: 11 (estimated) calls');
  });

  it('ER05 dashboard trace panels', async () => {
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
      ) as Promise<{ estimated: boolean; series: Array<{ total?: number; spanCount?: number }> }>;
    const spans = (p: Awaited<ReturnType<typeof panel>>) =>
      p.series.reduce((sum, b) => sum + (b.total ?? b.spanCount ?? 0), 0);
    const expectBoth = async (count: number, estimated: boolean) => {
      for (const type of ['trace_volume', 'trace_latency'] as const) {
        const data = await panel(type);
        expect([type, spans(data), data.estimated]).toEqual([type, count, estimated]);
      }
    };
    await expectBoth(0, false);
    await store('exact', 100);
    await expectBoth(1, false);
    await store('sampled', 10);
    await expectBoth(11, true);
  });

  it('ER06 the trace list, facets, stats and span list count stored spans', async () => {
    for (let i = 0; i < 3; i++) await store('sampled', 10);
    // ClickHouse writes the trace summaries in the background.
    const list = await vi.waitFor(async () => {
      const body = await get('/api/v1/traces');
      expect(body.total).toBe(3);
      return body;
    }, 10_000);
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
    const series = () => getSourceTraceSeries(sources, 'service', 'api');
    const headline = async () => (await listServices(sources)).find((x) => x.name === 'api')!;

    await store('op', 100);
    expect('estimated' in (await series())).toBe(false);
    expect('estimated' in (await headline()).requestRate).toBe(false);

    await store('op', 10);
    expect(await series()).toMatchObject({ totals: { requests: 11 }, estimated: true });
    const api = await headline();
    expect(api.requestRate.value).toBeCloseTo(11 / 3600, 6);
    expect(api.requestRate.estimated).toBe(true);
    expect(api.errorRate.estimated).toBe(true);
    // Percentiles are computed on the stored spans.
    expect('estimated' in api.p95).toBe(false);
  });

  it('ER08 series points carry the stored spans and the average', async () => {
    await store('op', 10);
    await store('op', 100, { duration_ms: 1200, end_time: new Date(now - 58_800).toISOString() });
    const body = await get('/api/v1/spans/aggregate', { groupBy: 'operation', series: 'true' });
    expect(body.groups[0].series).toHaveLength(1);
    expect(body.groups[0].series[0]).toMatchObject({ count: 11, stored: 2, avgMs: 200 });
  });

  it('ER09 service map nodes and edges', async () => {
    const call = async (rate: number, caller: string, called: string) => {
      const base = {
        trace_id: crypto.randomBytes(9).toString('hex') + 'f'.repeat(14),
        start_time: new Date(now - 60_000).toISOString(),
        end_time: new Date(now - 59_900).toISOString(),
        duration_ms: 100,
        operation_name: 'op',
        status_code: 'OK' as const,
      };
      const parent = crypto.randomBytes(8).toString('hex');
      const spans: TransformedSpan[] = [
        { ...base, span_id: parent, service_name: caller, kind: 'SERVER' },
        { ...base, span_id: crypto.randomBytes(8).toString('hex'), parent_span_id: parent, service_name: called, kind: 'CLIENT' },
      ];
      await tracesService.ingestSpans(spans, aggregateTraces(spans), ctx.project.id, ctx.organization.id, {
        traceSampleRate: rate,
      });
    };
    await call(10, 'web', 'db');
    await call(100, 'cron', 'mail');
    const map = await tracesService.getEnrichedServiceDependencies(ctx.project.id, new Date(now - HOUR), new Date(now));
    expect(map.edges.find((e) => e.source === 'web')).toMatchObject({ callCount: 10, estimated: true });
    expect('estimated' in map.edges.find((e) => e.source === 'cron')!).toBe(false);
    expect(map.nodes.filter((n) => n.estimated).map((n) => n.name).sort()).toEqual(['db', 'web']);
  });

  it('ER10 counts are whole numbers where a screen or an assistant shows them', async () => {
    // 30 percent: every stored span stands for 3.33.
    const parent = crypto.randomBytes(8).toString('hex');
    const base = {
      trace_id: crypto.randomBytes(9).toString('hex') + 'f'.repeat(14),
      start_time: new Date(now - 60_000).toISOString(),
      end_time: new Date(now - 59_900).toISOString(),
      duration_ms: 100,
      operation_name: 'op',
      status_code: 'ERROR' as const,
    };
    const spans: TransformedSpan[] = [
      { ...base, span_id: parent, service_name: 'web', kind: 'SERVER' },
      ...Array.from({ length: 7 }, () => ({
        ...base, span_id: crypto.randomBytes(8).toString('hex'), parent_span_id: parent, service_name: 'db', kind: 'SERVER' as const,
      })),
    ];
    await tracesService.ingestSpans(spans, aggregateTraces(spans), ctx.project.id, ctx.organization.id, { traceSampleRate: 30 });

    const map = await tracesService.getEnrichedServiceDependencies(ctx.project.id, new Date(now - HOUR), new Date(now));
    expect(map.edges).toMatchObject([{ callCount: 23, estimated: true }]);
    expect(map.nodes.find((n) => n.name === 'db')).toMatchObject({ callCount: 23, totalCalls: 23, errorRate: 1 });

    const panel = (type: string) =>
      fetchPanelData(
        { type, title: 't', source: 'traces', projectId: ctx.project.id, serviceName: 'db', timeRange: '24h', showErrors: true, showPercentiles: ['p95'] } as never,
        { organizationId: ctx.organization.id, userId: ctx.user.id },
      ) as Promise<any>;
    expect((await panel('trace_volume')).series).toMatchObject([{ total: 23, errors: 23 }]);
    expect((await panel('trace_latency')).series).toMatchObject([{ spanCount: 23, errorRate: 1 }]);

    const sources = { organizationId: ctx.organization.id, projectIds: [ctx.project.id], from: new Date(now - HOUR), to: new Date(now) };
    const series = await getSourceTraceSeries(sources, 'service', 'db');
    expect(series.totals).toEqual({ requests: 23, errors: 23 });
    expect(series.buckets.filter((b) => b.requests > 0)).toMatchObject([{ requests: 23, errors: 23 }]);

    const aggregate = await callTool('aggregate_spans', { groupBy: ['service'] });
    expect(aggregate.groups.map((g: any) => [g.values[0], g.count, g.errorCount])).toEqual([['db', 23, 23], ['web', 3, 3]]);
    const slow = await callTool('find_slow_traces', { service: 'db' });
    expect(slow.operations[0].count).toBe(23);
    const compared = await callTool('compare_periods', {});
    expect(compared.rows.every((r: any) => Number.isInteger(r.count.current))).toBe(true);
  });

  it('ER11 the p95 of the stats line ignores the weights', async () => {
    // One slow span that stands for 1,000 and 99 fast ones stored in full, over two operations.
    for (let i = 0; i < 49; i++) await store('a', 100);
    for (let i = 0; i < 50; i++) await store('b', 100);
    await store('b', 0.1, { duration_ms: 9000, end_time: new Date(now - 51_000).toISOString() });
    expect((await get('/api/v1/traces/stats')).p95_duration_ms).toBe(100);
  });
});
