// ============================================================================
// MongoDB span and trace query builders (plan S12)
// ============================================================================
// Span filters gain `operationName` (the client maps the 1.6 `operation`
// alias onto it), `attributeFilters` with the metadata rules of logs and a
// deterministic sort. A trace matches `operation` / `attributeFilters` when
// ONE of its spans in the window matches all of them together; the pipeline
// starts on `spans` (project/time or operation index), groups by trace and
// joins `traces` through `idx_trace_key`.

import type { Document } from 'mongodb';
import { DEFAULT_OPERATION_KINDS, LATENCY_HISTOGRAM_BOUNDS_MS, SPAN_AGGREGATE_TOTAL_GROUPS_CAP, SPAN_ATTRIBUTE_KEYS_SAMPLE } from '../../core/constants.js';
import type { SpanAggregateScope } from '../../core/normalize.js';
import { compareByteOrder, compareSpanGroupValues } from '../../core/aggregation-helpers.js';
import type {
  LatencyHistogramParams,
  LatencyHistogramResult,
  MetadataFilter,
  OperationStat,
  OperationStatsParams,
  SpanAggregateGroup,
  SpanAggregateOrderBy,
  SpanAggregateResult,
  SpanAggregateSeriesPoint,
  SpanAttributeKeysParams,
  SpanDurationRankParams,
  SpanFilterParams,
  SpanGroupDimension,
  SpanGroupField,
  SpanKind,
  SpanQueryParams,
  SpanTimeseriesParams,
  TraceQueryParams,
  TraceStatsParams,
  TraceVolumeParams,
} from '../../core/types.js';
import { attributeTokenClauses } from './attribute-tokens.js';
import { compileJsonFilters, resolvedValueExpr, scalarTextExpr } from './json-path.js';
import { jsonKeysExpr } from './log-analytics.js';
import { toNumber } from './bson-number.js';
import { bucketIndexExpr, PERCENTILES, RAW_SPANS, sampleWeightExpr, type SpanGrouping, type SpanSource } from './span-source.js';

/** What the percentiles of a read over totals are grouped from: the filter, the group key and the stages between them. */
export interface QuantaRead {
  filter: Document;
  id: unknown;
  before: Document[];
}

export { bucketIndexExpr, sampleWeightExpr };

const RESOURCE_PREFIX = 'resource.';

const list = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);
const eqOrIn = (values: unknown[]): unknown => (values.length === 1 ? values[0] : { $in: values });

/** `project_id` match of one project (the id itself, as before lists) or several (`$in`). */
export const projectMatch = (projectId: string | string[]): unknown => eqOrIn([...list(projectId)]);

/**
 * Span attribute filters split by target: a key starting with `resource.`
 * addresses `resource_attributes` with the rest of the key, any other key
 * addresses `attributes`.
 */
export function routeAttributeFilters(filters: MetadataFilter[] | undefined): {
  attributes: MetadataFilter[];
  resource: MetadataFilter[];
} {
  const attributes: MetadataFilter[] = [];
  const resource: MetadataFilter[] = [];
  for (const f of filters ?? []) {
    if (f.key.startsWith(RESOURCE_PREFIX) && f.key.length > RESOURCE_PREFIX.length) {
      resource.push({ ...f, key: f.key.slice(RESOURCE_PREFIX.length) });
    } else {
      attributes.push(f);
    }
  }
  return { attributes, resource };
}

/**
 * The duration of a span in ms with its fraction: the microseconds when they
 * agree with the whole milliseconds within one (as readSpanDurationMs), the
 * whole milliseconds otherwise.
 */
const SPAN_DURATION_MS_EXPR: Document = {
  $let: {
    vars: { us: '$duration_us', ms: '$duration_ms' },
    in: {
      $cond: [
        {
          $and: [
            { $in: [{ $type: '$$us' }, ['int', 'long', 'double', 'decimal']] },
            { $gte: ['$$us', 0] },
            { $lt: [{ $abs: { $subtract: [{ $divide: ['$$us', 1000] }, '$$ms'] } }, 1] },
          ],
        },
        { $divide: ['$$us', 1000] },
        { $toDouble: '$$ms' },
      ],
    },
  },
};

/**
 * One clause per attribute filter, for an `$and` list. With the range of the
 * read on `time`, equality on span attributes also gets its index clause.
 */
function attributeClauses(filters: MetadataFilter[] | undefined, time?: { from: Date; to: Date }): Document[] {
  const { attributes, resource } = routeAttributeFilters(filters);
  return [...(time ? attributeTokenClauses(attributes, time.from, time.to) : []), ...compileJsonFilters(attributes, 'attributes'), ...compileJsonFilters(resource, 'resource_attributes')];
}

/**
 * Span filter of querySpans and the span analytics reads: project, window on
 * `time`, typed filters, operation, inclusive duration bounds and attribute
 * filters (every clause ANDs). `attributeTokens: false` leaves out the clauses
 * of the attribute index (spanTokenProbe), so the read plans as it did before it.
 */
export function buildSpanFilter(params: SpanQueryParams, options: { attributeTokens?: boolean } = {}): Document {
  const filter: Document = {};
  const and: Document[] = [];

  if (params.projectId) filter.project_id = eqOrIn(list(params.projectId));

  const time: Document = {};
  time[params.fromExclusive ? '$gt' : '$gte'] = params.from;
  time[params.toExclusive ? '$lt' : '$lte'] = params.to;
  filter.time = time;

  if (params.traceId) filter.trace_id = eqOrIn(list(params.traceId));
  if (params.serviceName) filter.service_name = eqOrIn(list(params.serviceName));
  if (params.operationName !== undefined) filter.operation_name = eqOrIn(list(params.operationName));
  // Direct engine callers may still pass the alias; it ANDs with operationName.
  if (params.operation !== undefined) {
    if (filter.operation_name === undefined) filter.operation_name = params.operation;
    else and.push({ operation_name: params.operation });
  }
  if (params.kind) filter.kind = eqOrIn(list(params.kind));
  if (params.statusCode) {
    const statuses = [...list(params.statusCode)];
    // A span stored without a status is UNSET (as in its group); null also matches a missing field.
    filter.status_code = statuses.includes('UNSET') ? { $in: [...statuses, null] } : eqOrIn(statuses);
  }
  if (params.minDurationMs !== undefined || params.maxDurationMs !== undefined) {
    const duration: Document = {};
    if (params.minDurationMs !== undefined) duration.$gte = params.minDurationMs;
    if (params.maxDurationMs !== undefined) duration.$lte = params.maxDurationMs;
    filter.duration_ms = duration;
  }
  for (const c of params.durationComparisons ?? []) and.push({ $expr: { [`$${c.op}`]: [SPAN_DURATION_MS_EXPR, c.value] } });

  and.push(...attributeClauses(params.attributeFilters, options.attributeTokens === false ? undefined : params));
  if (and.length > 0) filter.$and = and;
  return filter;
}

