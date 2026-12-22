import { describe, it, expect, vi } from 'vitest';
import type { ClickHouseClient } from '@clickhouse/client';
import {
  CLICKHOUSE_GROUP_BY_SPILL_BYTES,
  SPAN_TWO_PHASE_MAX_LIMIT,
  assembleLatencyHistogram,
  assembleSpanAggregate,
  buildSpanConditions,
  buildTraceConditions,
  entryProbeSql,
  latencyHistogramSql,
  normalizeEntryParams,
  operationStatsSql,
  routeAttributeFilters,
  spanAggregateSeriesSql,
  spanHeatmapSql,
  spanDurationRankSql,
  spanAttributeKeysSql,
  traceStatsSql,
  spanAggregateSql,
  spanOrderSql,
  spanTimeseriesSql,
  traceFacetsOneReadSql,
  traceOrderSql,
  traceSpanMatchSql,
} from './apm-queries.js';
import { serviceDependenciesSql as mpServiceDependenciesSql, serviceHealthSql as mpServiceHealthSql } from './apm-queries.js';
import { ClickHouseEngine } from './clickhouse-engine.js';
import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { traceFacetScopes } from '../../core/normalize.js';
import type { MetadataFilter, SpanAggregateParams, SpanQueryParams, TraceFacetParams, TraceQueryParams } from '../../core/types.js';

const from = new Date('2026-01-01T10:00:00.000Z');
const to = new Date('2026-01-01T11:00:00.000Z');
const spanBase: SpanQueryParams = { projectId: 'p1', from, to };
const traceBase: TraceQueryParams = { projectId: 'p1', from, to };
const eq = (key: string, value: string): MetadataFilter => ({ key, op: 'equals', value, include_missing: false });

type Call = { query: string; query_params: Record<string, unknown> };

function stubEngine(rowsPerCall: Record<string, unknown>[][] = []) {
  let call = 0;
  const query = vi.fn(async (_args: unknown) => {
    const rows = rowsPerCall[call++] ?? [];
    return { json: async () => rows };
  });
  const client = { query } as unknown as ClickHouseClient;
  const engine = new ClickHouseEngine(
    { host: 'localhost', port: 18123, database: 'unused', username: 'default', password: '' },
    { client, skipInitialize: true },
  );
  return { engine, query, calls: () => query.mock.calls.map((c) => c[0] as Call) };
}

const whereOf = (sql: string) => sql.slice(sql.indexOf(' WHERE '), sql.includes(' ORDER BY ') ? sql.indexOf(' ORDER BY ') : undefined);

describe('clickhouse spanAggregateSql', () => {
  const agg = (groupBy: SpanAggregateParams['groupBy'], extra: Partial<SpanAggregateParams> = {}) =>
    spanAggregateSql({ projectId: 'p1', from, to, groupBy: groupBy ?? [], orderBy: 'count', limit: 20, ...extra });
  const EVIL = "x'); DROP TABLE spans; --";

  it('binds an attribute key: never in the query text, same text for any key', () => {
    const evil = agg([{ attribute: EVIL }]);
    const plain = agg([{ attribute: 'route' }]);
    for (const q of [evil.top, evil.total!]) {
      expect(q.query).not.toContain('DROP');
      expect(Object.values((q.parameters as Record<string, unknown>[])[0])).toContain(EVIL);
    }
    expect(evil.top.query).toBe(plain.top.query);
    expect(evil.total!.query).toBe(plain.total!.query);
  });

  it('groups by the dimension aliases, orders by the measure then values with nulls last', () => {
    const { top, total } = agg([{ field: 'kind' }, { attribute: 'resource.env' }], { orderBy: 'errorRate', limit: 7 });
    expect(top.query).toContain('kind AS g0');
    expect(top.query).toContain('resource_attributes');
    expect(top.query).toContain('GROUP BY g0, g1');
    expect(top.query).toContain('ORDER BY error_count / n DESC, g0 ASC NULLS LAST, g1 ASC NULLS LAST LIMIT {p_glimit:UInt32}');
    expect(top.query).toContain('quantiles(0.5, 0.95, 0.99)(duration_ms)');
    expect((top.parameters as Record<string, unknown>[])[0]).toMatchObject({ p_glimit: 7, p_g1: 'env' });
    expect(total!.query).toContain('LIMIT {p_gcap:UInt32}');
    expect((total!.parameters as Record<string, unknown>[])[0]).toMatchObject({ p_gcap: 10_000 });
    expect(top.query).toContain('time >= {p_from:DateTime64(3)}');
  });

  it('minStored, onlyGroups and the direction apply to both queries, every value bound', () => {
    const { top, total } = agg([{ field: 'service' }, { attribute: 'region' }], { orderDirection: 'asc', minStored: 7, onlyGroups: [['api', null], ['web', EVIL]] });
    for (const q of [top, total!]) {
      expect(q.query).toContain("((g0 = {p_og0_0:String} AND isNull(CAST(g1, 'Nullable(String)'))) OR (g0 = {p_og1_0:String} AND g1 = {p_og1_1:String}))");
      expect(q.query).toContain('GROUP BY g0, g1 HAVING count() >= {p_minstored:UInt32}');
      expect((q.parameters as Record<string, unknown>[])[0]).toMatchObject({ p_og0_0: 'api', p_og1_0: 'web', p_og1_1: EVIL, p_minstored: 7 });
    }
    expect(top.query).toContain('ORDER BY n ASC, g0 ASC NULLS LAST');
  });

  it('zero dimensions: no GROUP BY and no total query', () => {
    const { top, total } = agg([]);
    expect(top.query).not.toContain('GROUP BY');
    expect(total).toBeNull();
  });

  it('assembles rows, drops an empty no-dimension row and labels percentiles', () => {
    const row = (stored: number, g0: string | null, weight = 1) =>
      ({ g0, n: stored * weight, error_count: weight, stored: String(stored), estimated: weight > 1 ? 1 : 0, avg_ms: 2, sum_ms: 2 * stored * weight, p: [1, 2, 3] });
    // The limit of the exact percentiles is on the stored spans, not on their weights.
    const small = assembleSpanAggregate([row(8192, 'a', 10), row(3, null)], [{ n: '2' }], 1);
    expect(small).toEqual({
      groups: [
        { values: ['a'], count: 81920, errorCount: 10, stored: 8192, estimated: true, avgMs: 2, p50Ms: 1, p95Ms: 2, p99Ms: 3, sumMs: 163840 },
        { values: [null], count: 3, errorCount: 1, stored: 3, estimated: false, avgMs: 2, p50Ms: 1, p95Ms: 2, p99Ms: 3, sumMs: 6 },
      ],
      totalGroups: 2,
      percentiles: 'exact',
      estimated: true,
    });
    expect(assembleSpanAggregate([row(8193, 'a')], [{ n: '1' }], 1).percentiles).toBe('approximate');
    expect(assembleSpanAggregate([{ n: 0, error_count: 0, stored: '0', estimated: 0, avg_ms: null, sum_ms: 0, p: [0, 0, 0] }], null, 0))
      .toEqual({ groups: [], totalGroups: 0, percentiles: 'exact', estimated: false });
  });
});

