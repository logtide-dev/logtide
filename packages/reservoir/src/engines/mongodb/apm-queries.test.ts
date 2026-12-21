import { describe, it, expect, vi } from 'vitest';
import type { Document } from 'mongodb';
import {
  assembleOperationStats,
  SPAN_BUCKET_GROUPS_CAP,
  assembleSpanAggregate,
  assembleSpanBucketAggregate,
  bucketIndexExpr,
  buildSpanFilter,
  buildTraceFilter,
  entrySpanMatch,
  isTraceSpanMatchActive,
  latencyHistogramPipeline,
  operationStatsPipeline,
  percentilesFromBuckets,
  routeAttributeFilters,
  spanAggregateBucketsPipeline,
  spanAggregatePipeline,
  spanAggregateSeriesPipeline,
  spanHeatmapPipeline,
  spanDurationRankPipeline,
  spanAttributeKeysPipeline,
  traceStatsPipeline,
  spanSort,
  spanTimeseriesPipeline,
  traceBaseCollection,
  traceBaseStages,
  traceFacetPipeline,
  traceMatchPipeline,
  traceSort,
} from './apm-queries.js';
import { projectMatch } from './apm-queries.js';
import { MongoDBEngine } from './mongodb-engine.js';
import { DEFAULT_OPERATION_KINDS, LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { latencyBucketIndex } from '../../core/aggregation-helpers.js';
import type { MetadataFilter, SpanAggregateParams, SpanQueryParams, StorageConfig, TraceQueryParams } from '../../core/types.js';

const config: StorageConfig = { host: 'localhost', port: 27017, database: 'unused', username: '', password: '' };
const PROJECT = '00000000-0000-0000-0000-000000000001';
const FROM = new Date('2026-01-05T10:00:00Z');
const TO = new Date('2026-01-05T12:00:00Z');
const spanBase: SpanQueryParams = { projectId: PROJECT, from: FROM, to: TO };
const traceBase: TraceQueryParams = { projectId: PROJECT, from: FROM, to: TO };
const equals = (key: string, value: string): MetadataFilter => ({ key, op: 'equals', value, include_missing: false });

describe('spanAggregatePipeline', () => {
  const agg = (groupBy: SpanAggregateParams['groupBy'], strategy: 'native' | 'buckets' = 'native', extra: Partial<SpanAggregateParams> = {}) =>
    spanAggregatePipeline({ projectId: PROJECT, from: FROM, to: TO, groupBy: groupBy ?? [], orderBy: 'count', limit: 20, ...extra }, strategy);
  const EVIL = "x'); DROP TABLE spans; --";
  /** Every `$literal` replaced by a marker: what is left is the pipeline shape. */
  const shape = (doc: unknown): string => JSON.stringify(doc, (k, v) => (k === '$literal' ? '<key>' : v));

  it('an attribute key only travels as a $literal, the pipeline shape is the same for any key', () => {
    const evil = agg([{ attribute: EVIL }]);
    const plain = agg([{ attribute: 'route' }]);
    expect(shape(evil.top)).not.toContain('DROP');
    expect(JSON.stringify(evil.top)).toContain(JSON.stringify({ $literal: EVIL }));
    expect(shape(evil.top)).toBe(shape(plain.top));
    expect(shape(evil.total)).toBe(shape(plain.total));
  });

  it('native: groups, null flags before the values, limit; total counts up to 10,000 groups', () => {
    const { top, total } = agg([{ field: 'service' }, { attribute: 'resource.env' }], 'native', { orderBy: 'p95Ms', limit: 7 });
    expect(top[0]).toEqual({ $match: buildSpanFilter({ projectId: PROJECT, from: FROM, to: TO }) });
    expect(top[1].$group._id).toHaveProperty('g0');
    expect(top[1].$group._id).toHaveProperty('g1');
    expect(top[1].$group.p.$percentile.method).toBe('approximate');
    expect(top[3]).toEqual({ $sort: { k: -1, n0: 1, '_id.g0': 1, n1: 1, '_id.g1': 1 } });
    expect(top[4]).toEqual({ $limit: 7 });
    expect(JSON.stringify(top)).toContain('resource_attributes');
    expect(total!.slice(-2)).toEqual([{ $limit: 10_000 }, { $count: 'n' }]);
  });

  it('zero dimensions: one group of everything, no total pipeline', () => {
    const { top, total } = agg([]);
    expect(top[1].$group._id).toBeNull();
    expect(total).toBeNull();
  });

  it('buckets: the server orders and cuts the groups when the order key is not a percentile, without $percentile', () => {
    const native = agg([{ field: 'kind' }], 'native', { orderBy: 'errorRate', limit: 7 });
    const { top, total } = agg([{ field: 'kind' }], 'buckets', { orderBy: 'errorRate', limit: 7 });
    expect(JSON.stringify(top)).not.toContain('$percentile');
    expect(top.slice(2)).toEqual(native.top.slice(2));
    expect(top.at(-1)).toEqual({ $limit: 7 });
    expect(total).toEqual(native.total);
  });

  it('buckets: one row per group with its latency buckets, for the given groups or capped one above the limit', () => {
    const scope = { projectId: PROJECT, from: FROM, to: TO, groupBy: [{ field: 'kind' as const }], orderBy: 'p95Ms' as const, limit: 7 };
    const all = spanAggregateBucketsPipeline(scope, null);
    expect(all[1].$group._id).toHaveProperty('b');
    expect(all[2].$group.buckets).toEqual({ $push: { b: '$_id.b', n: '$n' } });
    expect(all.at(-1)).toEqual({ $limit: SPAN_BUCKET_GROUPS_CAP + 1 });
    const some = spanAggregateBucketsPipeline(scope, [['SERVER'], [null]]);
    expect(some[1].$match.$expr.$or).toHaveLength(2);
    expect(some.some((stage) => '$limit' in stage)).toBe(false);
  });

  it('assembles native rows', () => {
    const rows = [
      { _id: { g0: 'api' }, count: 40, errors: 20, sum: 9500, stored: 4, weight: 10, p: [200, 480, 496] },
      { _id: { g0: null }, count: 4, errors: 0, sum: 40, stored: 4, weight: 1, p: [10, 10, 10] },
    ];
    expect(assembleSpanAggregate(rows, [{ n: 5 }], 1)).toEqual({
      groups: [
        { values: ['api'], count: 40, errorCount: 20, stored: 4, estimated: true, avgMs: 237.5, p50Ms: 200, p95Ms: 480, p99Ms: 496, sumMs: 9500 },
        { values: [null], count: 4, errorCount: 0, stored: 4, estimated: false, avgMs: 10, p50Ms: 10, p95Ms: 10, p99Ms: 10, sumMs: 40 },
      ],
      totalGroups: 5,
      percentiles: 'approximate',
      estimated: true,
    });
  });

  const bucketRow = (g0: string | null, n: number, min: number, max: number, errors = 0) =>
    ({ _id: { g0 }, buckets: [{ b: 3, n }], count: n, errors, sum: n * min, weight: 1, min, max });

  it('orders bucket rows by a percentile: ties with null last, limit and total', () => {
    const rows = [bucketRow('x', 2, 3, 3), bucketRow(null, 2, 4, 4), bucketRow('a', 2, 4, 4, 1), bucketRow('z', 1, 5, 5)];
    const out = assembleSpanBucketAggregate(rows, 1, 'p95Ms', 3);
    expect(out.groups.map((g) => g.values)).toEqual([['z'], ['a'], [null]]);
    expect(out.totalGroups).toBe(4);
    expect(out.percentiles).toBe('approximate');
    expect(out.groups[1]).toEqual({ values: ['a'], count: 2, errorCount: 1, stored: 2, estimated: false, avgMs: 4, p50Ms: 4, p95Ms: 4, p99Ms: 4, sumMs: 8 });
  });

  it('more groups than the cap is a RangeError, never a cut list', () => {
    const rows = Array.from({ length: SPAN_BUCKET_GROUPS_CAP + 1 }, (_, i) => bucketRow(`g${i}`, 1, 4, 4));
    expect(() => assembleSpanBucketAggregate(rows, 1, 'p95Ms', 20)).toThrow(RangeError);
    expect(() => assembleSpanBucketAggregate(rows, 1, 'p95Ms', 20)).toThrow(/5,000 groups.*Narrow the time range or the group-by/);
    expect(assembleSpanBucketAggregate(rows.slice(1), 1, 'p95Ms', 20).totalGroups).toBe(SPAN_BUCKET_GROUPS_CAP);
  });
});

describe('spanAggregateSeriesPipeline', () => {
  const scope = (groupBy: SpanAggregateParams['groupBy']) =>
    ({ projectId: PROJECT, from: FROM, to: TO, groupBy: groupBy ?? [], orderBy: 'count' as const, limit: 20, bucketSeconds: 3600 });

  it('group values only as $literal, null values compare to null, epoch buckets on time', () => {
    const p = spanAggregateSeriesPipeline(scope([{ field: 'service' }, { attribute: 'tier' }]), [['$api', 'gold'], ['web', null]], 'native');
    const text = JSON.stringify(p);
    expect(text).toContain(JSON.stringify({ $literal: '$api' }));
    expect(text).toContain(JSON.stringify({ $literal: 'gold' }));
    expect(text).not.toMatch(/"\$api"(?!})/);
    expect(p[1].$match.$expr.$or).toHaveLength(2);
    expect(JSON.stringify(p[1].$match.$expr.$or[1])).toContain('null');
    expect(text).toContain('"$time"');
    expect(p.at(-1)).toEqual({ $sort: { '_id.t': 1 } });
  });

  it('zero dimensions: no group predicate', () => {
    const p = spanAggregateSeriesPipeline(scope([]), [[]], 'native');
    expect(JSON.stringify(p)).not.toContain('$or');
  });
});