/**
 * The spans of the project and range that carry the attribute tokens of
 * `params` (idx_span_attributes answers it from its keys alone), or null when
 * no filter has tokens. querySpans counts a few of them to choose its plan.
 */
export function spanTokenProbe(params: SpanQueryParams): Document | null {
  if (!params.projectId) return null;
  const tokens = attributeTokenClauses(routeAttributeFilters(params.attributeFilters).attributes, params.from, params.to);
  if (tokens.length === 0) return null;
  const time: Document = {};
  time[params.fromExclusive ? '$gt' : '$gte'] = params.from;
  time[params.toExclusive ? '$lt' : '$lte'] = params.to;
  return { project_id: eqOrIn(list(params.projectId)), time, $and: tokens };
}

/**
 * Sort columns accepted for spans; anything else sorts by start time (same
 * allowlist as the SQL engines). `time` is the start time of every span the
 * backend stores, and the one of the two that has an index with the project.
 */
const SPAN_SORT_COLUMNS = new Map<string, string>([
  ['start_time', 'time'],
  ['end_time', 'end_time'],
  ['duration_ms', 'duration_ms'],
  ['duration', 'duration_ms'],
  ['service_name', 'service_name'],
  ['operation_name', 'operation_name'],
]);

/**
 * Default start time ascending; span_id breaks ties so pages are stable. One
 * index (idx_span_time_id) serves both directions of the start time, so a page
 * reads no more than its spans. Newest first has ties by span_id ascending, as
 * the contract wants them in both directions; oldest first is the same index
 * backwards, and querySpans puts the ties in order.
 */
export function spanSort(params: Pick<SpanQueryParams, 'sortBy' | 'sortOrder'>): Document {
  const column = SPAN_SORT_COLUMNS.get(params.sortBy ?? '') ?? 'time';
  const direction = params.sortOrder === 'desc' ? -1 : 1;
  return { [column]: direction, span_id: column === 'time' && direction === 1 ? -1 : 1 };
}

/** Default start_time descending; trace_id breaks ties so pages are stable. */
export function traceSort(params: Pick<TraceQueryParams, 'sortBy' | 'sortOrder'>): Document {
  const column = params.sortBy === 'duration' ? 'duration_ms' : 'start_time';
  return { [column]: params.sortOrder === 'asc' ? 1 : -1, trace_id: 1 };
}

/**
 * Trace-level filter on `traces`; `serviceName` is the trace's own service,
 * `rootServiceName` the root service (own service while the root is
 * unknown), `operationExact` the root operation of the summary.
 */
export function buildTraceFilter(params: TraceQueryParams): Document {
  const filter: Document = {};
  if (params.projectId) filter.project_id = eqOrIn(list(params.projectId));
  filter.start_time = { $gte: params.from, $lte: params.to };
  if (params.organizationId) filter.organization_id = eqOrIn(list(params.organizationId));
  if (params.serviceName) filter.service_name = eqOrIn(list(params.serviceName));
  if (params.rootServiceName) {
    const names = [...list(params.rootServiceName)];
    filter.$or = [
      { root_service_name: { $in: names } },
      { root_service_name: { $in: [null, ''] }, service_name: { $in: names } },
    ];
  }
  if (params.operationExact !== undefined) filter.root_operation_name = { $eq: params.operationExact };
  if (params.error !== undefined) filter.error = params.error;
  if (params.minDurationMs !== undefined) filter.duration_ms = { ...filter.duration_ms, $gte: params.minDurationMs };
  if (params.maxDurationMs !== undefined) filter.duration_ms = { ...filter.duration_ms, $lte: params.maxDurationMs };
  const comparisons = [
    ...(params.durationComparisons ?? []).map((c) => ({ duration_ms: { [`$${c.op}`]: c.value } })),
    ...(params.spanCountComparisons ?? []).map((c) => ({ span_count: { [`$${c.op}`]: c.value } })),
  ];
  if (comparisons.length > 0) filter.$and = comparisons;
  return filter;
}

/** The span-match block applies when an operation or at least one attribute filter is set. */
export function isTraceSpanMatchActive(params: TraceQueryParams): boolean {
  return params.operation !== undefined || (params.spanServiceName?.length ?? 0) > 0 || (params.attributeFilters?.length ?? 0) > 0;
}

/** Spans of the window that match the operation and every attribute filter together. */
function traceSpanMatch(params: TraceQueryParams): Document {
  const match: Document = {};
  if (params.projectId) match.project_id = eqOrIn(list(params.projectId));
  match.time = { $gte: params.from, $lte: params.to };
  if (params.operation !== undefined) match.operation_name = params.operation;
  if (params.spanServiceName?.length) match.service_name = eqOrIn([...list(params.spanServiceName)]);
  const clauses = attributeClauses(params.attributeFilters, params);
  if (clauses.length > 0) match.$and = clauses;
  return match;
}

/**
 * The stages that leave exactly the matching trace documents. Block
 * active: matching spans, grouped by (project, trace), joined to their trace
 * document, filtered by the trace-level filters (run on `spans`). Block
 * inactive: one `$match` of the trace filter (run on `traces`).
 */
export function traceBaseStages(params: TraceQueryParams): Document[] {
  if (!isTraceSpanMatchActive(params)) return [{ $match: buildTraceFilter(params) }];
  return [
    { $match: traceSpanMatch(params) },
    { $group: { _id: { p: '$project_id', t: '$trace_id' } } },
    {
      $lookup: {
        from: 'traces',
        localField: '_id.t',
        foreignField: 'trace_id',
        let: { p: '$_id.p' },
        pipeline: [{ $match: { $expr: { $eq: ['$project_id', '$$p'] } } }],
        as: 'trace',
      },
    },
    { $unwind: '$trace' },
    { $replaceRoot: { newRoot: '$trace' } },
    { $match: buildTraceFilter(params) },
  ];
}

/** The collection traceBaseStages runs on. */
export function traceBaseCollection(params: TraceQueryParams): 'spans' | 'traces' {
  return isTraceSpanMatchActive(params) ? 'spans' : 'traces';
}

/**
 * Traces with at least one matching span (block active): the base stages,
 * then counted and paged in one `$facet`.
 */