describe('clickhouse spanAggregateSeriesSql', () => {
  const scope = (groupBy: SpanAggregateParams['groupBy']) =>
    ({ projectId: 'p1', from, to, groupBy: groupBy ?? [], orderBy: 'count' as const, limit: 20, bucketSeconds: 3600 });

  it('binds every group value, a null value is tested through a cast, buckets are epoch multiples', () => {
    const q = spanAggregateSeriesSql(scope([{ field: 'service' }, { attribute: 'tier' }]), [['api', 'gold'], ['web', null]]);
    const qp = (q.parameters as Record<string, unknown>[])[0];
    expect(q.query).toContain("isNull(CAST(g1, 'Nullable(String)'))");
    expect(q.query).not.toContain("'api'");
    expect(q.query).not.toContain('gold');
    expect(Object.values(qp)).toEqual(expect.arrayContaining(['api', 'gold', 'web', 'tier']));
    expect(qp.p_bms).toBe(3_600_000);
    expect(q.query).toContain('toUnixTimestamp64Milli(time) - positiveModulo(toUnixTimestamp64Milli(time), {p_bms:Int64}) AS bucket_ms');
    expect(q.query).toContain('ORDER BY bucket_ms ASC');
  });

  it('zero dimensions: no group predicate', () => {
    const q = spanAggregateSeriesSql(scope([]), [[]]);
    expect(q.query).not.toContain(' OR ');
    expect(q.query).toContain('GROUP BY bucket_ms');
  });
});

describe('clickhouse spanHeatmapSql', () => {
  it('groups by the epoch bucket of time and the upper-inclusive latency index, every value bound', () => {
    const q = spanHeatmapSql({ projectId: 'p1', from, to, bucketSeconds: 300, attributeFilters: [eq('route', "/x'; --")], minDurationMs: 5 });
    const qp = (q.parameters as Record<string, unknown>[])[0];
    expect(q.query).toContain('time >= {p_from:DateTime64(3)}');
    expect(q.query).toContain('toUnixTimestamp64Milli(time) - positiveModulo(toUnixTimestamp64Milli(time), {p_bms:Int64}) AS bucket_ms');
    expect(q.query).toContain('arrayCount(b -> b < duration_ms, {p_bounds:Array(UInt32)}) AS idx');
    expect(q.query).toContain('ORDER BY bucket_ms ASC, idx ASC');
    expect(q.query).not.toContain("/x'");
    expect(Object.values(qp)).toContain("/x'; --");
    expect(qp).toMatchObject({ p_bms: 300_000, p_bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS], p_smin: 5 });
    expect(q.query).not.toContain('start_time');
  });
});

describe('clickhouse spanDurationRankSql', () => {
  it('counts below, equal and all spans of one operation in one read, every value bound', () => {
    const operationName = "GET /x' OR '1'='1";
    const q = spanDurationRankSql({ projectId: 'p1', serviceName: 'api', operationName, from, to, durationMs: 20 });
    expect(q.query.match(/FROM spans/g)).toHaveLength(1);
    expect(q.query).toContain('countIf(duration_ms < {p_rank:Float64}) AS below');
    expect(q.query).toContain('countIf(duration_ms = {p_rank:Float64}) AS equal');
    expect(q.query).toContain('time >= {p_from:DateTime64(3)}');
    expect(q.query).not.toContain('GET /x');
    expect(q.query).not.toContain('start_time');
    expect(q.parameters![0]).toMatchObject({ p_pids: ['p1'], p_svc: ['api'], p_ops: [operationName], p_rank: 20 });
  });
});