describe('spanHeatmapPipeline', () => {
  it('groups by the epoch bucket of time and the latency bucket index, sorted by time then bucket', () => {
    const params = { projectId: PROJECT, from: FROM, to: TO, bucketSeconds: 300, minDurationMs: 5 };
    const p = spanHeatmapPipeline(params);
    expect(p[0]).toEqual({ $match: buildSpanFilter(params) });
    expect(p[1].$group._id.b).toEqual(bucketIndexExpr());
    expect(JSON.stringify(p[1].$group._id.t)).toContain('"$time"');
    expect(JSON.stringify(p[1].$group._id.t)).toContain('300000');
    expect(p[2]).toEqual({ $sort: { '_id.t': 1, '_id.b': 1 } });
  });
});

describe('spanDurationRankPipeline', () => {
  it('counts below, equal and all spans of one operation in one group', () => {
    const params = { projectId: PROJECT, serviceName: 'api', operationName: 'GET /x', from: FROM, to: TO, durationMs: 20 };
    const p = spanDurationRankPipeline(params);
    expect(p).toHaveLength(2);
    expect(p[0]).toEqual({
      $match: { project_id: PROJECT, time: { $gte: FROM, $lte: TO }, service_name: 'api', operation_name: 'GET /x' },
    });
    expect(p[1].$group).toEqual({
      _id: null,
      below: { $sum: { $cond: [{ $lt: ['$duration_ms', 20] }, 1, 0] } },
      equal: { $sum: { $cond: [{ $eq: ['$duration_ms', 20] }, 1, 0] } },
      total: { $sum: 1 },
    });
  });
});