export function traceMatchPipeline(
  params: TraceQueryParams, sort: Document, offset: number, limit: number, skipTotal = false,
): Document[] {
  return [
    ...traceBaseStages(params),
    {
      $facet: {
        // skipTotal: no count, so the matching traces are not all read to be counted.
        ...(skipTotal ? {} : { total: [{ $count: 'n' }] }),
        page: [{ $sort: sort }, { $skip: offset }, { $limit: Math.max(1, limit) }, { $project: { _id: 0 } }],
      },
    },
  ];
}

/** getTraceStats: one row of totals over the traces of traceBaseStages (run on traceBaseCollection), no row when none matches. */
export function traceStatsPipeline(params: TraceStatsParams): Document[] {
  return [
    ...traceBaseStages(params),
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        errors: { $sum: { $cond: [{ $eq: ['$error', true] }, 1, 0] } },
        spans: { $sum: '$span_count' },
        avg: { $avg: '$duration_ms' },
        max: { $max: '$duration_ms' },
      },
    },
  ];
}

export type TraceFacetKind = 'status' | 'services' | 'operations';

/** Root service of a trace document: the root service, or its own service while the root is unknown. */
export const ROOT_SERVICE_EXPR: Document = {
  $cond: [{ $in: [{ $ifNull: ['$root_service_name', ''] }, ['']] }, '$service_name', '$root_service_name'],
};

/**
 * One grouped read of getTraceFacets over the traces matching `params` (the
 * caller drops the facet's own filter first), on traceBaseCollection.
 * Status groups by `error`; services by the root service and operations by
 * the root operation, empty and null values left out, count desc then value
 * (MongoDB compares strings by their bytes), cut to `limit`.
 */
export function traceFacetPipeline(params: TraceQueryParams, facet: TraceFacetKind, limit: number): Document[] {
  const base = traceBaseStages(params);
  if (facet === 'status') return [...base, { $group: { _id: { $eq: ['$error', true] }, n: { $sum: 1 } } }];
  const value = facet === 'services' ? ROOT_SERVICE_EXPR : '$root_operation_name';
  return [
    ...base,
    { $project: { _id: 0, v: value } },
    { $match: { v: { $type: 'string', $ne: '' } } },
    { $group: { _id: '$v', n: { $sum: 1 } } },
    { $sort: { n: -1, _id: 1 } },
    { $limit: Math.max(1, limit) },
  ];
}

/**
 * Start of the bucket holding a date field, in epoch milliseconds. `$mod`
 * keeps the sign of the date, so the remainder is made non-negative first:
 * the start is never after the date, before 1970 too.
 */
export function bucketStartMs(field: '$time' | '$start_time', bucketSeconds: number): Document {
  const ms = { $toLong: field };
  const size = bucketSeconds * 1000;
  return { $subtract: [ms, { $mod: [{ $add: [{ $mod: [ms, size] }, size] }, size] }] };
}

/**
 * getTraceVolume over the traces matching `params` (traceBaseStages, run on
 * traceBaseCollection): grouped by bucketStartMs of `start_time`, so buckets start at multiples of
 * the size since the Unix epoch. `_id` is that bucket start in milliseconds,
 * `n` the traces and `e` those with `error` true; ascending. Expects params
 * validated by normalizeTraceVolumeParams.
 */
export function traceVolumePipeline(params: TraceVolumeParams): Document[] {
  return [
    ...traceBaseStages(params),
    {
      $group: {
        _id: bucketStartMs('$start_time', params.bucketSeconds),
        n: { $sum: 1 },
        e: { $sum: { $cond: [{ $eq: ['$error', true] }, 1, 0] } },
      },
    },
    { $sort: { _id: 1 } },
  ];
}

// ============================================================================
// Operation stats and latency histogram (plan S10, S11; F3 contract)
// ============================================================================
// Entry spans: kinds in `kinds` (default SERVER and CONSUMER) within the
// project, service and window; when `kinds` was omitted and that selection is
// empty, the root spans of the same scope. The latency histogram decides the
// mode on the project and service scope, then filters by operation.

/** `'kinds'` selects entry spans by kind, `'root'` the root spans (the fallback), `'all'` every span (`kinds: 'all'`). */
export type EntryMode = 'kinds' | 'root' | 'all';

/**
 * `'native'` uses `$percentile` (MongoDB 7.0+); `'buckets'` derives percentiles
 * from latency buckets; `'quanta'` goes with a totals source: the rows have
 * none and get them from the quanta of a QuantaRead.
 */
export type PercentileStrategy = 'native' | 'buckets' | 'quanta';

interface EntryScope {
  projectId: string | string[];
  service?: string;
  from: Date;
  to: Date;
}

/** `$match` of the entry spans in scope for one mode. */
export function entrySpanMatch(scope: EntryScope, mode: EntryMode, kinds: readonly SpanKind[]): Document {
  const match: Document = { project_id: projectMatch(scope.projectId), time: { $gte: scope.from, $lte: scope.to } };
  if (scope.service !== undefined) match.service_name = scope.service;
  if (mode === 'kinds') match.kind = { $in: [...kinds] };
  else if (mode === 'root') match.parent_span_id = { $in: [null, ''] };
  return match;
}

// `$group` accumulators over spans that weigh each by its sample weight, and
// the largest weight (above 1 the weighted numbers are estimates). Pipelines
// that can read the hourly totals group through their SpanSource.
const WEIGHTED_COUNT: Document = { $sum: sampleWeightExpr() };
const WEIGHTED_ERRORS: Document = { $sum: { $cond: [{ $eq: ['$status_code', 'ERROR'] }, sampleWeightExpr(), 0] } };
const WEIGHTED_SUM: Document = { $sum: { $multiply: [sampleWeightExpr(), '$duration_ms'] } };
const MAX_WEIGHT: Document = { $max: sampleWeightExpr() };

/** The approximate percentiles of the spans of a group; none over totals (withPercentiles adds those). */
const nativePercentiles = (strategy: PercentileStrategy): Document =>
  strategy === 'native' ? { p: { $percentile: { input: '$duration_ms', p: PERCENTILES, method: 'approximate' } } } : {};

const OPERATION_STATS_ID: Document = { s: '$service_name', o: '$operation_name' };

function operationStatsMatch(params: OperationStatsParams, mode: EntryMode): Document {
  const match = entrySpanMatch(params, mode, Array.isArray(params.kinds) ? params.kinds : DEFAULT_OPERATION_KINDS);
  if (params.operationExact !== undefined) match.operation_name = params.operationExact;
  return match;
}