describe('clickhouse spanAttributeKeysSql', () => {
  it('reads the JSON columns only from the time of the last sampled span on, every value bound', () => {
    const q = spanAttributeKeysSql({ projectId: ['p1', 'p2'], from, to, serviceName: "a'; --", limit: 7 });
    expect(q.query).toMatch(/time >= \(SELECT min\(time\) FROM \(SELECT time FROM spans WHERE .* ORDER BY time DESC LIMIT \{p_n:UInt32\}\)\)/);
    expect(q.query).toContain('LIMIT {p_klimit:UInt32}');
    expect(q.query).not.toContain("a'; --");
    expect(q.query).not.toContain('start_time');
    expect(q.parameters![0]).toMatchObject({ p_pids: ['p1', 'p2'], p_svc: ["a'; --"], p_n: 2000, p_klimit: 7 });
  });
});

describe('clickhouse traceStatsSql', () => {
  it('aggregates the traces of the shared trace conditions in one read, every value bound', () => {
    const params = { projectId: 'p1', from, to, operation: "x'; --", operationExact: "y'; --", error: true, rootServiceName: 'api' };
    const q = traceStatsSql(params);
    expect(String(q.query).match(/FROM traces FINAL WHERE/g)).toHaveLength(1);
    expect(q.query).toContain(buildTraceConditions(params, {}).join(' AND '));
    expect(q.query).not.toContain("'; --");
    expect(q.query).not.toContain('LIMIT');
  });
});