describe('spanAttributeKeysPipeline', () => {
  it('samples the newest spans per project on time alone (index order), then the newest of those', () => {
    const p = spanAttributeKeysPipeline({ projectId: ['p1', 'p2', 'p1'], from: FROM, to: TO, serviceName: 'api', limit: 7 });
    const branch = (project_id: string) => [
      { $match: { project_id, time: { $gte: FROM, $lte: TO }, service_name: 'api' } },
      { $sort: { time: -1 } },
      { $limit: 2000 },
    ];
    expect(p.slice(0, 3)).toEqual(branch('p1'));
    expect(p[4].$unionWith.coll).toBe('spans');
    expect(p[4].$unionWith.pipeline.slice(0, 3)).toEqual(branch('p2'));
    expect(p.filter((s) => s.$unionWith)).toHaveLength(1);
    expect(p.slice(5, 7)).toEqual([{ $sort: { time: -1 } }, { $limit: 2000 }]);
    expect(p[p.length - 1]).toEqual({ $limit: 7 });
    const one = spanAttributeKeysPipeline({ projectId: 'p1', from: FROM, to: TO, limit: 7 });
    expect(one.some((s) => s.$unionWith)).toBe(false);
  });
});

describe('traceStatsPipeline', () => {
  it('groups the traces of the shared base stages into one row', () => {
    for (const params of [{ ...traceBase, error: true }, { ...traceBase, operation: 'db.query' }]) {
      const base = traceBaseStages(params);
      const p = traceStatsPipeline(params);
      expect(p.slice(0, base.length)).toEqual(base);
      expect(p).toHaveLength(base.length + 1);
      expect(p[base.length].$group._id).toBeNull();
    }
  });
});

describe('buildSpanFilter', () => {
  it('duration filters merge on duration_ms and time stays the range field', () => {
    const filter = buildSpanFilter({ ...spanBase, minDurationMs: 12.5, maxDurationMs: 300 });
    expect(filter.duration_ms).toEqual({ $gte: 12.5, $lte: 300 });
    expect(filter.time).toEqual({ $gte: FROM, $lte: TO });
    expect(filter).not.toHaveProperty('start_time');
    expect(buildSpanFilter({ ...spanBase, minDurationMs: 0 }).duration_ms).toEqual({ $gte: 0 });
    expect(buildSpanFilter({ ...spanBase, maxDurationMs: 5 }).duration_ms).toEqual({ $lte: 5 });
    expect(buildSpanFilter(spanBase)).not.toHaveProperty('duration_ms');
  });

  it('operation and legacy operationName both filter operation_name', () => {
    expect(buildSpanFilter({ ...spanBase, operationName: 'GET /x' }).operation_name).toBe('GET /x');
    expect(buildSpanFilter({ ...spanBase, operationName: ['GET /x', 'POST /y'] }).operation_name).toEqual({ $in: ['GET /x', 'POST /y'] });
    expect(buildSpanFilter({ ...spanBase, operation: 'GET /x' }).operation_name).toBe('GET /x');
    const both = buildSpanFilter({ ...spanBase, operationName: ['GET /x', 'POST /y'], operation: 'GET /x' });
    expect(both.operation_name).toEqual({ $in: ['GET /x', 'POST /y'] });
    expect(both.$and).toContainEqual({ operation_name: 'GET /x' });
  });

  it('keeps the project, window and typed filters', () => {
    const filter = buildSpanFilter({ ...spanBase, toExclusive: true, serviceName: ['api', 'db'], kind: 'SERVER', statusCode: ['ERROR'], traceId: 't1' });
    expect(filter).toMatchObject({
      project_id: PROJECT,
      time: { $gte: FROM, $lt: TO },
      service_name: { $in: ['api', 'db'] },
      kind: 'SERVER',
      status_code: 'ERROR',
      trace_id: 't1',
    });
    expect(filter.$and).toBeUndefined();
  });

  it('attribute filters compile against attributes with the metadata rules', () => {
    const json = JSON.stringify(buildSpanFilter({ ...spanBase, attributeFilters: [equals('http.status_code', '500')] }));
    expect(json).toContain('"$attributes"');
    expect(json).toContain('"http.status_code"');
    expect(json).toContain('"$getField"');
  });

  it('attribute filters route resource-prefixed keys to resource_attributes', () => {
    const routed = routeAttributeFilters([equals('resource.service.version', '1.2'), equals('http.route', '/x')]);
    expect(routed.attributes.map((f) => f.key)).toEqual(['http.route']);
    expect(routed.resource.map((f) => f.key)).toEqual(['service.version']);
    const json = JSON.stringify(buildSpanFilter({ ...spanBase, attributeFilters: [equals('resource.service.version', '1.2')] }));
    expect(json).toContain('"$resource_attributes"');
    expect(json).toContain('"service.version"');
    expect(json).not.toContain('"$attributes"');
  });

  it('a bare resource. key stays an attribute key', () => {
    expect(routeAttributeFilters([equals('resource.', 'x')]).attributes.map((f) => f.key)).toEqual(['resource.']);
  });
});

describe('spanSort', () => {
  it('defaults to time (the start time) ascending with a span_id tie-break', () => {
    expect(spanSort({})).toEqual({ time: 1, span_id: -1 });
    // The same index backwards, so ties are reversed too.
    expect(spanSort({ sortBy: 'start_time', sortOrder: 'desc' })).toEqual({ time: -1, span_id: 1 });
  });

  it('sortBy duration maps to duration_ms', () => {
    expect(spanSort({ sortBy: 'duration', sortOrder: 'desc' })).toEqual({ duration_ms: -1, span_id: 1 });
    expect(spanSort({ sortBy: 'duration_ms', sortOrder: 'desc' })).toEqual({ duration_ms: -1, span_id: 1 });
  });

  it('legacy sort columns keep working', () => {
    expect(spanSort({ sortBy: 'end_time' })).toEqual({ end_time: 1, span_id: 1 });
    expect(spanSort({ sortBy: 'service_name', sortOrder: 'asc' })).toEqual({ service_name: 1, span_id: 1 });
    expect(spanSort({ sortBy: 'operation_name', sortOrder: 'desc' })).toEqual({ operation_name: -1, span_id: 1 });
  });

  it('an unknown value falls back to start_time', () => {
    expect(spanSort({ sortBy: 'attributes; drop' as never })).toEqual({ time: 1, span_id: -1 });
    expect(spanSort({ sortBy: 'constructor' as never })).toEqual({ time: 1, span_id: -1 });
  });
});