/** The percentiles of the operationStatsPipeline rows `rows`, over totals. */
export function operationQuanta(params: OperationStatsParams, mode: EntryMode, rows: Document[]): QuantaRead {
  const or = rows.map(({ _id }) => ({ service_name: { $eq: _id.s }, operation_name: { $eq: _id.o } }));
  return { filter: operationStatsMatch(params, mode), id: OPERATION_STATS_ID, before: [{ $match: { $or: or } }] };
}

/**
 * Per (service, operation) stats of the entry spans. Native: weighted count,
 * errors and sum, largest weight and approximate `$percentile`, ordered by count desc, then service
 * and operation, limited on the server. Buckets: one row per (service,
 * operation, latency bucket) with min and max, assembled in TypeScript.
 */
export function operationStatsPipeline(
  params: OperationStatsParams & { limit: number },
  mode: EntryMode,
  strategy: PercentileStrategy,
  src: SpanSource = RAW_SPANS,
): Document[] {
  const match = operationStatsMatch(params, mode);
  if (strategy !== 'buckets') {
    return [
      ...src.grouped(match, {
        id: () => OPERATION_STATS_ID,
        sums: { count: 'count', errors: 'errors', sum: 'sum', weight: 'weight' },
        extra: nativePercentiles(strategy),
      }),
      { $sort: { count: -1, '_id.s': 1, '_id.o': 1 } },
      { $limit: params.limit },
    ];
  }
  return [
    { $match: match },
    {
      $group: {
        _id: { s: '$service_name', o: '$operation_name', b: bucketIndexExpr() },
        n: { $sum: 1 },
        count: WEIGHTED_COUNT,
        errors: WEIGHTED_ERRORS,
        sum: WEIGHTED_SUM,
        weight: MAX_WEIGHT,
        min: { $min: '$duration_ms' },
        max: { $max: '$duration_ms' },
      },
    },
  ];
}

/**
 * Percentiles from latency bucket counts (`counts.length === bounds.length + 1`,
 * upper-inclusive, overflow last). The values of a bucket are taken as evenly
 * spread between its edges, clamped to the observed `[min, max]`; a
 * percentile interpolates between the two neighbouring ranks
 * (`p * (n - 1)`, like `percentile_cont`). The error is bounded by one
 * bucket width.
 */
export function percentilesFromBuckets(bounds: readonly number[], counts: number[], ps: number[], min: number, max: number): number[] {
  const n = counts.reduce((sum, c) => sum + c, 0);
  if (n === 0) return ps.map(() => 0);
  const starts: number[] = [];
  let acc = 0;
  for (const c of counts) {
    starts.push(acc);
    acc += c;
  }
  const valueAt = (rank: number): number => {
    let i = 0;
    while (i < counts.length - 1 && rank >= starts[i] + counts[i]) i++;
    const lo = Math.max(i === 0 ? min : bounds[i - 1], min);
    const hi = Math.min(i < bounds.length ? bounds[i] : max, max);
    const m = counts[i];
    return m > 1 ? lo + ((hi - lo) * (rank - starts[i])) / (m - 1) : (lo + hi) / 2;
  };
  return ps.map((p) => {
    const r = p * (n - 1);
    const below = Math.floor(r);
    const above = Math.ceil(r);
    const v = valueAt(below) + (valueAt(above) - valueAt(below)) * (r - below);
    return Math.min(max, Math.max(min, v));
  });
}

interface NativeStatRow {
  _id: { s: unknown; o: unknown };
  count: unknown;
  errors: unknown;
  sum: unknown;
  weight: unknown;
  p: unknown;
}

interface BucketStatRow {
  _id: { s: unknown; o: unknown; b: unknown };
  /** Stored spans; `count`, `errors` and `sum` are weighted. */
  n: unknown;
  count: unknown;
  errors: unknown;
  sum: unknown;
  weight: unknown;
  min: unknown;
  max: unknown;
}

interface BucketGroup {
  service: string;
  operation: string;
  /** Stored spans per latency bucket. */
  counts: number[];
  count: number;
  errors: number;
  sum: number;
  weight: number;
  min: number;
  max: number;
}

function orderStats(stats: OperationStat[], limit: number): OperationStat[] {
  return stats
    .sort((a, b) => b.count - a.count || compareByteOrder(a.service, b.service) || compareByteOrder(a.operation, b.operation))
    .slice(0, limit);
}

/** OperationStat rows from operationStatsPipeline, in contract order, at most `limit`. */
export function assembleOperationStats(rows: Document[], strategy: PercentileStrategy, limit: number): OperationStat[] {
  if (strategy !== 'buckets') {
    const stats = (rows as NativeStatRow[]).map((r) => {
      const p: unknown[] = Array.isArray(r.p) ? r.p : [];
      const count = toNumber(r.count);
      return {
        service: String(r._id.s),
        operation: String(r._id.o),
        count,
        errorCount: toNumber(r.errors),
        avgMs: toNumber(r.sum) / count,
        p50Ms: toNumber(p[0]),
        p95Ms: toNumber(p[1]),
        p99Ms: toNumber(p[2]),
        ...(toNumber(r.weight) > 1 ? { estimated: true as const } : {}),
      };
    });
    return orderStats(stats, limit);
  }

  const groups = new Map<string, BucketGroup>();
  for (const r of rows as BucketStatRow[]) {
    const service = String(r._id.s);
    const operation = String(r._id.o);
    const key = JSON.stringify([service, operation]);
    let g = groups.get(key);
    if (!g) {
      const counts = new Array<number>(LATENCY_HISTOGRAM_BOUNDS_MS.length + 1).fill(0);
      g = { service, operation, counts, count: 0, errors: 0, sum: 0, weight: 0, min: Infinity, max: -Infinity };
      groups.set(key, g);
    }
    g.counts[toNumber(r._id.b)] += toNumber(r.n);
    g.count += toNumber(r.count);
    g.errors += toNumber(r.errors);
    g.sum += toNumber(r.sum);
    g.weight = Math.max(g.weight, toNumber(r.weight));
    g.min = Math.min(g.min, toNumber(r.min));
    g.max = Math.max(g.max, toNumber(r.max));
  }
  const stats = [...groups.values()].map((g) => {
    const [p50Ms, p95Ms, p99Ms] = percentilesFromBuckets(LATENCY_HISTOGRAM_BOUNDS_MS, g.counts, PERCENTILES, g.min, g.max);
    return {
      service: g.service,
      operation: g.operation,
      count: g.count,
      errorCount: g.errors,
      avgMs: g.sum / g.count,
      p50Ms,
      p95Ms,
      p99Ms,
      ...(g.weight > 1 ? { estimated: true as const } : {}),
    };
  });
  return orderStats(stats, limit);
}