describe('clickhouse span conditions', () => {
  it('operation and legacy operationName both filter operation_name', () => {
    const qp: Record<string, unknown> = {};
    const conditions = buildSpanConditions({ ...spanBase, operationName: ['GET /a', 'GET /b'], operation: 'GET /a' }, qp);
    expect(conditions).toContain('operation_name IN {p_ops:Array(String)}');
    expect(conditions).toContain('operation_name = {p_op:String}');
    expect(qp).toMatchObject({ p_ops: ['GET /a', 'GET /b'], p_op: 'GET /a' });

    const single: Record<string, unknown> = {};
    expect(buildSpanConditions({ ...spanBase, operationName: 'GET /a' }, single)).toContain('operation_name IN {p_ops:Array(String)}');
    expect(single.p_ops).toEqual(['GET /a']);
  });

  it('duration filters are Float64 parameters and time stays the range column', () => {
    const qp: Record<string, unknown> = {};
    const conditions = buildSpanConditions({ ...spanBase, minDurationMs: 12.5, maxDurationMs: 300 }, qp);
    expect(conditions).toContain('duration_ms >= {p_smin:Float64}');
    expect(conditions).toContain('duration_ms <= {p_smax:Float64}');
    expect(qp).toMatchObject({ p_smin: 12.5, p_smax: 300 });
    expect(conditions[0]).toBe('time >= {p_from:DateTime64(3)}');
    expect(conditions.join(' ')).not.toContain('start_time');
    expect(conditions.join(' ')).not.toContain('12.5');
  });

  it('keeps the project, time and existing filters', () => {
    const qp: Record<string, unknown> = {};
    const conditions = buildSpanConditions({ ...spanBase, toExclusive: true, serviceName: 'api', kind: ['SERVER'], statusCode: 'ERROR', traceId: 't1' }, qp);
    expect(conditions).toEqual([
      'time >= {p_from:DateTime64(3)}',
      'time < {p_to:DateTime64(3)}',
      'project_id IN {p_pids:Array(String)}',
      'trace_id IN {p_tids:Array(String)}',
      'service_name IN {p_svc:Array(String)}',
      'kind IN {p_kind:Array(String)}',
      'status_code IN {p_sc:Array(String)}',
    ]);
    expect(qp).toMatchObject({ p_pids: ['p1'], p_tids: ['t1'], p_svc: ['api'], p_kind: ['SERVER'], p_sc: ['ERROR'] });
  });

  it('attribute filters route resource-prefixed keys to resource_attributes', () => {
    expect(routeAttributeFilters([eq('resource.service.version', '1.2'), eq('http.route', '/x')])).toEqual({
      attributes: [eq('http.route', '/x')],
      resource: [eq('service.version', '1.2')],
    });
    const qp: Record<string, unknown> = {};
    const conditions = buildSpanConditions({ ...spanBase, attributeFilters: [eq('resource.service.version', '1.2'), eq('http.route', '/x')] }, qp);
    const sql = conditions.join(' AND ');
    expect(sql).toContain('JSONHas(attributes, {p_afk0:String})');
    expect(sql).toContain('JSONHas(resource_attributes, {p_rfk0:String})');
    expect(qp).toMatchObject({ p_afk0: 'http.route', p_rfk0: 'service.version', p_rfk0s0: 'service', p_rfk0s1: 'version', p_rfv0: '1.2' });
  });

  it('sortBy duration maps to duration_ms with a span_id tie-break', () => {
    expect(spanOrderSql({ ...spanBase, sortBy: 'duration_ms', sortOrder: 'desc' })).toBe('ORDER BY duration_ms DESC, span_id ASC');
    expect(spanOrderSql({ ...spanBase, sortBy: 'duration', sortOrder: 'desc' })).toBe('ORDER BY duration_ms DESC, span_id ASC');
    expect(spanOrderSql({ ...spanBase, sortBy: 'end_time' })).toBe('ORDER BY end_time ASC, span_id ASC');
    expect(spanOrderSql(spanBase)).toBe('ORDER BY start_time ASC, span_id ASC');
    expect(spanOrderSql({ ...spanBase, sortBy: 'constructor' as never })).toBe('ORDER BY start_time ASC, span_id ASC');
  });

  const key = (span_id: string, duration_ms = 5) =>
    ({ project_id: 'p1', trace_id: 't1', time: '2026-01-01 10:00:00.123', start_time: '2026-01-01 10:00:00.123', span_id, duration_ms });
  const fullRow = (span_id: string, duration_ms = 5) => ({
    ...key(span_id, duration_ms), service_name: 'api', operation_name: 'GET /a',
    end_time: '2026-01-01 10:00:00.128', attributes: '{"k":"v"}',
  });

  it('querySpans count and keys share the WHERE and the keys are parametrized', async () => {
    const { engine, calls } = stubEngine([[{ count: '0' }], []]);
    await engine.querySpans({ ...spanBase, operationName: 'GET /a', attributeFilters: [eq('http.method', 'GET')], limit: 5, offset: 10 });
    const [count, page] = calls();
    expect(count.query).toMatch(/^SELECT count\(\) AS count FROM spans WHERE /);
    expect(whereOf(page.query)).toBe(whereOf(count.query));
    expect(page.query).toContain('ORDER BY start_time ASC, span_id ASC LIMIT {p_limit:UInt32} OFFSET {p_offset:UInt32}');
    expect(page.query_params).toMatchObject({ p_ops: ['GET /a'], p_limit: 5, p_offset: 10 });
    // No key on the page: no row is read.
    expect(calls()).toHaveLength(2);
  });

  it('querySpans picks the page from light columns, then reads whole rows by key, under the time limit', async () => {
    const { engine, query, calls } = stubEngine([[{ count: '9' }], [key('b', 9), key('a')], [fullRow('b', 9), fullRow('a')]]);
    const result = await engine.querySpans({ ...spanBase, sortBy: 'duration', sortOrder: 'desc', limit: 2 });
    const [, keys, rows] = calls();
    expect(keys.query).toMatch(/^SELECT project_id, trace_id, time, span_id, duration_ms FROM spans WHERE /);
    expect(keys.query).not.toContain('attributes');
    expect(rows.query).toMatch(/^SELECT \* FROM spans PREWHERE \(project_id, trace_id, time, span_id\) IN /);
    expect(rows.query).toContain('ORDER BY duration_ms DESC, span_id ASC');
    expect(rows.query).not.toContain("'a'");
    expect(rows.query_params).toMatchObject({ p_kspan: ['b', 'a'], p_pids: ['p1'] });
    expect(result.spans.map((s) => [s.spanId, s.durationMs, s.attributes])).toEqual([['b', 9, { k: 'v' }], ['a', 5, { k: 'v' }]]);
    expect(result).toMatchObject({ total: 9, hasMore: true });
    for (const [args] of query.mock.calls) expect(args).toMatchObject({ clickhouse_settings: { max_execution_time: 30 } });
  });

  it('querySpans reads a large page (a migration batch) in one go', async () => {
    const { engine, calls } = stubEngine([[{ count: '2' }], [fullRow('a'), fullRow('b')]]);
    const result = await engine.querySpans({ ...spanBase, limit: SPAN_TWO_PHASE_MAX_LIMIT + 1, offset: 10 });
    expect(result.spans.map((s) => s.spanId)).toEqual(['a', 'b']);
    expect(calls()).toHaveLength(2);
    expect(calls()[1].query).toMatch(/^SELECT \* FROM spans WHERE .* ORDER BY start_time ASC, span_id ASC LIMIT \{p_limit:UInt32\} OFFSET \{p_offset:UInt32\}$/);
    expect(calls()[1].query_params).toMatchObject({ p_limit: SPAN_TWO_PHASE_MAX_LIMIT + 1, p_offset: 10 });
  });

  it('querySpans with limit 0 only counts', async () => {
    const { engine, calls } = stubEngine([[{ count: '7' }]]);
    expect(await engine.querySpans({ ...spanBase, limit: 0 })).toMatchObject({ spans: [], total: 7, hasMore: true });
    expect(calls()).toHaveLength(1);
  });

  it('aggregateSpans lets every grouped read spill to disk, under the time limit', async () => {
    const { engine, query } = stubEngine([[{ g0: 'x', n: 1, error_count: 0, stored: '1', estimated: 0, avg_ms: 1, sum_ms: '1', p: [1, 1, 1] }], [{ n: '1' }], []]);
    await engine.aggregateSpans({ projectId: 'p1', from, to, groupBy: [{ attribute: 'req.id' }], bucketSeconds: 60 });
    expect(query.mock.calls).toHaveLength(3);
    for (const [args] of query.mock.calls) {
      expect(args).toMatchObject({
        clickhouse_settings: { max_execution_time: 30, max_bytes_before_external_group_by: String(CLICKHOUSE_GROUP_BY_SPILL_BYTES) },
      });
    }
  });
});