describe('traceSort', () => {
  it('defaults to start_time descending with a trace_id tie-break', () => {
    expect(traceSort({})).toEqual({ start_time: -1, trace_id: 1 });
  });

  it('sorts by duration either way', () => {
    expect(traceSort({ sortBy: 'duration', sortOrder: 'asc' })).toEqual({ duration_ms: 1, trace_id: 1 });
    expect(traceSort({ sortBy: 'duration' })).toEqual({ duration_ms: -1, trace_id: 1 });
    expect(traceSort({ sortBy: 'start_time', sortOrder: 'asc' })).toEqual({ start_time: 1, trace_id: 1 });
  });
});

describe('trace span-match block', () => {
  it('is active with an operation or attribute filters', () => {
    expect(isTraceSpanMatchActive(traceBase)).toBe(false);
    expect(isTraceSpanMatchActive({ ...traceBase, attributeFilters: [] })).toBe(false);
    expect(isTraceSpanMatchActive({ ...traceBase, operation: 'GET /x' })).toBe(true);
    expect(isTraceSpanMatchActive({ ...traceBase, attributeFilters: [equals('a', 'b')] })).toBe(true);
  });

  it('pipeline starts on spans with the window $match', () => {
    const pipeline = traceMatchPipeline({ ...traceBase, operation: 'GET /x' }, traceSort({}), 0, 20);
    expect(pipeline[0]).toEqual({ $match: { project_id: PROJECT, time: { $gte: FROM, $lte: TO }, operation_name: 'GET /x' } });
    expect(pipeline[1]).toEqual({ $group: { _id: { p: '$project_id', t: '$trace_id' } } });
  });

  it('one span must match the operation and every attribute filter together', () => {
    const pipeline = traceMatchPipeline(
      { ...traceBase, operation: 'GET /x', attributeFilters: [equals('http.method', 'POST'), equals('db.system', 'pg')] },
      traceSort({}), 0, 20,
    );
    const match = pipeline[0].$match as Document;
    expect(match.operation_name).toBe('GET /x');
    expect(match.$and).toHaveLength(2);
  });

  it('joins traces of the same project and applies the trace filters there', () => {
    const pipeline = traceMatchPipeline({ ...traceBase, operation: 'GET /x', error: true, minDurationMs: 10 }, traceSort({}), 0, 20);
    const lookup = pipeline.find((s) => s.$lookup)!.$lookup as Document;
    expect(lookup).toMatchObject({ from: 'traces', localField: '_id.t', foreignField: 'trace_id' });
    expect(JSON.stringify(lookup.pipeline)).toContain('"$$p"');
    const traceMatch = pipeline.slice(pipeline.findIndex((s) => s.$replaceRoot)).find((s) => s.$match)!.$match as Document;
    expect(traceMatch).toMatchObject({ project_id: PROJECT, start_time: { $gte: FROM, $lte: TO }, error: true, duration_ms: { $gte: 10 } });
  });

  it('serviceName keeps its trace-level meaning while the block is active', () => {
    const pipeline = traceMatchPipeline({ ...traceBase, operation: 'GET /x', serviceName: ['api'] }, traceSort({}), 0, 20);
    expect((pipeline[0].$match as Document).service_name).toBeUndefined();
    const traceMatch = pipeline.slice(pipeline.findIndex((s) => s.$replaceRoot)).find((s) => s.$match)!.$match as Document;
    expect(traceMatch.service_name).toBe('api');
  });

  it('pages with the requested sort and counts the same matches', () => {
    const sort = traceSort({ sortBy: 'duration', sortOrder: 'asc' });
    const facet = traceMatchPipeline({ ...traceBase, operation: 'GET /x' }, sort, 40, 20).at(-1)!.$facet as Document;
    expect(facet.total).toEqual([{ $count: 'n' }]);
    expect(facet.page).toEqual([{ $sort: sort }, { $skip: 40 }, { $limit: 20 }, { $project: { _id: 0 } }]);
  });
});

describe('buildTraceFilter', () => {
  it('keeps the trace-level filters', () => {
    expect(buildTraceFilter({ ...traceBase, organizationId: 'o1', serviceName: ['api', 'web'], maxDurationMs: 99 })).toEqual({
      project_id: PROJECT,
      start_time: { $gte: FROM, $lte: TO },
      organization_id: 'o1',
      service_name: { $in: ['api', 'web'] },
      duration_ms: { $lte: 99 },
    });
  });

  it('root service and root operation are literal values', () => {
    const INJECTION = "x'; DROP TABLE traces; --";
    const filter = buildTraceFilter({ ...traceBase, rootServiceName: ['a,b', '$where'], operationExact: INJECTION });
    expect(filter.$or).toEqual([
      { root_service_name: { $in: ['a,b', '$where'] } },
      { root_service_name: { $in: [null, ''] }, service_name: { $in: ['a,b', '$where'] } },
    ]);
    expect(filter.root_operation_name).toEqual({ $eq: INJECTION });
  });
});