/** Weighted latency bucket counts of the entry spans (mode decided by the caller), filtered by operation. */
export function latencyHistogramPipeline(params: LatencyHistogramParams, mode: EntryMode, src: SpanSource = RAW_SPANS): Document[] {
  const match = entrySpanMatch(params, mode, DEFAULT_OPERATION_KINDS);
  if (params.operation !== undefined) match.operation_name = params.operation;
  return src.grouped(match, { id: (bucket) => bucket, buckets: true, sums: { n: 'count', weight: 'weight' } });
}

/** The fixed bounds and one count per bucket (zero-filled) from latencyHistogramPipeline rows. */
export function assembleLatencyHistogram(rows: Document[]): LatencyHistogramResult {
  const counts = new Array<number>(LATENCY_HISTOGRAM_BOUNDS_MS.length + 1).fill(0);
  for (const r of rows) counts[toNumber(r._id)] += toNumber(r.n);
  const estimated = rows.some((r) => toNumber(r.weight) > 1);
  return { bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS], counts, ...(estimated ? { estimated } : {}) };
}

/**
 * getSpanTimeseries over spans of the projects with `time` (the start of the
 * span, and the indexed column) inside `[from, to]`,
 * with the optional service, kinds and attribute filters (the querySpans
 * clauses). `bucketSeconds` buckets start at multiples of it since the Unix
 * epoch; otherwise `$dateTrunc` (MongoDB 5.0+) truncates to the hour or day.
 * Latency percentiles use the approximate `$percentile` (MongoDB 7.0+), as
 * getServiceHealthStats does. `groupByService` groups on `{ t, s }` (bucket
 * and service) and sorts on both (the default simple collation compares
 * bytes). Expects params validated by normalizeSpanTimeseriesParams.
 */
export function spanTimeseriesPipeline(params: SpanTimeseriesParams, strategy: PercentileStrategy = 'native', src: SpanSource = RAW_SPANS): Document[] {
  const { match, id } = timeseriesParts(params);
  return [
    ...src.grouped(match, {
      id: () => id,
      sums: { span_count: 'count', error_count: 'errors', weight: 'weight' },
      extra: nativePercentiles(strategy),
    }),
    { $sort: params.groupByService === true ? { '_id.t': 1, '_id.s': 1 } : { _id: 1 } },
  ];
}

/** The percentiles of the spanTimeseriesPipeline rows, over totals. */
export function timeseriesQuanta(params: SpanTimeseriesParams): QuantaRead {
  const { match, id } = timeseriesParts(params);
  return { filter: match, id, before: [] };
}

/** Filter and group key of getSpanTimeseries. */
function timeseriesParts(params: SpanTimeseriesParams): { match: Document; id: Document } {
  const match: Document = {
    project_id: { $in: [...params.projectIds] },
    time: { $gte: params.from, $lte: params.to },
  };
  if (Array.isArray(params.serviceName)) match.service_name = { $in: [...params.serviceName] };
  else if (params.serviceName) match.service_name = params.serviceName;
  if (params.kinds) match.kind = { $in: [...params.kinds] };
  const clauses = attributeClauses(params.attributeFilters);
  if (clauses.length > 0) match.$and = clauses;

  let bucket: Document;
  if (params.bucketSeconds !== undefined) {
    const ms = { $toLong: '$time' };
    bucket = { $toDate: { $subtract: [ms, { $mod: [ms, params.bucketSeconds * 1000] }] } };
  } else {
    bucket = { $dateTrunc: { date: '$time', unit: params.bucket === 'day' ? 'day' : 'hour', binSize: 1 } };
  }
  return { match, id: params.groupByService === true ? { t: bucket, s: '$service_name' } : bucket };
}

// ----------------------------------------------------------------------------
// Span aggregate (span analytics 1.9)
// ----------------------------------------------------------------------------

/** Built-in group fields; a missing field groups as null, a missing status as UNSET (as in the status filter). */
const SPAN_GROUP_FIELD_EXPR: Record<SpanGroupField, Document> = {
  service: { $ifNull: ['$service_name', null] },
  operation: { $ifNull: ['$operation_name', null] },
  kind: { $ifNull: ['$kind', null] },
  status: { $ifNull: ['$status_code', 'UNSET'] },
};

/** Order key of a grouped row (`count`, `errors`, `sum`, `p` from the `$group` stage). */
const SPAN_AGGREGATE_ORDER_EXPR: Record<SpanAggregateOrderBy, unknown> = {
  count: '$count',
  errorCount: '$errors',
  errorRate: { $divide: ['$errors', '$count'] },
  avgMs: { $divide: ['$sum', '$count'] },
  p50Ms: { $arrayElemAt: ['$p', 0] },
  p95Ms: { $arrayElemAt: ['$p', 1] },
  p99Ms: { $arrayElemAt: ['$p', 2] },
  sumMs: '$sum',
};

/**
 * The group value of one dimension: a built-in field, or the scalar text of
 * an attribute (a `resource.` key reads `resource_attributes`); null when
 * the span has none. Keys only travel as `$literal` (resolvedValueExpr).
 */
function spanGroupExpr(dim: SpanGroupDimension): Document {
  if ('field' in dim) return SPAN_GROUP_FIELD_EXPR[dim.field];
  const key = dim.attribute;
  if (key.startsWith(RESOURCE_PREFIX) && key.length > RESOURCE_PREFIX.length) {
    return scalarTextExpr(resolvedValueExpr('resource_attributes', key.slice(RESOURCE_PREFIX.length)));
  }
  return scalarTextExpr(resolvedValueExpr('attributes', key));
}

/** `_id` of a `$group` by the dimension expressions (`g0`, `g1`) and `extra`, null when there is nothing to group by. */
function spanGroupId(dims: unknown[], extra: Document = {}): Document | null {
  const id: Document = { ...extra };
  dims.forEach((expr, i) => {
    id[`g${i}`] = expr;
  });
  return Object.keys(id).length > 0 ? id : null;
}

/** A `$match` on the grouped `stored` count when `minStored` is set. */
function minStoredMatch(params: Pick<SpanAggregateScope, 'minStored'>): Document[] {
  return params.minStored !== undefined ? [{ $match: { stored: { $gte: params.minStored } } }] : [];
}

const GROUP_SUMS: SpanGrouping['sums'] = { count: 'count', errors: 'errors', sum: 'sum', stored: 'stored', weight: 'weight' };