describe('clickhouse trace conditions', () => {
  it('trace span-match block is a tuple IN inside the window', () => {
    const qp: Record<string, unknown> = {};
    const sql = traceSpanMatchSql({ ...traceBase, operation: 'GET /x', attributeFilters: [eq('http.status_code', '500')] }, qp)!;
    expect(sql).toMatch(/^\(project_id, trace_id\) IN \(SELECT project_id, trace_id FROM spans WHERE /);
    expect(sql).toContain('project_id IN {p_pids:Array(String)}');
    expect(sql).toContain('time >= {p_from:DateTime64(3)}');
    expect(sql).toContain('time <= {p_to:DateTime64(3)}');
    expect(sql).toContain('operation_name = {p_op:String}');
    expect(sql).toContain('JSONHas(attributes, {p_tafk0:String})');
    expect(qp).toMatchObject({ p_op: 'GET /x', p_tafk0: 'http.status_code', p_tafv0: '500' });
  });

  it('no operation and no attribute filter means no span-match block', () => {
    expect(traceSpanMatchSql(traceBase, {})).toBeNull();
    expect(traceSpanMatchSql({ ...traceBase, attributeFilters: [] }, {})).toBeNull();
  });

  it('serviceName stays trace level when the block is active', () => {
    const qp: Record<string, unknown> = {};
    const active = buildTraceConditions({ ...traceBase, serviceName: ['api'], operation: 'GET /x' }, qp);
    expect(active).toContain('service_name IN {p_svc:Array(String)}');
    const block = active.find((c) => c.includes('IN (SELECT'));
    expect(block).toBeDefined();
    expect(block).not.toContain('service_name');
    expect(qp.p_svc).toEqual(['api']);
    expect(qp).not.toHaveProperty('p_ssvc');

    const inactive = buildTraceConditions({ ...traceBase, serviceName: 'api' }, {}).join(' AND ');
    expect(inactive).toContain('service_name IN {p_svc:Array(String)}');
    expect(inactive).not.toContain('IN (SELECT');
  });

  it('root service and root operation are query parameters, never SQL text', () => {
    const INJECTION = "x'; DROP TABLE traces; --";
    const SERVICE = "a,b' OR '1'='1";
    const qp: Record<string, unknown> = {};
    const sql = buildTraceConditions({ ...traceBase, organizationId: 'o1', rootServiceName: SERVICE, operationExact: INJECTION }, qp).join(' AND ');
    expect(sql).not.toContain(INJECTION);
    expect(sql).not.toContain('DROP');
    expect(sql).not.toContain('a,b');
    expect(sql).toContain("ifNull(nullIf(root_service_name, ''), toString(service_name)) IN {p_rsvc:Array(String)}");
    expect(sql).toContain('root_operation_name = {p_rootop:String}');
    expect(sql).toContain('organization_id IN {p_oids:Array(String)}');
    expect(qp).toMatchObject({ p_rsvc: [SERVICE], p_rootop: INJECTION, p_oids: ['o1'], p_pids: ['p1'] });
  });

  it('trace facets read traces FINAL once, each facet counting with the filters it does not own', () => {
    const INJECTION = "x'; DROP TABLE traces; --";
    const params: TraceFacetParams = {
      ...traceBase, serviceName: 'a,b', rootServiceName: 'api', operationExact: INJECTION, error: true, minDurationMs: 5, operation: 'db.query',
    };
    const q = traceFacetsOneReadSql(params, 7);
    const sql = String(q.query);
    expect(sql.match(/FROM traces FINAL/g)).toHaveLength(1);
    expect(sql).not.toContain(INJECTION);
    expect(sql).not.toContain('a,b');
    expect(q.parameters).toEqual([expect.objectContaining({
      p_rootop: INJECTION, p_svc: ['a,b'], p_rsvc: ['api'], p_error: 1, p_minDur: 5, p_op: 'db.query', p_flimit: 7,
    })]);

    // The WHERE holds what the three scopes share; each predicate is the rest of its facet's traceFacetScopes scope.
    const { serviceName: _s, rootServiceName: _r, operationExact: _o, error: _e, ...shared } = params;
    const common = buildTraceConditions(shared, {});
    const own = (scope: TraceQueryParams): string => buildTraceConditions(scope, {}).filter((c) => !common.includes(c)).join(' AND ');
    const scopes = traceFacetScopes(params);
    expect(sql).toContain(`FROM traces FINAL WHERE ${common.join(' AND ')} GROUP BY kv`);
    expect(sql).toContain(
      `countIf(multiIf(kv.1 = 's', ${own(scopes.status)}, kv.1 = 'v', ${own(scopes.services)}, ${own(scopes.operations)})) AS n`,
    );
  });

  it('a facet without any own filter counts every row; the two status rows survive a limit of 1', () => {
    const q = traceFacetsOneReadSql(traceBase, 1);
    expect(q.query).toContain("countIf(multiIf(kv.1 = 's', 1, kv.1 = 'v', 1, 1)) AS n");
    expect(q.parameters).toEqual([expect.objectContaining({ p_flimit: 2 })]);
  });

  it('getTraceFacets issues one query and splits its rows, cut to the limit', async () => {
    const { engine, calls } = stubEngine([[
      { facet: 'o', value: 'GET /a', n: '4' },
      { facet: 's', value: '0', n: '6' },
      { facet: 's', value: '1', n: '2' },
      { facet: 'v', value: 'api', n: '5' },
      { facet: 'v', value: 'web', n: '3' },
    ]]);
    const result = await engine.getTraceFacets({ ...traceBase, limit: 1 });
    expect(calls()).toHaveLength(1);
    expect(result).toEqual({ status: { error: 2, ok: 6 }, services: [{ value: 'api', count: 5 }], operations: [{ value: 'GET /a', count: 4 }] });
  });

  it('trace sort defaults to start_time desc with a trace_id tie-break', () => {
    expect(traceOrderSql(traceBase)).toBe('ORDER BY start_time DESC, trace_id ASC');
    expect(traceOrderSql({ ...traceBase, sortBy: 'duration', sortOrder: 'asc' })).toBe(`ORDER BY toUInt64(greatest(0, dateDiff('millisecond', start_time, end_time))) ASC, trace_id ASC`);
    expect(traceOrderSql({ ...traceBase, sortBy: 'start_time', sortOrder: 'asc' })).toBe('ORDER BY start_time ASC, trace_id ASC');
  });

  it('queryTraces count and page share the WHERE over traces FINAL', async () => {
    const { engine, calls } = stubEngine([[{ count: '0' }], []]);
    await engine.queryTraces({ ...traceBase, operation: 'GET /x', sortBy: 'duration', limit: 3 });
    const [count, page] = calls();
    expect(count.query).toMatch(/^SELECT count\(\) AS count FROM traces FINAL WHERE /);
    expect(whereOf(page.query)).toBe(whereOf(count.query));
    expect(page.query).toContain(`ORDER BY toUInt64(greatest(0, dateDiff('millisecond', start_time, end_time))) DESC, trace_id ASC LIMIT {p_limit:UInt32} OFFSET {p_offset:UInt32}`);
    expect(page.query_params).toMatchObject({ p_op: 'GET /x', p_limit: 3, p_offset: 0 });
  });
});

const statsBase = { projectId: 'p1', from, to };

describe('clickhouse operation stats sql', () => {
  it('kinds default to SERVER and CONSUMER', () => {
    const native = operationStatsSql(normalizeEntryParams(statsBase), 'kinds');
    expect(native.query).toContain('kind IN {p_kinds:Array(String)}');
    expect(native.parameters[0]).toMatchObject({ p_kinds: ['SERVER', 'CONSUMER'], p_pid: 'p1', p_limit: 100 });
    const explicit = operationStatsSql(normalizeEntryParams({ ...statsBase, kinds: ['CLIENT'] }), 'kinds');
    expect(explicit.parameters[0]).toMatchObject({ p_kinds: ['CLIENT'] });
  });

  it('limit defaults to 100 and clamps to 1..500', () => {
    expect(normalizeEntryParams(statsBase).limit).toBe(100);
    expect(normalizeEntryParams({ ...statsBase, limit: 9999 }).limit).toBe(500);
    expect(normalizeEntryParams({ ...statsBase, limit: 0 }).limit).toBe(1);
  });

  it('scope is the project, the window on time and the service', () => {
    const native = operationStatsSql(normalizeEntryParams({ ...statsBase, service: 'api' }), 'kinds');
    expect(native.query).toContain(
      "WHERE project_id = {p_pid:String} AND time >= {p_from:DateTime64(3)} AND time <= {p_to:DateTime64(3)} AND service_name = {p_service:String}",
    );
    expect(native.parameters[0]).toMatchObject({ p_service: 'api' });
  });

  it("root mode selects spans without a parent", () => {
    const native = operationStatsSql(normalizeEntryParams(statsBase), 'root');
    expect(native.query).toContain("ifNull(parent_span_id, '') = ''");
    expect(native.query).not.toContain('kind IN');
  });

  it('stats aggregate per operation and order by count then names', () => {
    const query = operationStatsSql(normalizeEntryParams(statsBase), 'kinds').query;
    expect(query).toContain("sumIf(sample_weight, status_code = 'ERROR') AS error_count");
    expect(query).toContain('sum(sample_weight * duration_ms) / sum(sample_weight) AS avg_ms');
    expect(query).toContain('quantiles(0.5, 0.95, 0.99)(duration_ms) AS p');
    expect(query).toContain('GROUP BY service_name, operation_name ORDER BY n DESC, service_name ASC, operation_name ASC LIMIT {p_limit:UInt32}');
  });

  it('the entry probe looks for one span of the entry kinds in scope, never by operation', () => {
    const native = entryProbeSql(normalizeEntryParams({ ...statsBase, service: 'api', operation: 'GET /x' }));
    expect(native.query).toMatch(/^SELECT 1 FROM spans WHERE project_id = \{p_pid:String\} .* AND kind IN \{p_kinds:Array\(String\)\} LIMIT 1$/);
    expect(native.query).not.toContain('operation_name');
  });

  it('latency buckets count the bounds below each duration', () => {
    const native = latencyHistogramSql(normalizeEntryParams({ ...statsBase, operation: 'GET /x' }), 'kinds');
    expect(native.query).toContain('arrayCount(b -> b < duration_ms, {p_bounds:Array(UInt32)}) AS bucket');
    expect(native.query).toContain('operation_name = {p_op:String}');
    expect(native.parameters[0]).toMatchObject({ p_bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS], p_op: 'GET /x' });
    expect(assembleLatencyHistogram([{ bucket: 0, n: '2' }, { bucket: 16, n: '1' }]).counts).toEqual([2, ...Array(15).fill(0), 1]);
  });
});