describe('trace facet pipelines', () => {
  it('without the span-match block the base is one $match on traces', () => {
    expect(traceBaseStages(traceBase)).toEqual([{ $match: buildTraceFilter(traceBase) }]);
    expect(traceBaseCollection(traceBase)).toBe('traces');
  });

  it('with the block the base starts on spans and ends with the trace filter', () => {
    const params = { ...traceBase, operation: 'db.query', operationExact: 'GET /a' };
    const stages = traceBaseStages(params);
    expect(traceBaseCollection(params)).toBe('spans');
    expect(stages[0].$match.operation_name).toBe('db.query');
    expect(stages.at(-1)).toEqual({ $match: buildTraceFilter(params) });
    expect(traceMatchPipeline(params, traceSort(params), 0, 5).slice(0, stages.length)).toEqual(stages);
  });

  it('value facets drop empty values, sort by count then value and limit', () => {
    const pipeline = traceFacetPipeline(traceBase, 'operations', 7);
    expect(pipeline.slice(1)).toEqual([
      { $project: { _id: 0, v: '$root_operation_name' } },
      { $match: { v: { $type: 'string', $ne: '' } } },
      { $group: { _id: '$v', n: { $sum: 1 } } },
      { $sort: { n: -1, _id: 1 } },
      { $limit: 7 },
    ]);
  });

  it('the engine drops each facet\'s own filter', async () => {
    const { db, calls } = fakeDb([]);
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true });
    const result = await engine.getTraceFacets({ ...traceBase, error: true, rootServiceName: 'api', operationExact: 'GET /a' });
    expect(result).toEqual({ status: { error: 0, ok: 0 }, services: [], operations: [] });
    const matches = calls.filter((c) => c.op === 'aggregate').map((c) => (c.args[0] as Document[])[0].$match);
    expect(matches).toHaveLength(3);
    const [status, services, operations] = matches;
    expect(status).not.toHaveProperty('error');
    expect(status).toMatchObject({ root_operation_name: { $eq: 'GET /a' } });
    expect(status.$or).toBeDefined();
    expect(services).not.toHaveProperty('$or');
    expect(services).toMatchObject({ error: true, root_operation_name: { $eq: 'GET /a' } });
    expect(operations).not.toHaveProperty('root_operation_name');
    expect(operations).toMatchObject({ error: true });
  });
});

// ----------------------------------------------------------------------------
// Engine wiring (mocked collections)
// ----------------------------------------------------------------------------

function fakeDb(aggregateRows: Document[] = [], findRows: Document[] = []) {
  const calls: { col: string; op: string; args: unknown[] }[] = [];
  const cursor = (rows: Document[], col: string) => {
    const c = {
      sort: (s: Document) => { calls.push({ col, op: 'sort', args: [s] }); return c; },
      skip: () => c,
      limit: () => c,
      toArray: async () => rows,
    };
    return c;
  };
  const collection = (col: string) => ({
    find: vi.fn((filter: Document, options: Document) => { calls.push({ col, op: 'find', args: [filter, options] }); return cursor(findRows, col); }),
    countDocuments: vi.fn(async (filter: Document, options: Document) => {
      calls.push({ col, op: 'countDocuments', args: [filter, options] });
      return findRows.length;
    }),
    aggregate: vi.fn((pipeline: Document[], options: Document) => {
      calls.push({ col, op: 'aggregate', args: [pipeline, options] });
      return { toArray: async () => aggregateRows };
    }),
  });
  const cols = new Map<string, ReturnType<typeof collection>>();
  const db = { collection: vi.fn((name: string) => cols.get(name) ?? (cols.set(name, collection(name)), cols.get(name)!)) };
  return { db, calls };
}

const traceDoc = (traceId: string) => ({
  trace_id: traceId, project_id: PROJECT, service_name: 'api', start_time: FROM, end_time: TO, duration_ms: 5, span_count: 1, error: false,
});

describe('MongoDBEngine span and trace queries', () => {
  it('querySpans filters operationName and sorts with the tie-break', async () => {
    const { db, calls } = fakeDb();
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true });
    await engine.querySpans({ ...spanBase, operationName: 'POST /orders', sortBy: 'duration', sortOrder: 'desc' });
    const find = calls.find((c) => c.op === 'find')!;
    expect(find.col).toBe('spans');
    expect((find.args[0] as Document).operation_name).toBe('POST /orders');
    expect(calls.find((c) => c.op === 'sort')!.args[0]).toEqual({ duration_ms: -1, span_id: 1 });
    expect(find.args[1]).toMatchObject({ maxTimeMS: 30_000 });
    expect(calls.find((c) => c.op === 'countDocuments')!.args[1]).toMatchObject({ maxTimeMS: 30_000 });
  });

  it('queryTraces without the block reads traces with the trace sort', async () => {
    const { db, calls } = fakeDb([], [traceDoc('t1')]);
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true });
    const result = await engine.queryTraces({ ...traceBase, sortBy: 'duration', sortOrder: 'asc' });
    expect(calls.find((c) => c.op === 'find')!.col).toBe('traces');
    // The edge of the page by the index order first, then the page with the tie break; the fake has
    // fewer rows than the edge read promised, so the page is read again without the edge.
    expect(calls.filter((c) => c.op === 'sort').map((c) => c.args[0])).toEqual([{ duration_ms: 1 }, { duration_ms: 1, trace_id: 1 }, { duration_ms: 1, trace_id: 1 }]);
    expect(result.traces.map((t) => t.traceId)).toEqual(['t1']);
  });

  it('queryTraces with the block aggregates on spans and reads total and page', async () => {
    const { db, calls } = fakeDb([{ total: [{ n: 3 }], page: [traceDoc('t2'), traceDoc('t3')] }]);
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true });
    const result = await engine.queryTraces({ ...traceBase, operation: 'GET /x', limit: 2 });
    const agg = calls.find((c) => c.op === 'aggregate')!;
    expect(agg.col).toBe('spans');
    expect((agg.args[1] as Document).allowDiskUse).toBe(true);
    expect(result).toMatchObject({ total: 3, hasMore: true, limit: 2, offset: 0 });
    expect(result.traces.map((t) => t.traceId)).toEqual(['t2', 't3']);
  });

  it('queryTraces with the block and no match returns an empty page', async () => {
    const { db } = fakeDb([{ total: [], page: [] }]);
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true });
    expect(await engine.queryTraces({ ...traceBase, operation: 'GET /x' })).toMatchObject({ traces: [], total: 0, hasMore: false });
  });
});