/** The stages after the `$group` of the top groups: `minStored`, the order key `k` with a null flag per dimension, the limit. */
function spanAggregateOrderStages(params: SpanAggregateScope): Document[] {
  const flags: Document = { k: SPAN_AGGREGATE_ORDER_EXPR[params.orderBy] };
  const sort: Document = { k: params.orderDirection === 'asc' ? 1 : -1 };
  params.groupBy.forEach((_, i) => {
    flags[`n${i}`] = { $cond: [{ $lte: [`$_id.g${i}`, null] }, 1, 0] };
    sort[`n${i}`] = 1;
    sort[`_id.g${i}`] = 1;
  });
  return [...minStoredMatch(params), { $addFields: flags }, { $sort: sort }, { $limit: params.limit }];
}

/**
 * The percentiles of aggregateSpans over totals: of `groups`, or with null of
 * every group (of `onlyGroups` when set), to order them. `bucketSeconds` splits
 * the groups like spanAggregateSeriesPipeline.
 */
export function spanAggregateQuanta(params: SpanAggregateScope, groups: Array<Array<string | null>> | null, bucketSeconds?: number): QuantaRead {
  const dims = params.groupBy.map(spanGroupExpr);
  const only = groups ?? params.onlyGroups;
  return {
    filter: buildSpanFilter(params),
    id: spanGroupId(dims, bucketSeconds !== undefined ? spanSeriesTime(bucketSeconds) : {}),
    before: only ? spanGroupsMatch(dims, only) : [],
  };
}

/** The group values at the top of an order by percentile, from the percentiles of every group: minStored, order and limit as in spanAggregatePipeline. */
export function topByPercentile(params: SpanAggregateScope, rows: { _id: unknown; stored: number; p: number[] }[]): Array<Array<string | null>> {
  const rank = { p50Ms: 0, p95Ms: 1, p99Ms: 2 }[params.orderBy as 'p50Ms' | 'p95Ms' | 'p99Ms'];
  const sign = params.orderDirection === 'asc' ? 1 : -1;
  return rows
    .filter((r) => r.stored >= (params.minStored ?? 0))
    .map((r) => ({ values: groupValues(r._id, params.groupBy.length), k: r.p[rank] }))
    .sort((a, b) => sign * (a.k - b.k) || compareSpanGroupValues(a.values, b.values))
    .slice(0, params.limit)
    .map((r) => r.values);
}

/** `rows` with the percentiles of the groups with the same key. */
export function withPercentiles(rows: Document[], percentiles: { _id: unknown; p: number[] }[]): Document[] {
  const byId = new Map(percentiles.map((r) => [JSON.stringify(r._id), r.p]));
  return rows.map((r) => ({ ...r, p: byId.get(JSON.stringify(r._id)) }));
}

/** The time part of the group key of a series: the epoch-aligned bucket start. */
const spanSeriesTime = (bucketSeconds: number): Document => ({ t: { $toDate: bucketStartMs('$time', bucketSeconds) } });

/**
 * aggregateSpans over `spans` (buildSpanFilter, `time` range): one `$group`
 * per group with the weighted count, errors and sum, the stored spans, the
 * largest weight and, with the native strategy, approximate `$percentile`; then the order key `k` and a null flag per
 * dimension (null sorts first in MongoDB, the contract puts it last), sorted
 * (descending unless `orderDirection` is `asc`; strings compare by bytes under
 * the simple collation) and cut to `limit`; `total` counts the distinct groups
 * up to SPAN_AGGREGATE_TOTAL_GROUPS_CAP (null without dimensions). Both keep
 * to `onlyGroups` and to groups of at least `minStored` spans. With the bucket strategy the rows carry no
 * percentiles (spanAggregateBucketsPipeline reads those), so `orderBy` must
 * not be one.
 */
export function spanAggregatePipeline(
  params: SpanAggregateScope,
  strategy: PercentileStrategy,
  src: SpanSource = RAW_SPANS,
): { top: Document[]; total: Document[] | null } {
  const dims = params.groupBy.map(spanGroupExpr);
  const filter = buildSpanFilter(params);
  const grouping = { id: () => spanGroupId(dims), before: params.onlyGroups ? spanGroupsMatch(dims, params.onlyGroups) : [] };
  const top = [
    ...src.grouped(filter, { ...grouping, sums: GROUP_SUMS, extra: nativePercentiles(strategy) }),
    ...spanAggregateOrderStages(params),
  ];
  if (dims.length === 0) return { top, total: null };
  return {
    top,
    total: [
      ...src.grouped(filter, { ...grouping, sums: params.minStored !== undefined ? { stored: 'stored' } : {} }),
      ...minStoredMatch(params),
      { $limit: SPAN_AGGREGATE_TOTAL_GROUPS_CAP },
      { $count: 'n' },
    ],
  };
}

/**
 * Most groups the bucket strategy reads to order by a percentile: without
 * `$percentile` the order is only known in TypeScript, so every group has to
 * be read. Above it aggregateSpans refuses instead of cutting the list.
 */
export const SPAN_BUCKET_GROUPS_CAP = 5000;

/** A `$match` stage keeping the spans of `groups` (values aligned with the dimensions, each a `$literal` or null; groups ORed), none without dimensions. */
function spanGroupsMatch(dims: Document[], groups: Array<Array<string | null>>): Document[] {
  if (dims.length === 0) return [];
  const or = groups.map((values) => ({
    $and: dims.map((expr, i) => ({ $eq: [expr, values[i] === null ? null : { $literal: values[i] }] })),
  }));
  return [{ $match: { $expr: { $or: or } } }];
}

/**
 * The latency buckets of the span aggregate groups, for servers without
 * `$percentile`: one row per group with its non-empty `buckets` (`b` the
 * latency bucket index, `n` the stored spans), weighted count, errors and sum,
 * largest weight, min and max. `groups`
 * restricts it to those groups; null reads every group (of `onlyGroups` when
 * set) with at least `minStored` spans, at most one above
 * SPAN_BUCKET_GROUPS_CAP so the caller sees that there are more.
 */
export function spanAggregateBucketsPipeline(params: SpanAggregateScope, groups: Array<Array<string | null>> | null): Document[] {
  const dims = params.groupBy.map(spanGroupExpr);
  const only = groups ?? params.onlyGroups;
  return [
    { $match: buildSpanFilter(params) },
    ...(only ? spanGroupsMatch(dims, only) : []),
    {
      $group: {
        _id: spanGroupId(dims, { b: bucketIndexExpr() }),
        n: { $sum: 1 },
        count: WEIGHTED_COUNT,
        errors: WEIGHTED_ERRORS,
        sum: WEIGHTED_SUM,
        weight: MAX_WEIGHT,
        min: { $min: '$duration_ms' },
        max: { $max: '$duration_ms' },
      },
    },
    {
      $group: {
        _id: spanGroupId(dims.map((_, i) => `$_id.g${i}`)),
        buckets: { $push: { b: '$_id.b', n: '$n' } },
        stored: { $sum: '$n' },
        count: { $sum: '$count' },
        errors: { $sum: '$errors' },
        sum: { $sum: '$sum' },
        weight: { $max: '$weight' },
        min: { $min: '$min' },
        max: { $max: '$max' },
      },
    },
    ...(groups ? [] : [...minStoredMatch(params), { $limit: SPAN_BUCKET_GROUPS_CAP + 1 }]),
  ];
}