describe('clickhouse operation stats and latency engine flow', () => {
  const statRow = { service: 'api', operation: 'GET /x', n: '3', error_count: '1', avg_ms: 20, p: [10, 30, 40] };

  it('maps rows and skips the probe when entry spans exist', async () => {
    const { engine, calls } = stubEngine([[statRow]]);
    expect(await engine.getOperationStats(statsBase)).toEqual([
      { service: 'api', operation: 'GET /x', count: 3, errorCount: 1, avgMs: 20, p50Ms: 10, p95Ms: 30, p99Ms: 40 },
    ]);
    expect(calls()).toHaveLength(1);
  });

  it('falls back to root spans whenever no span of the entry kinds is in scope', async () => {
    const none = stubEngine([[], [statRow]]);
    expect(await none.engine.getOperationStats(statsBase)).toHaveLength(1);
    expect(none.calls().map((c) => c.query)).toEqual([
      expect.stringContaining('kind IN {p_kinds:Array(String)}'),
      expect.stringContaining("ifNull(parent_span_id, '') = ''"),
    ]);
  });

  it('explicit kinds never fall back and an empty kinds list is rejected', async () => {
    const { engine, calls } = stubEngine([[]]);
    expect(await engine.getOperationStats({ ...statsBase, kinds: ['SERVER'] })).toEqual([]);
    expect(calls()).toHaveLength(1);
    await expect(engine.getOperationStats({ ...statsBase, kinds: [] })).rejects.toBeInstanceOf(RangeError);
  });

  it('latency decides the fallback before the operation filter', async () => {
    const entries = stubEngine([[{ '1': 1 }], [{ bucket: 3, n: '2' }]]);
    const result = await entries.engine.getLatencyHistogram({ ...statsBase, operation: 'GET /x' });
    expect(result.bounds).toEqual([...LATENCY_HISTOGRAM_BOUNDS_MS]);
    expect(result.counts[3]).toBe(2);
    const [probe, histogram] = entries.calls();
    expect(probe.query).not.toContain('operation_name');
    expect(histogram.query).toContain('kind IN {p_kinds:Array(String)}');
    expect(histogram.query).toContain('operation_name = {p_op:String}');

    const roots = stubEngine([[], [{ bucket: 0, n: '1' }]]);
    expect((await roots.engine.getLatencyHistogram(statsBase)).counts[0]).toBe(1);
    expect(roots.calls()).toHaveLength(2);
    expect(roots.calls()[1].query).toContain("ifNull(parent_span_id, '') = ''");
  });
});