// ----------------------------------------------------------------------------
// Operation stats and latency histogram
// ----------------------------------------------------------------------------

const statsBase = { projectId: PROJECT, from: FROM, to: TO };

describe('entry span selection', () => {
  it('kinds default to SERVER and CONSUMER', () => {
    const match = operationStatsPipeline({ ...statsBase, limit: 100 }, 'kinds', 'native')[0].$match as Document;
    expect(match).toEqual({ project_id: PROJECT, time: { $gte: FROM, $lte: TO }, kind: { $in: ['SERVER', 'CONSUMER'] } });
  });

  it('explicit kinds and the service scope pass through', () => {
    const match = operationStatsPipeline({ ...statsBase, service: 'api', kinds: ['CLIENT'], limit: 100 }, 'kinds', 'native')[0].$match as Document;
    expect(match).toEqual({ project_id: PROJECT, time: { $gte: FROM, $lte: TO }, service_name: 'api', kind: { $in: ['CLIENT'] } });
  });

  it('root mode selects parent_span_id null or empty', () => {
    const match = entrySpanMatch(statsBase, 'root', DEFAULT_OPERATION_KINDS);
    expect(match).toEqual({ project_id: PROJECT, time: { $gte: FROM, $lte: TO }, parent_span_id: { $in: [null, ''] } });
  });
});

describe('operationStatsPipeline', () => {
  it('native strategy emits $percentile and orders by count then names', () => {
    const pipeline = operationStatsPipeline({ ...statsBase, limit: 7 }, 'kinds', 'native');
    const group = pipeline[1].$group as Document;
    expect(group._id).toEqual({ s: '$service_name', o: '$operation_name' });
    expect(group.p).toEqual({ $percentile: { input: '$duration_ms', p: [0.5, 0.95, 0.99], method: 'approximate' } });
    expect(pipeline[2]).toEqual({ $sort: { count: -1, '_id.s': 1, '_id.o': 1 } });
    expect(pipeline[3]).toEqual({ $limit: 7 });
  });

  it('buckets strategy never emits $percentile and groups by latency bucket', () => {
    const pipeline = operationStatsPipeline({ ...statsBase, limit: 7 }, 'kinds', 'buckets');
    expect(JSON.stringify(pipeline)).not.toContain('$percentile');
    const group = pipeline[1].$group as Document;
    expect(group._id).toEqual({ s: '$service_name', o: '$operation_name', b: bucketIndexExpr() });
    expect(group).toMatchObject({ min: { $min: '$duration_ms' }, max: { $max: '$duration_ms' } });
  });
});

describe('bucketIndexExpr', () => {
  it('counts the bounds below the duration (upper-inclusive, overflow last)', () => {
    expect(bucketIndexExpr()).toEqual({
      $size: { $filter: { input: [...LATENCY_HISTOGRAM_BOUNDS_MS], cond: { $lt: ['$$this', '$duration_ms'] } } },
    });
  });

  it('latency pipeline groups entry spans of the operation by bucket', () => {
    const pipeline = latencyHistogramPipeline({ ...statsBase, service: 'api', operation: 'GET /x' }, 'kinds');
    expect(pipeline[0]).toEqual({
      $match: { project_id: PROJECT, time: { $gte: FROM, $lte: TO }, service_name: 'api', kind: { $in: ['SERVER', 'CONSUMER'] }, operation_name: 'GET /x' },
    });
    expect(pipeline[1]).toEqual({
      $group: { _id: bucketIndexExpr(), n: { $sum: { $ifNull: ['$sample_weight', 1] } }, weight: { $max: { $ifNull: ['$sample_weight', 1] } } },
    });
  });
});

describe('percentilesFromBuckets', () => {
  const counts = (index: number, n: number) => Array.from({ length: LATENCY_HISTOGRAM_BOUNDS_MS.length + 1 }, (_, i) => (i === index ? n : 0));

  it('interpolates inside a bucket and stays within min and max', () => {
    // Ten spans in (20, 50] ms, observed between 21 and 49 ms.
    const [p50, p95, p99] = percentilesFromBuckets(LATENCY_HISTOGRAM_BOUNDS_MS, counts(5, 10), [0.5, 0.95, 0.99], 21, 49);
    expect(p50).toBeGreaterThanOrEqual(21);
    expect(p50).toBeLessThan(50);
    expect(p99).toBeLessThanOrEqual(49);
    expect(p50 <= p95 && p95 <= p99).toBe(true);
  });

  it('a single value is every percentile', () => {
    expect(percentilesFromBuckets(LATENCY_HISTOGRAM_BOUNDS_MS, counts(9, 1), [0.5, 0.99], 700, 700)).toEqual([700, 700]);
  });

  it('the overflow bucket ends at the maximum', () => {
    const [p99] = percentilesFromBuckets(LATENCY_HISTOGRAM_BOUNDS_MS, counts(16, 4), [0.99], 61000, 90000);
    expect(p99).toBeGreaterThan(61000);
    expect(p99).toBeLessThanOrEqual(90000);
  });

  it('tracks uniform durations closely across buckets', () => {
    const c = counts(0, 0);
    for (let d = 1; d <= 100; d++) c[latencyBucketIndex(d)]++;
    const [p50, p95] = percentilesFromBuckets(LATENCY_HISTOGRAM_BOUNDS_MS, c, [0.5, 0.95], 1, 100);
    expect(Math.abs(p50 - 50.5)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(p95 - 95.05)).toBeLessThanOrEqual(1.5);
  });
});