function groupValues(id: unknown, dimCount: number): Array<string | null> {
  const doc = (id ?? {}) as Record<string, unknown>;
  return Array.from({ length: dimCount }, (_, i) => {
    const v = doc[`g${i}`];
    return v === null || v === undefined ? null : String(v);
  });
}

/**
 * spanAggregatePipeline rows, ordered and cut by the server, to the contract
 * shape. Percentiles are approximate, and 0 with the bucket strategy until
 * withBucketPercentiles.
 */
export function assembleSpanAggregate(rows: Document[], totalRows: Document[] | null, dimCount: number): SpanAggregateResult {
  const groups: SpanAggregateGroup[] = rows.map((r) => {
    const p: unknown[] = Array.isArray(r.p) ? r.p : [0, 0, 0];
    const count = toNumber(r.count);
    const sumMs = toNumber(r.sum);
    return {
      values: groupValues(r._id, dimCount),
      count,
      errorCount: toNumber(r.errors),
      stored: toNumber(r.stored),
      estimated: toNumber(r.weight) > 1,
      avgMs: sumMs / count,
      p50Ms: toNumber(p[0]),
      p95Ms: toNumber(p[1]),
      p99Ms: toNumber(p[2]),
      sumMs,
    };
  });
  const totalGroups = totalRows ? toNumber(totalRows[0]?.n ?? 0) : groups.length;
  return { groups, totalGroups, percentiles: 'approximate', estimated: groups.some((g) => g.estimated) };
}

/** One spanAggregateBucketsPipeline row as a group, percentiles derived with percentilesFromBuckets. */
function bucketRowGroup(r: Document, dimCount: number): SpanAggregateGroup {
  const counts = new Array<number>(LATENCY_HISTOGRAM_BOUNDS_MS.length + 1).fill(0);
  for (const { b, n } of r.buckets as { b: unknown; n: unknown }[]) counts[toNumber(b)] += toNumber(n);
  const count = toNumber(r.count);
  const sumMs = toNumber(r.sum);
  const [p50Ms, p95Ms, p99Ms] = percentilesFromBuckets(LATENCY_HISTOGRAM_BOUNDS_MS, counts, PERCENTILES, toNumber(r.min), toNumber(r.max));
  return {
    values: groupValues(r._id, dimCount),
    count,
    errorCount: toNumber(r.errors),
    stored: counts.reduce((total, c) => total + c, 0),
    estimated: toNumber(r.weight) > 1,
    avgMs: sumMs / count,
    p50Ms,
    p95Ms,
    p99Ms,
    sumMs,
  };
}

/** `groups` with the percentiles of their spanAggregateBucketsPipeline rows, matched by group values. */
export function withBucketPercentiles(groups: SpanAggregateGroup[], rows: Document[], dimCount: number): SpanAggregateGroup[] {
  const byKey = new Map(rows.map((r) => {
    const g = bucketRowGroup(r, dimCount);
    return [JSON.stringify(g.values), g];
  }));
  return groups.map((g) => {
    const b = byKey.get(JSON.stringify(g.values));
    return b ? { ...g, p50Ms: b.p50Ms, p95Ms: b.p95Ms, p99Ms: b.p99Ms } : g;
  });
}

/**
 * The aggregate ordered by a percentile from the bucket rows of every group
 * (spanAggregateBucketsPipeline without groups): ordered and cut here. More
 * than SPAN_BUCKET_GROUPS_CAP groups throws RangeError, since the groups
 * beyond it were not read and the top list could be wrong.
 */
export function assembleSpanBucketAggregate(
  rows: Document[],
  dimCount: number,
  orderBy: 'p50Ms' | 'p95Ms' | 'p99Ms',
  limit: number,
  direction: 'asc' | 'desc' = 'desc',
): SpanAggregateResult {
  if (rows.length > SPAN_BUCKET_GROUPS_CAP) {
    throw new RangeError(
      `Ordering by a percentile supports at most ${SPAN_BUCKET_GROUPS_CAP.toLocaleString('en-US')} groups on this MongoDB version. Narrow the time range or the group-by.`,
    );
  }
  const groups = rows
    .map((r) => bucketRowGroup(r, dimCount))
    .sort((a, b) => (direction === 'asc' ? a[orderBy] - b[orderBy] : b[orderBy] - a[orderBy]) || compareSpanGroupValues(a.values, b.values));
  const top = groups.slice(0, limit);
  return { groups: top, totalGroups: groups.length, percentiles: 'approximate', estimated: top.some((g) => g.estimated) };
}

/**
 * The series of the top groups over `spans`: buildSpanFilter, then only the
 * spans of `groups` (values aligned with `groupBy`, each value a `$literal`,
 * a null value compared to null; groups ORed), grouped by the dimensions and
 * `t`, the bucket start (an epoch multiple of `bucketSeconds` over `time`),
 * ascending. Native: weighted count, errors and sum, stored spans and `$percentile` per point; buckets: one
 * row per point and latency bucket, merged by spanSeriesPoints.
 */
export function spanAggregateSeriesPipeline(
  params: SpanAggregateScope & { bucketSeconds: number },
  groups: Array<Array<string | null>>,
  strategy: PercentileStrategy,
  src: SpanSource = RAW_SPANS,
): Document[] {
  const dims = params.groupBy.map(spanGroupExpr);
  const filter = buildSpanFilter(params);
  const before = spanGroupsMatch(dims, groups);
  const id = spanGroupId(dims, spanSeriesTime(params.bucketSeconds))!;
  const stages: Document[] = [];
  if (strategy === 'buckets') {
    id.b = bucketIndexExpr();
    stages.push({ $match: filter }, ...before, {
      $group: {
        _id: id,
        n: { $sum: 1 },
        count: WEIGHTED_COUNT,
        errors: WEIGHTED_ERRORS,
        sum: WEIGHTED_SUM,
        min: { $min: '$duration_ms' },
        max: { $max: '$duration_ms' },
      },
    });
  } else {
    const sums: SpanGrouping['sums'] = { count: 'count', errors: 'errors', sum: 'sum', stored: 'stored' };
    stages.push(...src.grouped(filter, { id: () => id, before, sums, extra: nativePercentiles(strategy) }));
  }
  stages.push({ $sort: { '_id.t': 1 } });
  return stages;
}