describe('clickhouse span timeseries', () => {
  const tsBase = { projectIds: ['p1', 'p2'], from, to };

  it('a calendar bucket keeps the hour and day truncation', () => {
    const hour = spanTimeseriesSql({ ...tsBase, bucket: 'hour' });
    expect(hour.query).toContain('toStartOfHour(start_time) AS bucket');
    expect(hour.query).toContain('GROUP BY bucket ORDER BY bucket ASC');
    expect(hour.query).toContain('project_id IN {p_pids:Array(String)}');
    expect(hour.query).toContain('start_time >= {p_from:DateTime64(3)}');
    expect(hour.query).not.toContain('kind IN');
    expect(spanTimeseriesSql({ ...tsBase, bucket: 'day' }).query).toContain('toStartOfDay(start_time) AS bucket');
  });

  it('bucketSeconds buckets on epoch milliseconds, bound as a parameter', () => {
    const native = spanTimeseriesSql({ ...tsBase, bucketSeconds: 300 });
    expect(native.query).toContain('intDiv(toUnixTimestamp64Milli(start_time), {p_bms:Int64}) * {p_bms:Int64} AS bucket_ms');
    expect(native.query).toContain('GROUP BY bucket_ms ORDER BY bucket_ms ASC');
    expect(native.parameters![0]).toMatchObject({ p_pids: ['p1', 'p2'], p_bms: 300_000 });
  });

  it('service, kinds and attribute filters reuse the span predicates', () => {
    const native = spanTimeseriesSql({
      ...tsBase,
      bucketSeconds: 60,
      serviceName: ['api', 'worker'],
      kinds: ['SERVER', 'CONSUMER'],
      attributeFilters: [eq('resource.host.name', 'vps-app'), eq('http.method', 'GET')],
    });
    expect(native.query).toContain('service_name IN {p_service:Array(String)}');
    expect(native.query).toContain('kind IN {p_kinds:Array(String)}');
    expect(native.query).toContain('JSONHas(resource_attributes, {p_rfk0:String})');
    expect(native.query).toContain('JSONHas(attributes, {p_afk0:String})');
    expect(native.parameters![0]).toMatchObject({
      p_service: ['api', 'worker'],
      p_kinds: ['SERVER', 'CONSUMER'],
      p_rfk0: 'host.name',
      p_afk0: 'http.method',
    });
    const single = spanTimeseriesSql({ ...tsBase, bucket: 'hour', serviceName: 'api' });
    expect(single.query).toContain('service_name = {p_service:String}');
    expect(single.parameters![0]).toMatchObject({ p_service: 'api' });
  });

  it('the engine validates, runs one query and maps both bucket columns', async () => {
    const { engine, calls } = stubEngine([
      [{ bucket_ms: '1767607200000', span_count: '3', error_count: '1', p50: 10, p95: 20, p99: 30 }],
      [{ bucket: '2026-01-05 10:00:00', span_count: '2', error_count: '0', p50: 5, p95: null, p99: null }],
    ]);
    expect(await engine.getSpanTimeseries({ ...tsBase, bucketSeconds: 300 })).toEqual([
      { time: new Date('2026-01-05T10:00:00.000Z'), spanCount: 3, errorCount: 1, p50: 10, p95: 20, p99: 30 },
    ]);
    expect(await engine.getSpanTimeseries({ ...tsBase, bucket: 'hour' })).toEqual([
      { time: new Date('2026-01-05T10:00:00.000Z'), spanCount: 2, errorCount: 0, p50: 5, p95: null, p99: null },
    ]);
    expect(calls()).toHaveLength(2);
    await expect(engine.getSpanTimeseries({ ...tsBase, bucketSeconds: 30 })).rejects.toThrow(/bucketSeconds/);
    await expect(engine.getSpanTimeseries({ ...tsBase, bucket: 'hour', kinds: [] })).rejects.toThrow(/kind/);
    expect(await engine.getSpanTimeseries({ ...tsBase, projectIds: [], bucket: 'hour' })).toEqual([]);
    expect(calls()).toHaveLength(2);
  });

  it('groupByService selects, groups and orders by service_name too', () => {
    const native = spanTimeseriesSql({ ...tsBase, bucketSeconds: 300, serviceName: ['api', 'worker'], groupByService: true });
    expect(native.query).toContain('AS bucket_ms, service_name, sum(sample_weight) AS span_count');
    expect(native.query).toContain('GROUP BY bucket_ms, service_name ORDER BY bucket_ms ASC, service_name ASC');
    const hour = spanTimeseriesSql({ ...tsBase, bucket: 'hour', groupByService: true });
    expect(hour.query).toContain('GROUP BY bucket, service_name ORDER BY bucket ASC, service_name ASC');
    const plain = spanTimeseriesSql({ ...tsBase, bucket: 'hour' });
    expect(plain.query).not.toContain('service_name');
  });

  it('the engine maps serviceName only when grouping by service', async () => {
    const row = { bucket_ms: '1767607200000', service_name: 'api', span_count: '3', error_count: '1', p50: 10, p95: 20, p99: 30 };
    const { engine } = stubEngine([[row], [row]]);
    const grouped = await engine.getSpanTimeseries({ ...tsBase, bucketSeconds: 300, groupByService: true });
    expect(grouped).toEqual([
      { time: new Date('2026-01-05T10:00:00.000Z'), serviceName: 'api', spanCount: 3, errorCount: 1, p50: 10, p95: 20, p99: 30 },
    ]);
    const plain = await engine.getSpanTimeseries({ ...tsBase, bucketSeconds: 300, groupByService: false });
    expect(Object.hasOwn(plain[0], 'serviceName')).toBe(false);
  });
});