describe('assembleOperationStats', () => {
  it('maps native rows and orders by count, then service and operation in byte order', () => {
    const rows = [
      { _id: { s: 'b', o: 'x' }, count: 2, errors: 0, sum: 10, weight: 1, p: [1, 2, 3] },
      { _id: { s: 'a', o: 'y' }, count: 2, errors: 1, sum: 8, weight: 1, p: [4, 5, 6] },
      { _id: { s: 'z', o: 'q' }, count: 9, errors: 0, sum: 9, weight: 4, p: [1, 1, 1] },
    ];
    expect(assembleOperationStats(rows, 'native', 2)).toEqual([
      { service: 'z', operation: 'q', count: 9, errorCount: 0, avgMs: 1, p50Ms: 1, p95Ms: 1, p99Ms: 1, estimated: true },
      { service: 'a', operation: 'y', count: 2, errorCount: 1, avgMs: 4, p50Ms: 4, p95Ms: 5, p99Ms: 6 },
    ]);
  });

  it('merges bucket rows per operation', () => {
    const rows = [
      { _id: { s: 'api', o: 'GET', b: 1 }, n: 1, count: 1, errors: 0, sum: 2, weight: 1, min: 2, max: 2 },
      { _id: { s: 'api', o: 'GET', b: 3 }, n: 2, count: 5, errors: 4, sum: 43, weight: 4, min: 7, max: 9 },
    ];
    const [stat] = assembleOperationStats(rows, 'buckets', 100);
    expect(stat).toMatchObject({ service: 'api', operation: 'GET', count: 6, errorCount: 4, avgMs: 7.5, estimated: true });
    expect(stat.p50Ms).toBeGreaterThanOrEqual(2);
    expect(stat.p99Ms).toBeLessThanOrEqual(9);
  });
});

describe('MongoDBEngine operation stats wiring', () => {
  function fakeSpansDb(answers: Document[][]) {
    const pipelines: Document[][] = [];
    const collection = {
      aggregate: vi.fn((pipeline: Document[]) => {
        pipelines.push(pipeline);
        const rows = answers.shift() ?? [];
        return { toArray: async () => rows };
      }),
    };
    return { db: { collection: vi.fn(() => collection) }, pipelines };
  }
  const native = { _id: { s: 'web', o: 'page' }, count: 3, errors: 0, sum: 30, weight: 1, p: [10, 10, 10] };

  it('falls back to root spans when the scope has no entry span', async () => {
    const { db, pipelines } = fakeSpansDb([[], [native]]);
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true, percentileStrategy: 'native' });
    const stats = await engine.getOperationStats(statsBase);
    expect(stats.map((s) => s.operation)).toEqual(['page']);
    expect((pipelines[0][0].$match as Document).kind).toEqual({ $in: ['SERVER', 'CONSUMER'] });
    expect((pipelines[1][0].$match as Document).parent_span_id).toEqual({ $in: [null, ''] });
    expect(pipelines[0][3]).toEqual({ $limit: 100 });
  });

  it('explicit kinds never fall back', async () => {
    const { db, pipelines } = fakeSpansDb([[], [native]]);
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true, percentileStrategy: 'native' });
    expect(await engine.getOperationStats({ ...statsBase, kinds: ['SERVER'] })).toEqual([]);
    expect(pipelines).toHaveLength(1);
  });

  it('limit clamps to 500 and the auto strategy without server info uses buckets', async () => {
    const { db, pipelines } = fakeSpansDb([[{ _id: { s: 'a', o: 'b', b: 2 }, n: 1, count: 1, errors: 0, sum: 3, weight: 1, min: 3, max: 3 }]]);
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true });
    const stats = await engine.getOperationStats({ ...statsBase, limit: 9999 });
    expect(JSON.stringify(pipelines[0])).not.toContain('$percentile');
    expect(stats).toEqual([{ service: 'a', operation: 'b', count: 1, errorCount: 0, avgMs: 3, p50Ms: 3, p95Ms: 3, p99Ms: 3 }]);
  });

  it('native limit is clamped to 500', async () => {
    const { db, pipelines } = fakeSpansDb([[native]]);
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true, percentileStrategy: 'native' });
    await engine.getOperationStats({ ...statsBase, limit: 9999 });
    expect(pipelines[0][3]).toEqual({ $limit: 500 });
  });

  it('latency histogram decides the entry mode before the operation filter', async () => {
    const { db, pipelines } = fakeSpansDb([[], [{ _id: 0, n: 2 }, { _id: 16, n: 1 }]]);
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true });
    const result = await engine.getLatencyHistogram({ ...statsBase, service: 'worker', operation: 'job loop' });
    expect(pipelines[0][0].$match).toEqual({ project_id: PROJECT, time: { $gte: FROM, $lte: TO }, service_name: 'worker', kind: { $in: ['SERVER', 'CONSUMER'] } });
    expect(pipelines[0][1]).toEqual({ $limit: 1 });
    expect(pipelines[1][0].$match).toMatchObject({ parent_span_id: { $in: [null, ''] }, operation_name: 'job loop' });
    expect(result.bounds).toEqual([...LATENCY_HISTOGRAM_BOUNDS_MS]);
    expect(result.counts).toHaveLength(17);
    expect(result.counts[0]).toBe(2);
    expect(result.counts[16]).toBe(1);
  });

  it('latency histogram rejects a reversed range', async () => {
    const engine = new MongoDBEngine(config, { db: fakeSpansDb([]).db as never, skipInitialize: true });
    await expect(engine.getLatencyHistogram({ projectId: PROJECT, from: TO, to: FROM })).rejects.toBeInstanceOf(RangeError);
  });
});