/** spanAggregateSeriesPipeline rows as points keyed by their group values. */
export function spanSeriesPoints(
  rows: Document[],
  dimCount: number,
  strategy: PercentileStrategy,
): Array<{ values: Array<string | null>; point: SpanAggregateSeriesPoint }> {
  if (strategy !== 'buckets') {
    return rows.map((r) => {
      const p: unknown[] = Array.isArray(r.p) ? r.p : [];
      return {
        values: groupValues(r._id, dimCount),
        point: {
          time: new Date((r._id as Document).t as Date),
          count: toNumber(r.count),
          errorCount: toNumber(r.errors),
          stored: toNumber(r.stored),
          avgMs: toNumber(r.sum) / toNumber(r.count),
          p50Ms: toNumber(p[0]),
          p95Ms: toNumber(p[1]),
          p99Ms: toNumber(p[2]),
        },
      };
    });
  }
  const cells = new Map<string, {
    values: Array<string | null>; time: Date; counts: number[]; count: number; errors: number; sum: number; min: number; max: number;
  }>();
  for (const r of rows) {
    const values = groupValues(r._id, dimCount);
    const time = new Date((r._id as Document).t as Date);
    const key = JSON.stringify([values, time.getTime()]);
    let c = cells.get(key);
    if (!c) {
      c = {
        values, time, counts: new Array<number>(LATENCY_HISTOGRAM_BOUNDS_MS.length + 1).fill(0), count: 0, errors: 0, sum: 0, min: Infinity, max: -Infinity,
      };
      cells.set(key, c);
    }
    c.counts[toNumber((r._id as Document).b)] += toNumber(r.n);
    c.count += toNumber(r.count);
    c.errors += toNumber(r.errors);
    c.sum += toNumber(r.sum);
    c.min = Math.min(c.min, toNumber(r.min));
    c.max = Math.max(c.max, toNumber(r.max));
  }
  return [...cells.values()].map((c) => {
    const [p50Ms, p95Ms, p99Ms] = percentilesFromBuckets(LATENCY_HISTOGRAM_BOUNDS_MS, c.counts, PERCENTILES, c.min, c.max);
    return {
      values: c.values,
      point: {
        time: c.time,
        count: c.count,
        errorCount: c.errors,
        stored: c.counts.reduce((sum, n) => sum + n, 0),
        avgMs: c.sum / c.count,
        p50Ms,
        p95Ms,
        p99Ms,
      },
    };
  });
}

/**
 * getSpanHeatmap over `spans` (buildSpanFilter, `time` range): weighted span counts
 * and errors per (`t`, the epoch-aligned bucket start of `time`; `b`, the
 * upper-inclusive latency bucket index of bucketIndexExpr), sorted by time
 * then bucket. Expects normalizeSpanHeatmapParams.
 */
export function spanHeatmapPipeline(params: SpanFilterParams & { bucketSeconds: number }, src: SpanSource = RAW_SPANS): Document[] {
  return [
    ...src.grouped(buildSpanFilter(params), {
      id: (b) => ({ ...spanSeriesTime(params.bucketSeconds), b }),
      buckets: true,
      sums: { n: 'count', e: 'errors', weight: 'weight' },
    }),
    { $sort: { '_id.t': 1, '_id.b': 1 } },
  ];
}

/**
 * getSpanDurationRank over `spans` (buildSpanFilter: project, service,
 * operation, `time` range): one row with the spans below, at and at any
 * duration, no row when nothing matches.
 */
export function spanDurationRankPipeline({ durationMs, ...scope }: SpanDurationRankParams): Document[] {
  return [
    { $match: buildSpanFilter(scope) },
    {
      $group: {
        _id: null,
        below: { $sum: { $cond: [{ $lt: ['$duration_ms', durationMs] }, 1, 0] } },
        equal: { $sum: { $cond: [{ $eq: ['$duration_ms', durationMs] }, 1, 0] } },
        total: { $sum: 1 },
      },
    },
  ];
}

/**
 * getSpanAttributeKeys over the newest SPAN_ATTRIBUTE_KEYS_SAMPLE spans
 * matching buildSpanFilter: one row per (`k` key, `s` source) with `n` the
 * sampled spans with the key, in contract order (strings compare by bytes,
 * `span` sorts after `resource`). One branch per project sorted on time
 * alone, so the project/time index serves it and stops at the sample size.
 */
export function spanAttributeKeysPipeline(
  { projectId, limit, ...scope }: SpanAttributeKeysParams & { limit: number },
  collection = 'spans',
): Document[] {
  const tagged = (field: 'attributes' | 'resource_attributes', source: 'span' | 'resource'): Document => ({
    $map: { input: jsonKeysExpr(field), as: 'key', in: { k: '$$key', s: source } },
  });
  const newest: Document[] = [{ $sort: { time: -1 } }, { $limit: SPAN_ATTRIBUTE_KEYS_SAMPLE }];
  const branch = (project: string): Document[] => [
    { $match: buildSpanFilter({ ...scope, projectId: project }) },
    ...newest,
    { $project: { _id: 0, time: 1, attributes: 1, resource_attributes: 1 } },
  ];
  const [first, ...others] = [...new Set(list(projectId))];
  return [
    ...branch(first),
    ...others.map((project) => ({ $unionWith: { coll: collection, pipeline: branch(project) } })),
    ...(others.length > 0 ? newest : []),
    { $project: { kv: { $concatArrays: [tagged('attributes', 'span'), tagged('resource_attributes', 'resource')] } } },
    { $unwind: '$kv' },
    { $group: { _id: '$kv', n: { $sum: 1 } } },
    { $sort: { n: -1, '_id.k': 1, '_id.s': -1 } },
    { $limit: limit },
  ];
}

/**
 * getServiceHealthStats over the spans of `match`: per service the weighted
 * calls, errors and summed duration, and the approximate percentiles (p95 is
 * the one reported) of the stored spans over the whole window (`$percentile`,
 * MongoDB 7.0+, or from the totals).
 */
export function serviceHealthPipeline(match: Document, strategy: PercentileStrategy = 'native', src: SpanSource = RAW_SPANS): Document[] {
  return src.grouped(match, {
    id: () => '$service_name',
    sums: { total_calls: 'count', total_errors: 'errors', sum: 'sum', weight: 'weight' },
    extra: nativePercentiles(strategy),
  });
}

/** The percentiles of the serviceHealthPipeline rows, over totals. */
export const serviceHealthQuanta = (match: Document): QuantaRead => ({ filter: match, id: '$service_name', before: [] });