describe('clickhouse project lists in the entry span and service map sql', () => {
  it('one project binds a String as before, a list an Array(String)', () => {
    const one = operationStatsSql(normalizeEntryParams(statsBase), 'kinds');
    expect(one.query).toContain('project_id = {p_pid:String}');
    expect(one.parameters[0]).toMatchObject({ p_pid: 'p1' });
    const many = operationStatsSql(normalizeEntryParams({ ...statsBase, projectId: ['p1', 'p2'] }), 'kinds');
    expect(many.query).toContain('project_id IN {p_pids:Array(String)}');
    expect(many.parameters[0]).toMatchObject({ p_pids: ['p1', 'p2'] });
    expect(many.parameters[0]).not.toHaveProperty('p_pid');
    // A list of one id is that id.
    expect(operationStatsSql(normalizeEntryParams({ ...statsBase, projectId: ['p1'] }), 'kinds')).toEqual(one);
  });

  it('service health and dependencies take a list on both sides of the join', () => {
    expect(mpServiceHealthSql('p1', from, to).query).toContain('project_id = {projectId:String}');
    const health = mpServiceHealthSql(['p1', 'p2'], from, to);
    expect(health.query).toContain('project_id IN {projectIds:Array(String)}');
    expect(health.parameters[0]).toMatchObject({ projectIds: ['p1', 'p2'] });
    const one = mpServiceDependenciesSql('p1', from, to).query as string;
    expect(one.match(/project_id = \{projectId:String\}/g)).toHaveLength(2);
    const many = mpServiceDependenciesSql(['p1', 'p2'], from, to);
    expect((many.query as string).match(/project_id IN \{projectIds:Array\(String\)\}/g)).toHaveLength(2);
    expect(many.parameters[0]).toMatchObject({ projectIds: ['p1', 'p2'] });
  });
});