describe('spanTimeseriesPipeline', () => {
  const tsBase = { projectIds: [PROJECT], from: FROM, to: TO };

  it('a calendar bucket keeps $dateTrunc and the plain filters', () => {
    const [match, group, sort] = spanTimeseriesPipeline({ ...tsBase, bucket: 'day', serviceName: 'api' });
    expect(match).toEqual({ $match: { project_id: { $in: [PROJECT] }, time: { $gte: FROM, $lte: TO }, service_name: 'api' } });
    expect(group.$group._id).toEqual({ $dateTrunc: { date: '$time', unit: 'day', binSize: 1 } });
    expect(group.$group.p).toEqual({ $percentile: { input: '$duration_ms', p: [0.5, 0.95, 0.99], method: 'approximate' } });
    expect(sort).toEqual({ $sort: { _id: 1 } });
  });

  it('bucketSeconds buckets on epoch milliseconds', () => {
    const [, group] = spanTimeseriesPipeline({ ...tsBase, bucketSeconds: 300 });
    const ms = { $toLong: '$time' };
    expect(group.$group._id).toEqual({ $toDate: { $subtract: [ms, { $mod: [ms, 300_000] }] } });
  });

  it('service list, kinds and attribute filters reuse the span clauses', () => {
    const [{ $match: match }] = spanTimeseriesPipeline({
      ...tsBase,
      bucketSeconds: 60,
      serviceName: ['api', 'worker'],
      kinds: ['SERVER', 'CONSUMER'],
      attributeFilters: [equals('resource.host.name', 'vps-app'), equals('http.method', 'GET')],
    });
    expect(match.service_name).toEqual({ $in: ['api', 'worker'] });
    expect(match.kind).toEqual({ $in: ['SERVER', 'CONSUMER'] });
    expect(match.$and).toHaveLength(2);
    const json = JSON.stringify(match.$and);
    expect(json).toContain('"$attributes"');
    expect(json).toContain('"$resource_attributes"');
    expect(json).toContain('"host.name"');
    expect(spanTimeseriesPipeline({ ...tsBase, bucket: 'hour' })[0].$match.$and).toBeUndefined();
  });

  it('the engine validates before querying and maps epoch buckets', async () => {
    const { db, calls } = fakeDb([{ _id: new Date('2026-01-05T10:00:00Z'), span_count: 3, error_count: 1, p: [10, 20, 30] }]);
    const engine = new MongoDBEngine(config, { db: db as never, skipInitialize: true });
    expect(await engine.getSpanTimeseries({ ...tsBase, bucketSeconds: 300, kinds: ['SERVER'] })).toEqual([
      { time: new Date('2026-01-05T10:00:00Z'), spanCount: 3, errorCount: 1, p50: 10, p95: 20, p99: 30 },
    ]);
    await expect(engine.getSpanTimeseries({ ...tsBase, bucketSeconds: 61.5 })).rejects.toThrow(/bucketSeconds/);
    await expect(engine.getSpanTimeseries({ ...tsBase, bucket: 'week' as never })).rejects.toThrow(/bucket/);
    const aggregates = calls.filter((c) => c.op === 'aggregate');
    expect(aggregates).toHaveLength(1);
    expect(aggregates[0].col).toBe('spans');
    expect((aggregates[0].args[0] as Document[])[0].$match.kind).toEqual({ $in: ['SERVER'] });
  });

  it('groupByService groups and sorts on bucket and service', () => {
    const [, group, sort] = spanTimeseriesPipeline({ ...tsBase, bucket: 'hour', groupByService: true });
    expect(group.$group._id).toEqual({
      t: { $dateTrunc: { date: '$time', unit: 'hour', binSize: 1 } },
      s: '$service_name',
    });
    expect(sort).toEqual({ $sort: { '_id.t': 1, '_id.s': 1 } });
  });

  it('the engine maps serviceName only when grouping by service', async () => {
    const t = new Date('2026-01-05T10:00:00Z');
    const grouped = fakeDb([{ _id: { t, s: 'worker' }, span_count: 4, error_count: 1, p: [20, 40, 40] }]);
    const engine = new MongoDBEngine(config, { db: grouped.db as never, skipInitialize: true });
    expect(await engine.getSpanTimeseries({ ...tsBase, bucketSeconds: 300, groupByService: true })).toEqual([
      { time: t, serviceName: 'worker', spanCount: 4, errorCount: 1, p50: 20, p95: 40, p99: 40 },
    ]);
    const plain = fakeDb([{ _id: t, span_count: 4, error_count: 1, p: [20, 40, 40] }]);
    const plainEngine = new MongoDBEngine(config, { db: plain.db as never, skipInitialize: true });
    const rows = await plainEngine.getSpanTimeseries({ ...tsBase, bucketSeconds: 300 });
    expect(Object.hasOwn(rows[0], 'serviceName')).toBe(false);
  });
});

describe('mongodb project lists in the entry span match', () => {
  it('one project matches the id as before, a list matches $in', () => {
    expect(entrySpanMatch(statsBase, 'kinds', DEFAULT_OPERATION_KINDS).project_id).toBe(PROJECT);
    expect(entrySpanMatch({ ...statsBase, projectId: [PROJECT] }, 'kinds', DEFAULT_OPERATION_KINDS).project_id).toBe(PROJECT);
    expect(entrySpanMatch({ ...statsBase, projectId: [PROJECT, 'p2'] }, 'kinds', DEFAULT_OPERATION_KINDS).project_id).toEqual({ $in: [PROJECT, 'p2'] });
  });

  it('projectMatch copies the list', () => {
    const list = ['a', 'b'];
    const match = projectMatch(list) as { $in: string[] };
    expect(match.$in).toEqual(list);
    expect(match.$in).not.toBe(list);
  });
});
