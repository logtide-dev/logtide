// ============================================================================
// ClickHouse APM queries (plan S10, S11, S12)
// ============================================================================
// Span and trace WHERE builders shared by the page and count queries, so both
// always apply the same filter, plus the entry span queries behind operation
// stats and the latency histogram. Every value is a query parameter; sort
// columns come from allowlists.

import { parentRange } from '../../core/aggregation-helpers.js';
import {
  DEFAULT_OPERATION_KINDS,
  LATENCY_HISTOGRAM_BOUNDS_MS,
  OPERATION_STATS_DEFAULT_LIMIT,
  SPAN_AGGREGATE_TOTAL_GROUPS_CAP,
  SPAN_ATTRIBUTE_KEYS_SAMPLE,
} from '../../core/constants.js';
import { normalizeOperationStatsParams, type SpanAggregateScope } from '../../core/normalize.js';
import type { NativeQuery } from '../../core/query-translator.js';
import type {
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
  SpanGroupField,
  SpanKind,
  SpanQueryParams,
  SpanTimeseriesParams,
  TraceFacetParams,
  TraceStatsParams,
  TraceVolumeParams,
  TraceQueryParams,
} from '../../core/types.js';
import { bindJsonKey, CH_COMPARISON_OPERATORS, chJsonScalarExpr, compileJsonFilters } from './json-path.js';

/**
 * The duration of a span in ms with its fraction: the microseconds when they
 * agree with the whole milliseconds within one (as readSpanDurationMs), the
 * whole milliseconds otherwise.
 */
export const SPAN_DURATION_MS_SQL = '(if(abs(toFloat64(duration_us) / 1000 - duration_ms) < 1, toFloat64(duration_us) / 1000, toFloat64(duration_ms)))';
import { jsonKeysExpr } from './log-analytics.js';
import { toDateTime64 } from './query-translator.js';
import { TRACE_DURATION_MS_SQL } from './traces-table.js';
import {
  ROOT_SPAN_SQL, spanTotalsSql, TOTALS_BUCKET_MS_SQL, TOTALS_CH, TOTALS_HOUR_TIME_SQL, totalsQuantilesSql, type TotalsColumn, type WholeHours,
} from './span-totals.js';
import { tracesOfRangeSql } from './traces-by-hour-sql.js';

const RESOURCE_PREFIX = 'resource.';

/** The sample weight of a span row: how many spans it stands for (the column defaults to 1). */
export const SAMPLE_WEIGHT_CH = 'sample_weight';

const asList = <T>(value: T | T[]): T[] => (Array.isArray(value) ? [...value] : [value]);

/**
 * Splits span attribute filters by the JSON column they read: a key starting
 * with `resource.` addresses `resource_attributes` with the rest of the key,
 * any other key addresses `attributes`.
 */
export function routeAttributeFilters(filters: MetadataFilter[]): { attributes: MetadataFilter[]; resource: MetadataFilter[] } {
  const attributes: MetadataFilter[] = [];
  const resource: MetadataFilter[] = [];
  for (const f of filters) {
    if (f.key.startsWith(RESOURCE_PREFIX) && f.key.length > RESOURCE_PREFIX.length) {
      resource.push({ ...f, key: f.key.slice(RESOURCE_PREFIX.length) });
    } else {
      attributes.push(f);
    }
  }
  return { attributes, resource };
}

/** Attribute filter predicates over one span row; parameter prefixes keep span and trace names apart. */
function attributePredicates(
  filters: MetadataFilter[] | undefined,
  queryParams: Record<string, unknown>,
  prefixes: { attributes: string; resource: string },
): string[] {
  if (!filters || filters.length === 0) return [];
  const routed = routeAttributeFilters(filters);
  return [
    ...compileJsonFilters(routed.attributes, 'attributes', queryParams, prefixes.attributes),
    ...compileJsonFilters(routed.resource, 'resource_attributes', queryParams, prefixes.resource),
  ];
}

/**
 * Whether a column is NULL. ClickHouse 24.1 finds no row for `x IS NULL` in
 * the parts of a projection keyed by x (the hourly span totals), so the test
 * goes through a cast that the index analysis does not look into.
 */
const nullSql = (column: string): string => `isNull(CAST(${column}, 'Nullable(String)'))`;

/**
 * WHERE predicates of querySpans and the span analytics reads (ANDed): time
 * range on `time` (daily partition pruning), project, trace, service, kind
 * and status as before, plus `operationName` (one or a list), the
 * `operation` alias (ANDed when both are set), inclusive duration bounds and
 * attribute filters.
 */
export function buildSpanConditions(params: SpanQueryParams, queryParams: Record<string, unknown>): string[] {
  const conditions: string[] = [];
  conditions.push(`time ${params.fromExclusive ? '>' : '>='} {p_from:DateTime64(3)}`);
  queryParams.p_from = toDateTime64(params.from);
  conditions.push(`time ${params.toExclusive ? '<' : '<='} {p_to:DateTime64(3)}`);
  queryParams.p_to = toDateTime64(params.to);
  return [...conditions, ...spanFilterConditions(params, queryParams)];
}

/** buildSpanConditions without the time range. */
function spanFilterConditions(params: SpanQueryParams, queryParams: Record<string, unknown>): string[] {
  const conditions: string[] = [];
  if (params.projectId) {
    conditions.push('project_id IN {p_pids:Array(String)}');
    queryParams.p_pids = asList(params.projectId);
  }
  if (params.traceId) {
    conditions.push('trace_id IN {p_tids:Array(String)}');
    queryParams.p_tids = asList(params.traceId);
  }
  if (params.serviceName) {
    conditions.push('service_name IN {p_svc:Array(String)}');
    queryParams.p_svc = asList(params.serviceName);
  }
  if (params.operationName !== undefined) {
    conditions.push('operation_name IN {p_ops:Array(String)}');
    queryParams.p_ops = asList(params.operationName);
  }
  if (params.operation !== undefined) {
    conditions.push('operation_name = {p_op:String}');
    queryParams.p_op = params.operation;
  }
  if (params.kind) {
    conditions.push('kind IN {p_kind:Array(String)}');
    queryParams.p_kind = asList(params.kind);
  }
  if (params.statusCode) {
    const statuses = asList(params.statusCode);
    const listed = 'status_code IN {p_sc:Array(String)}';
    // A span stored without a status is UNSET (as in its group).
    conditions.push(statuses.includes('UNSET') ? `(${listed} OR ${nullSql('status_code')})` : listed);
    queryParams.p_sc = statuses;
  }
  // duration_ms is an integer column and a bound may be fractional: Float64 parameters.
  if (params.minDurationMs !== undefined) {
    conditions.push('duration_ms >= {p_smin:Float64}');
    queryParams.p_smin = params.minDurationMs;
  }
  if (params.maxDurationMs !== undefined) {
    conditions.push('duration_ms <= {p_smax:Float64}');
    queryParams.p_smax = params.maxDurationMs;
  }
  (params.durationComparisons ?? []).forEach((c, i) => {
    conditions.push(`${SPAN_DURATION_MS_SQL} ${CH_COMPARISON_OPERATORS[c.op]} {p_sdc${i}:Float64}`);
    queryParams[`p_sdc${i}`] = c.value;
  });
  conditions.push(...attributePredicates(params.attributeFilters, queryParams, { attributes: 'p_af', resource: 'p_rf' }));
  return conditions;
}

// ----------------------------------------------------------------------------
// Span aggregate (span analytics 1.9)
// ----------------------------------------------------------------------------

/**
 * Memory from which a grouped span read spills to disk: grouping by an
 * attribute with a value per span (a request id) keeps a quantile state per
 * group and would otherwise end at the server memory limit. Far above what a
 * group-by with a readable number of groups uses.
 */
export const CLICKHOUSE_GROUP_BY_SPILL_BYTES = 500_000_000;

/** `quantiles` is exact up to this many values per group and samples above. */
export const CLICKHOUSE_EXACT_QUANTILE_MAX = 8192;

/** Built-in group fields to their SQL; a span stored without a status is UNSET (as in the status filter). */
const SPAN_GROUP_COLUMNS: Record<SpanGroupField, string> = {
  service: 'service_name',
  operation: 'operation_name',
  kind: 'kind',
  status: "ifNull(status_code, 'UNSET')",
};

/**
 * Aggregates over span rows: counts, errors, sum and average weigh every span
 * by its sample weight; `estimated` tells whether one stands for more than
 * itself.
 */
const WEIGHTED_CH = {
  stored: 'count()',
  count: `sum(${SAMPLE_WEIGHT_CH})`,
  errors: `sumIf(${SAMPLE_WEIGHT_CH}, status_code = 'ERROR')`,
  sumMs: `sum(${SAMPLE_WEIGHT_CH} * duration_ms)`,
  avgMs: `sum(${SAMPLE_WEIGHT_CH} * duration_ms) / sum(${SAMPLE_WEIGHT_CH})`,
  estimated: `max(${SAMPLE_WEIGHT_CH}) > 1`,
} as const;

/** The percentiles of a span aggregate, from the spans and from their totals. */
const QUANTILES_SQL = 'quantiles(0.5, 0.95, 0.99)(duration_ms)';
const TOTALS_QUANTILES_SQL = totalsQuantilesSql([0.5, 0.95, 0.99]);

/** Start of the `p_bms` bucket holding `time`, in epoch milliseconds; the modulo is never negative, so it floors before 1970 too. */
const BUCKET_MS_SQL = 'toUnixTimestamp64Milli(time) - positiveModulo(toUnixTimestamp64Milli(time), {p_bms:Int64}) AS bucket_ms';

/** Order key expressions over the select aliases (ClickHouse resolves aliases inside expressions). */
const SPAN_AGGREGATE_ORDER_SQL: Record<SpanAggregateOrderBy, string> = {
  count: 'n',
  errorCount: 'error_count',
  errorRate: 'error_count / n',
  avgMs: 'avg_ms',
  p50Ms: 'p[1]',
  p95Ms: 'p[2]',
  p99Ms: 'p[3]',
  sumMs: 'sum_ms',
};

/** The JSON column and key of an attribute dimension, routed like the attribute filters. */
function routeGroupKey(attribute: string): { column: 'attributes' | 'resource_attributes'; key: string } {
  if (attribute.startsWith(RESOURCE_PREFIX) && attribute.length > RESOURCE_PREFIX.length) {
    return { column: 'resource_attributes', key: attribute.slice(RESOURCE_PREFIX.length) };
  }
  return { column: 'attributes', key: attribute };
}

/**
 * The span predicates and the dimension selects (`<expr> AS g<i>`) of a span
 * aggregate read. An attribute dimension is the scalar text of its key
 * (`p_g<i>` parameters), NULL when the span has none. With `hours` the
 * predicates leave the time range to spanTotalsSql.
 */
function spanGroupSelect(
  params: SpanAggregateScope,
  hours: WholeHours | null,
): { queryParams: Record<string, unknown>; where: string[]; dims: string[]; aliases: string[] } {
  const queryParams: Record<string, unknown> = {};
  const where = hours ? spanFilterConditions(params, queryParams) : buildSpanConditions(params, queryParams);
  const dims = params.groupBy.map((dim, i) => {
    if ('field' in dim) return `${SPAN_GROUP_COLUMNS[dim.field]} AS g${i}`;
    const { column, key } = routeGroupKey(dim.attribute);
    return `${chJsonScalarExpr(column, bindJsonKey(key, `p_g${i}`, queryParams))} AS g${i}`;
  });
  return { queryParams, where, dims, aliases: params.groupBy.map((_, i) => `g${i}`) };
}

/**
 * The predicate keeping the rows of `groups` (values aligned with the
 * dimensions; per dimension `g = {<prefix><group>_<dim>}`, or nullSql(g) for
 * a null value; groups ORed), none without dimensions.
 */
function spanGroupsPredicate(
  aliases: string[],
  groups: Array<Array<string | null>>,
  queryParams: Record<string, unknown>,
  prefix: string,
): string[] {
  if (aliases.length === 0) return [];
  const one = (g: Array<string | null>, gi: number): string =>
    `(${aliases.map((a, i) => {
      if (g[i] === null) return nullSql(a);
      queryParams[`${prefix}${gi}_${i}`] = g[i];
      return `${a} = {${prefix}${gi}_${i}:String}`;
    }).join(' AND ')})`;
  return [`(${groups.map(one).join(' OR ')})`];
}

/**
 * aggregateSpans as two queries over the same predicates (buildSpanConditions,
 * `time` range): `top`, the groups ordered by the measure (descending unless
 * `orderDirection` is `asc`) then the group values (String compares bytes)
 * with NULL last, cut to `limit`; `total`, the distinct groups up to
 * SPAN_AGGREGATE_TOTAL_GROUPS_CAP (null without dimensions). Both keep to
 * `onlyGroups` (`p_og` parameters) and to groups of at least `minStored` spans.
 * With `hours` (totalsHours) both read the hourly totals (span-totals.ts).
 */
export function spanAggregateSql(params: SpanAggregateScope, hours: WholeHours | null = null): { top: NativeQuery; total: NativeQuery | null } {
  const { queryParams, where, dims, aliases } = spanGroupSelect(params, hours);
  if (params.onlyGroups) where.push(...spanGroupsPredicate(aliases, params.onlyGroups, queryParams, 'p_og'));
  const measure = hours ? TOTALS_CH : WEIGHTED_CH;
  const source = (columns: TotalsColumn[]): string =>
    hours ? spanTotalsSql(params, hours, { dims, columns, conditions: where }, queryParams) : `spans WHERE ${where.join(' AND ')}`;
  const selected = hours ? aliases : dims; // the rows of the totals have the dimensions by alias
  const having = params.minStored !== undefined ? ` HAVING ${measure.stored} >= {p_minstored:UInt32}` : '';
  if (params.minStored !== undefined) queryParams.p_minstored = params.minStored;
  const groupBy = aliases.length > 0 ? ` GROUP BY ${aliases.join(', ')}` : '';
  const order = [`${SPAN_AGGREGATE_ORDER_SQL[params.orderBy]} ${params.orderDirection === 'asc' ? 'ASC' : 'DESC'}`, ...aliases.map((a) => `${a} ASC NULLS LAST`)].join(', ');
  const top: NativeQuery = {
    query:
      `SELECT ${[...selected, ''].join(', ')}${measure.count} AS n, ${measure.errors} AS error_count,` +
      ` ${measure.stored} AS stored, ${measure.estimated} AS estimated,` +
      ` ${measure.avgMs} AS avg_ms, ${measure.sumMs} AS sum_ms,` +
      ` ${hours ? TOTALS_QUANTILES_SQL : QUANTILES_SQL} AS p` +
      ` FROM ${source(['quantum'])}${groupBy}${having} ORDER BY ${order} LIMIT {p_glimit:UInt32}`,
    parameters: [{ ...queryParams, p_glimit: params.limit }],
  };
  if (aliases.length === 0) return { top, total: null };
  const total: NativeQuery = {
    query: `SELECT count() AS n FROM (SELECT ${selected.join(', ')} FROM ${source([])}${groupBy}${having} LIMIT {p_gcap:UInt32})`,
    parameters: [{ ...queryParams, p_gcap: SPAN_AGGREGATE_TOTAL_GROUPS_CAP }],
  };
  return { top, total };
}

/**
 * The series of the top groups: the same predicates restricted to `groups`
 * (spanGroupsPredicate, `p_sv` parameters), grouped by the dimensions
 * and `bucket_ms`, the bucket start in epoch milliseconds (a multiple of
 * `bucketSeconds` since the Unix epoch), ascending. `hours` as in
 * spanAggregateSql.
 */
export function spanAggregateSeriesSql(
  params: SpanAggregateScope & { bucketSeconds: number },
  groups: Array<Array<string | null>>,
  hours: WholeHours | null = null,
): NativeQuery {
  const { queryParams, where, dims, aliases } = spanGroupSelect(params, hours);
  where.push(...spanGroupsPredicate(aliases, groups, queryParams, 'p_sv'));
  const measure = hours ? TOTALS_CH : WEIGHTED_CH;
  const source = hours
    ? spanTotalsSql(params, hours, { dims, columns: ['quantum'], conditions: where, buckets: params.bucketSeconds / 3600 }, queryParams)
    : `spans WHERE ${where.join(' AND ')}`;
  queryParams.p_bms = params.bucketSeconds * 1000;
  return {
    query:
      `SELECT ${[...(hours ? aliases : dims), ''].join(', ')}${hours ? TOTALS_BUCKET_MS_SQL : BUCKET_MS_SQL},` +
      ` ${measure.count} AS n, ${measure.errors} AS error_count, ${measure.stored} AS stored, ${measure.avgMs} AS avg_ms,` +
      ` ${hours ? TOTALS_QUANTILES_SQL : QUANTILES_SQL} AS p` +
      ` FROM ${source} GROUP BY ${[...aliases, 'bucket_ms'].join(', ')} ORDER BY bucket_ms ASC`,
    parameters: [queryParams],
  };
}

/** spanAggregateSeriesSql rows as points keyed by their group values. */
export function spanSeriesPoints(
  rows: Record<string, unknown>[],
  dimCount: number,
): Array<{ values: Array<string | null>; point: SpanAggregateSeriesPoint }> {
  return rows.map((row) => {
    const p = Array.isArray(row.p) ? row.p.map(Number) : [];
    return {
      values: Array.from({ length: dimCount }, (_, i) => {
        const v = row[`g${i}`];
        return v === null || v === undefined ? null : String(v);
      }),
      point: {
        time: new Date(Number(row.bucket_ms)),
        count: Number(row.n),
        errorCount: Number(row.error_count),
        stored: Number(row.stored),
        avgMs: Number(row.avg_ms),
        p50Ms: p[0] ?? 0,
        p95Ms: p[1] ?? 0,
        p99Ms: p[2] ?? 0,
      },
    };
  });
}

/**
 * getSpanHeatmap: weighted span counts and errors per (`bucket_ms`, the epoch-aligned
 * bucket start of `time` in milliseconds; `idx`, the number of latency
 * bounds below the duration as in latencyHistogramSql) over
 * buildSpanConditions, ordered by time then bucket. Expects
 * normalizeSpanHeatmapParams. `hours` as in spanAggregateSql.
 */
export function spanHeatmapSql(params: SpanFilterParams & { bucketSeconds: number }, hours: WholeHours | null = null): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  if (hours) {
    const source = spanTotalsSql(params, hours, { dims: [], columns: ['bucket'], conditions: spanFilterConditions(params, queryParams), buckets: params.bucketSeconds / 3600 }, queryParams);
    return {
      query:
        `SELECT ${TOTALS_BUCKET_MS_SQL}, t_lb AS idx, ${TOTALS_CH.count} AS n, ${TOTALS_CH.errors} AS e, ${TOTALS_CH.estimated} AS estimated` +
        ` FROM ${source} GROUP BY bucket_ms, idx ORDER BY bucket_ms ASC, idx ASC`,
      parameters: [queryParams],
    };
  }
  const where = buildSpanConditions(params, queryParams).join(' AND ');
  queryParams.p_bms = params.bucketSeconds * 1000;
  queryParams.p_bounds = [...LATENCY_HISTOGRAM_BOUNDS_MS];
  return {
    query:
      `SELECT ${BUCKET_MS_SQL},` +
      ' arrayCount(b -> b < duration_ms, {p_bounds:Array(UInt32)}) AS idx,' +
      ` ${WEIGHTED_CH.count} AS n, ${WEIGHTED_CH.errors} AS e, ${WEIGHTED_CH.estimated} AS estimated` +
      ` FROM spans WHERE ${where} GROUP BY bucket_ms, idx ORDER BY bucket_ms ASC, idx ASC`,
    parameters: [queryParams],
  };
}

/**
 * getSpanDurationRank: spans below, at and at any duration over
 * buildSpanConditions (project, service, operation, `time` range), in one
 * read. `duration_ms` is an integer column and the duration may be
 * fractional: a Float64 parameter.
 */
export function spanDurationRankSql({ durationMs, ...scope }: SpanDurationRankParams): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  const where = buildSpanConditions(scope, queryParams).join(' AND ');
  queryParams.p_rank = durationMs;
  return {
    query:
      'SELECT countIf(duration_ms < {p_rank:Float64}) AS below, countIf(duration_ms = {p_rank:Float64}) AS equal,' +
      ` count() AS total FROM spans WHERE ${where}`,
    parameters: [queryParams],
  };
}

/**
 * getSpanAttributeKeys over the newest SPAN_ATTRIBUTE_KEYS_SAMPLE spans
 * matching buildSpanConditions: `(key, src, n)` rows, `src` 0 for span and 1
 * for resource attributes, `n` the sampled spans with the key. `spans` is
 * ordered by trace, so a plain top-N would read both JSON columns of the
 * whole range; the subquery finds the time of the last sampled span from the
 * narrow columns first and the JSON columns are read from there on only.
 */
export function spanAttributeKeysSql({ limit, ...scope }: SpanAttributeKeysParams & { limit: number }): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  const where = buildSpanConditions(scope, queryParams).join(' AND ');
  queryParams.p_n = SPAN_ATTRIBUTE_KEYS_SAMPLE;
  queryParams.p_klimit = limit;
  const newest = `ORDER BY time DESC LIMIT {p_n:UInt32}`;
  const tagged = (column: 'attributes' | 'resource_attributes', src: 0 | 1): string =>
    `arrayMap(k -> (k, ${src}), ${jsonKeysExpr(column)})`;
  return {
    query:
      'SELECT key, src, count() AS n FROM (' +
      `SELECT arrayJoin(arrayConcat(${tagged('attributes', 0)}, ${tagged('resource_attributes', 1)})) AS kv, kv.1 AS key, kv.2 AS src` +
      ` FROM (SELECT attributes, resource_attributes FROM spans WHERE ${where}` +
      ` AND time >= (SELECT min(time) FROM (SELECT time FROM spans WHERE ${where} ${newest})) ${newest})` +
      ') GROUP BY key, src ORDER BY n DESC, key ASC, src ASC LIMIT {p_klimit:UInt32}',
    parameters: [queryParams],
  };
}

/**
 * spanAggregateSql rows to the contract shape. A no-dimension query over no
 * span returns one row with `stored` 0: no group. Percentiles are exact when
 * every returned group has at most CLICKHOUSE_EXACT_QUANTILE_MAX stored spans,
 * unless they come from the hourly totals.
 */
export function assembleSpanAggregate(
  rows: Record<string, unknown>[],
  totalRows: Record<string, unknown>[] | null,
  dimCount: number,
  fromTotals = false,
): SpanAggregateResult {
  const groups: SpanAggregateGroup[] = rows
    .filter((row) => Number(row.stored) > 0)
    .map((row) => {
      const p = Array.isArray(row.p) ? row.p.map(Number) : [];
      return {
        values: Array.from({ length: dimCount }, (_, i) => {
          const v = row[`g${i}`];
          return v === null || v === undefined ? null : String(v);
        }),
        count: Number(row.n),
        errorCount: Number(row.error_count),
        stored: Number(row.stored),
        estimated: Number(row.estimated) === 1,
        avgMs: Number(row.avg_ms),
        p50Ms: p[0] ?? 0,
        p95Ms: p[1] ?? 0,
        p99Ms: p[2] ?? 0,
        sumMs: Number(row.sum_ms),
      };
    });
  const totalGroups = totalRows ? Number(totalRows[0]?.n ?? 0) : groups.length;
  const exact = !fromTotals && groups.every((g) => g.stored <= CLICKHOUSE_EXACT_QUANTILE_MAX);
  return { groups, totalGroups, percentiles: exact ? 'exact' : 'approximate', estimated: groups.some((g) => g.estimated) };
}

const SPAN_SORT_COLUMNS: ReadonlyMap<string, string> = new Map([
  ['start_time', 'start_time'],
  ['duration', 'duration_ms'],
  ['duration_ms', 'duration_ms'],
  ['end_time', 'end_time'],
  ['service_name', 'service_name'],
  ['operation_name', 'operation_name'],
]);

/** Span ORDER BY: allowlisted column (default start_time), default ascending, span_id tie-break. */
export function spanOrderSql(params: Pick<SpanQueryParams, 'sortBy' | 'sortOrder'>): string {
  const direction = String(params.sortOrder ?? '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  return `ORDER BY ${spanSortColumn(params)} ${direction}, span_id ASC`;
}

function spanSortColumn(params: Pick<SpanQueryParams, 'sortBy'>): string {
  return SPAN_SORT_COLUMNS.get(params.sortBy ?? '') ?? 'start_time';
}

// The span list in two phases. A single `SELECT *` sorted with LIMIT reads
// attributes, events and links of every matching span (no lazy
// materialization before ClickHouse 25), on a table ordered by trace id.

/**
 * Largest page read in two phases. Reading a row by key costs a whole granule
 * and the spans of a page are spread over the table, so a large page (the
 * batches of the storage migration) is cheaper in one read (spanPageSql). The
 * keys also travel in the request URL, which the server caps at 1 MiB.
 */
export const SPAN_TWO_PHASE_MAX_LIMIT = 500;

/** The row columns of querySpans: all, or all but the big `events` and `links` (omitEventsAndLinks). */
function spanListColumns(params: Pick<SpanQueryParams, 'omitEventsAndLinks'>): string {
  return params.omitEventsAndLinks ? '* EXCEPT (events, links)' : '*';
}

/** A whole page of querySpans in one read, for pages above SPAN_TWO_PHASE_MAX_LIMIT. */
export function spanPageSql(params: SpanQueryParams, limit: number, offset: number): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  const where = buildSpanConditions(params, queryParams).join(' AND ');
  return {
    query: `SELECT ${spanListColumns(params)} FROM spans WHERE ${where} ${spanOrderSql(params)} LIMIT {p_limit:UInt32} OFFSET {p_offset:UInt32}`,
    parameters: [{ ...queryParams, p_limit: limit, p_offset: offset }],
  };
}

/** First phase of querySpans: the key and sort column of the spans of one page, in page order. */
export function spanPageKeysSql(params: SpanQueryParams, limit: number, offset: number): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  const where = buildSpanConditions(params, queryParams).join(' AND ');
  return {
    query:
      `SELECT project_id, trace_id, time, span_id, ${spanSortColumn(params)} FROM spans WHERE ${where}` +
      ` ${spanOrderSql(params)} LIMIT {p_limit:UInt32} OFFSET {p_offset:UInt32}`,
    parameters: [{ ...queryParams, p_limit: limit, p_offset: offset }],
  };
}

/**
 * Second phase: the whole rows of `keys` (spanPageKeysSql rows), found through
 * the primary key (project, hour and trace). The span conditions apply
 * again, for a span sent twice with different content.
 */
export function spanRowsSql(params: SpanQueryParams, keys: Record<string, unknown>[]): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  const where = buildSpanConditions(params, queryParams).join(' AND ');
  queryParams.p_kpid = keys.map((k) => k.project_id);
  queryParams.p_ktid = keys.map((k) => k.trace_id);
  queryParams.p_ktime = keys.map((k) => k.time);
  queryParams.p_kspan = keys.map((k) => k.span_id);
  return {
    query:
      `SELECT ${spanListColumns(params)} FROM spans PREWHERE (project_id, trace_id, time, span_id) IN` +
      ' arrayZip({p_kpid:Array(String)}, {p_ktid:Array(String)}, {p_ktime:Array(DateTime64(3))}, {p_kspan:Array(String)})' +
      ` WHERE ${where} ${spanOrderSql(params)}`,
    parameters: [queryParams],
  };
}

/**
 * `rows` (spanRowsSql) in the order of `keys`, one row per key: a span sent
 * twice has two rows with one key and is listed as often as the page has it.
 * A row deleted between the two phases is left out.
 */
export function orderSpanRows(
  params: SpanQueryParams,
  keys: Record<string, unknown>[],
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  const column = spanSortColumn(params);
  const keyOf = (r: Record<string, unknown>) => JSON.stringify([r.project_id, r.trace_id, r.time, r.span_id, r[column]]);
  const byKey = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const same = byKey.get(key);
    if (same) same.push(row);
    else byKey.set(key, [row]);
  }
  const taken = new Map<string, number>();
  const out: Record<string, unknown>[] = [];
  for (const k of keys) {
    const key = keyOf(k);
    const n = taken.get(key) ?? 0;
    const row = byKey.get(key)?.[n];
    if (!row) continue;
    taken.set(key, n + 1);
    out.push(row);
  }
  return out;
}

function hasSpanMatch(params: TraceQueryParams): boolean {
  return params.operation !== undefined || (params.spanServiceName?.length ?? 0) > 0 || (params.attributeFilters?.length ?? 0) > 0;
}

/**
 * The span-match block of queryTraces, or null when neither `operation` nor
 * attribute filters are set: the trace must have one span, in the same
 * project and starting inside `[from, to]`, that matches the operation and
 * every attribute filter together. `serviceName` is not part of it: it stays
 * a trace-level filter (Wave D ruling C3, conformance TQ10 to TQ13). Reuses
 * the outer `p_pids`, `p_from` and `p_to` parameters.
 */
export function traceSpanMatchSql(params: TraceQueryParams, queryParams: Record<string, unknown>): string | null {
  if (!hasSpanMatch(params)) return null;
  const conditions: string[] = [];
  if (params.projectId) {
    conditions.push('project_id IN {p_pids:Array(String)}');
    queryParams.p_pids = asList(params.projectId);
  }
  conditions.push('time >= {p_from:DateTime64(3)}', 'time <= {p_to:DateTime64(3)}');
  queryParams.p_from = toDateTime64(params.from);
  queryParams.p_to = toDateTime64(params.to);
  if (params.operation !== undefined) {
    conditions.push('operation_name = {p_op:String}');
    queryParams.p_op = params.operation;
  }
  if (params.spanServiceName?.length) {
    conditions.push('service_name IN {p_span_svc:Array(String)}');
    queryParams.p_span_svc = asList(params.spanServiceName);
  }
  conditions.push(...attributePredicates(params.attributeFilters, queryParams, { attributes: 'p_taf', resource: 'p_trf' }));
  return `(project_id, trace_id) IN (SELECT project_id, trace_id FROM spans WHERE ${conditions.join(' AND ')})`;
}

/** Root service of a trace summary: the root span's service, or the trace's own service while the root is unknown. */
export const TRACE_ROOT_SERVICE_SQL = "ifNull(nullIf(root_service_name, ''), toString(service_name))";

/** The filters a trace facet can own, as predicates (empty list: filter not set). */
interface TraceOwnFilters {
  /** Trace-level `serviceName` and `rootServiceName`, owned by the services facet. */
  services: string[];
  /** `operationExact`, owned by the operations facet. */
  operations: string[];
  /** `error`, owned by the status facet. */
  status: string[];
}

/**
 * The trace predicates over `traces FINAL` in their two halves: `common`
 * (time range, organization, project, durations, span match), which every
 * facet applies, and `own`, the filters one facet leaves out. `serviceName`
 * is always the trace's own `service_name`, also while the span-match block
 * is active; `rootServiceName` is the root service (own service while the
 * root is unknown) and `operationExact` the root operation of the summary.
 */
export function traceConditionParts(params: TraceQueryParams, queryParams: Record<string, unknown>): { common: string[]; own: TraceOwnFilters } {
  const common: string[] = ['start_time >= {p_from:DateTime64(3)}', 'start_time <= {p_to:DateTime64(3)}'];
  const own: TraceOwnFilters = { services: [], operations: [], status: [] };
  queryParams.p_from = toDateTime64(params.from);
  queryParams.p_to = toDateTime64(params.to);

  if (params.organizationId) {
    common.push('organization_id IN {p_oids:Array(String)}');
    queryParams.p_oids = asList(params.organizationId);
  }
  if (params.projectId) {
    common.push('project_id IN {p_pids:Array(String)}');
    queryParams.p_pids = asList(params.projectId);
  }
  if (params.minDurationMs !== undefined) {
    common.push(`${TRACE_DURATION_MS_SQL} >= {p_minDur:Float64}`);
    queryParams.p_minDur = params.minDurationMs;
  }
  if (params.maxDurationMs !== undefined) {
    common.push(`${TRACE_DURATION_MS_SQL} <= {p_maxDur:Float64}`);
    queryParams.p_maxDur = params.maxDurationMs;
  }
  (params.durationComparisons ?? []).forEach((c, i) => {
    common.push(`toFloat64(${TRACE_DURATION_MS_SQL}) ${CH_COMPARISON_OPERATORS[c.op]} {p_tdc${i}:Float64}`);
    queryParams[`p_tdc${i}`] = c.value;
  });
  (params.spanCountComparisons ?? []).forEach((c, i) => {
    common.push(`toFloat64(span_count) ${CH_COMPARISON_OPERATORS[c.op]} {p_tsc${i}:Float64}`);
    queryParams[`p_tsc${i}`] = c.value;
  });
  const spanMatch = traceSpanMatchSql(params, queryParams);
  if (spanMatch) common.push(spanMatch);

  if (params.serviceName) {
    own.services.push('service_name IN {p_svc:Array(String)}');
    queryParams.p_svc = asList(params.serviceName);
  }
  if (params.rootServiceName) {
    own.services.push(`${TRACE_ROOT_SERVICE_SQL} IN {p_rsvc:Array(String)}`);
    queryParams.p_rsvc = asList(params.rootServiceName);
  }
  if (params.operationExact !== undefined) {
    own.operations.push('root_operation_name = {p_rootop:String}');
    queryParams.p_rootop = params.operationExact;
  }
  if (params.error !== undefined) {
    own.status.push('error = {p_error:UInt8}');
    queryParams.p_error = params.error ? 1 : 0;
  }
  return { common, own };
}

/**
 * What the range reads of traces select from: `traces FINAL`, or with the
 * `floor` of TracesByHour.read the same rows read by time range. The
 * predicates of traceConditionParts apply to either, and must be bound in
 * `queryParams` too.
 */
export function traceSourceSql(params: TraceQueryParams, queryParams: Record<string, unknown>, floor: number | null): string {
  return floor === null ? 'traces FINAL' : tracesOfRangeSql(params, Boolean(params.projectId), queryParams, floor);
}

/** WHERE predicates (ANDed) of queryTraces, getTraceVolume and getTraceStats over `traces FINAL`: every half of traceConditionParts. */
export function buildTraceConditions(params: TraceQueryParams, queryParams: Record<string, unknown>): string[] {
  const { common, own } = traceConditionParts(params, queryParams);
  return [...common, ...own.services, ...own.operations, ...own.status];
}

/**
 * getTraceVolume over `traces FINAL` matching `params` (buildTraceConditions):
 * `bucket_s` is the bucket start in epoch seconds, a multiple of
 * `bucketSeconds`, `n` the traces and `e` those with `error` true; ascending.
 * Expects params validated by normalizeTraceVolumeParams; the size is bound.
 */
export function traceVolumeSql(params: TraceVolumeParams, floor: number | null = null): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  const source = traceSourceSql(params, queryParams, floor);
  const where = buildTraceConditions(params, queryParams).join(' AND ');
  queryParams.p_bsize = params.bucketSeconds;
  return {
    query:
      'SELECT intDiv(toUnixTimestamp(start_time), {p_bsize:UInt32}) * {p_bsize:UInt32} AS bucket_s, count() AS n,' +
      ` countIf(error = 1) AS e FROM ${source} WHERE ${where} GROUP BY bucket_s ORDER BY bucket_s ASC`,
    parameters: [queryParams],
  };
}

/** getTraceStats: one row of totals over the `traces FINAL` rows matching buildTraceConditions, in one read. */
export function traceStatsSql(params: TraceStatsParams, floor: number | null = null): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  const source = traceSourceSql(params, queryParams, floor);
  const where = buildTraceConditions(params, queryParams).join(' AND ');
  return {
    query:
      'SELECT count() AS total, countIf(error = 1) AS errors, sum(span_count) AS spans,' +
      ` avg(${TRACE_DURATION_MS_SQL}) AS avg_ms, max(${TRACE_DURATION_MS_SQL}) AS max_ms FROM ${source} WHERE ${where}`,
    parameters: [queryParams],
  };
}

/**
 * getTraceFacets in one read of `traces FINAL`: rows `(facet, value, n)`
 * with facet `s` (status, value `1` or `0`), `v` (root services) and `o`
 * (root operations). The WHERE holds the filters every facet applies; each
 * trace is tagged once per facet and counted there only when it matches the
 * filters that facet does not own (the scopes of traceFacetScopes). Empty
 * names are left out; per facet count desc, then value (String compares
 * bytes), at most `limit` rows. The limit applies to the status too, which
 * has two rows, so at least 2 are asked for: the caller cuts the lists.
 * `counted` selects from rows that stand for `stands_for` traces each instead, given
 * the filters that every facet applies.
 */
export function traceFacetsOneReadSql(
  params: TraceFacetParams, limit: number, floor: number | null = null, counted?: (queryParams: Record<string, unknown>, common: string) => string,
): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  const { common, own } = traceConditionParts(params, queryParams);
  const where = common.join(' AND ');
  const from = counted ? counted(queryParams, where) : `${traceSourceSql(params, queryParams, floor)} WHERE ${where}`;
  const all = (...predicates: string[]): string => (predicates.length > 0 ? predicates.join(' AND ') : '1');
  const status = all(...own.services, ...own.operations);
  const services = all(...own.operations, ...own.status);
  const operations = all(...own.services, ...own.status);
  queryParams.p_flimit = Math.max(2, limit);
  return {
    query:
      `SELECT arrayJoin([('s', toString(error)), ('v', ${TRACE_ROOT_SERVICE_SQL}), ('o', ifNull(root_operation_name, ''))]) AS kv,` +
      ` kv.1 AS facet, kv.2 AS value, ${counted ? 'sumIf(stands_for, ' : 'countIf('}multiIf(kv.1 = 's', ${status}, kv.1 = 'v', ${services}, ${operations})) AS n` +
      ` FROM ${from} GROUP BY kv HAVING n > 0 AND value != ''` +
      ' ORDER BY facet ASC, n DESC, value ASC LIMIT {p_flimit:UInt32} BY facet',
    parameters: [queryParams],
  };
}

/** Trace ORDER BY: start_time (default) or duration, default descending, trace_id tie-break. */
export function traceOrderSql(params: Pick<TraceQueryParams, 'sortBy' | 'sortOrder'>): string {
  const column = params.sortBy === 'duration' ? TRACE_DURATION_MS_SQL : 'start_time';
  const direction = String(params.sortOrder ?? '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  return `ORDER BY ${column} ${direction}, trace_id ASC`;
}

// ----------------------------------------------------------------------------
// Span timeseries (volume, errors and latency percentiles per time bucket)
// ----------------------------------------------------------------------------

/**
 * getSpanTimeseries over spans starting inside `[from, to]` of the projects,
 * with the optional service, kinds and attribute filters (the querySpans
 * predicates). `bucketSeconds` buckets start at multiples of it since the
 * epoch (`bucket_ms`); otherwise `bucket` truncates to the hour or day
 * (`bucket`). `groupByService` adds `service_name` to the select, the
 * grouping and the order (String compares bytes). Expects params validated
 * by normalizeSpanTimeseriesParams. `hours` as in spanAggregateSql; the totals
 * go by `time`, which is the start of a span too.
 */
export function spanTimeseriesSql(params: SpanTimeseriesParams, hours: WholeHours | null = null): NativeQuery {
  const queryParams: Record<string, unknown> = {
    p_pids: [...params.projectIds],
    p_from: toDateTime64(params.from),
    p_to: toDateTime64(params.to),
  };
  const conditions = ['project_id IN {p_pids:Array(String)}'];
  if (!hours) conditions.push('start_time >= {p_from:DateTime64(3)}', 'start_time <= {p_to:DateTime64(3)}');
  if (Array.isArray(params.serviceName)) {
    conditions.push('service_name IN {p_service:Array(String)}');
    queryParams.p_service = [...params.serviceName];
  } else if (params.serviceName) {
    conditions.push('service_name = {p_service:String}');
    queryParams.p_service = params.serviceName;
  }
  if (params.kinds) {
    conditions.push('kind IN {p_kinds:Array(String)}');
    queryParams.p_kinds = [...params.kinds];
  }
  conditions.push(...attributePredicates(params.attributeFilters, queryParams, { attributes: 'p_af', resource: 'p_rf' }));

  let bucketSelect: string;
  let bucketColumn: string;
  if (params.bucketSeconds !== undefined) {
    queryParams.p_bms = params.bucketSeconds * 1000;
    bucketSelect = hours
      ? TOTALS_BUCKET_MS_SQL
      : 'intDiv(toUnixTimestamp64Milli(start_time), {p_bms:Int64}) * {p_bms:Int64} AS bucket_ms';
    bucketColumn = 'bucket_ms';
  } else {
    bucketSelect = `${params.bucket === 'day' ? 'toStartOfDay' : 'toStartOfHour'}(${hours ? TOTALS_HOUR_TIME_SQL : 'start_time'}) AS bucket`;
    bucketColumn = 'bucket';
  }
  const groupBy = params.groupByService ? `${bucketColumn}, service_name` : bucketColumn;
  const orderBy = params.groupByService ? `${bucketColumn} ASC, service_name ASC` : `${bucketColumn} ASC`;
  const measure = hours ? TOTALS_CH : WEIGHTED_CH;
  const quantiles = hours
    ? `${TOTALS_QUANTILES_SQL} AS p, p[1] AS p50, p[2] AS p95, p[3] AS p99`
    : 'quantile(0.5)(duration_ms) AS p50, quantile(0.95)(duration_ms) AS p95, quantile(0.99)(duration_ms) AS p99';
  const source = hours
    ? spanTotalsSql(params, hours, {
        dims: params.groupByService ? ['service_name'] : [], columns: ['quantum'], conditions,
        buckets: params.bucketSeconds !== undefined ? params.bucketSeconds / 3600 : params.bucket === 'day' ? 'day' : 1,
      }, queryParams)
    : `spans WHERE ${conditions.join(' AND ')}`;
  const query =
    `SELECT ${bucketSelect},${params.groupByService ? ' service_name,' : ''}` +
    ` ${measure.count} AS span_count, ${measure.errors} AS error_count, ${measure.estimated} AS estimated,` +
    ` ${quantiles}` +
    ` FROM ${source}` +
    ` GROUP BY ${groupBy} ORDER BY ${orderBy}`;
  return { query, parameters: [queryParams] };
}

// ----------------------------------------------------------------------------
// Entry spans: operation stats and latency histogram (plan S10, S11)
// ----------------------------------------------------------------------------

/** How entry spans are selected: by kind, the root spans of the scope, or every span (`kinds: 'all'`). */
export type EntryMode = 'kinds' | 'root' | 'all';

/** Validated scope of getOperationStats and getLatencyHistogram. */
export interface EntryScope {
  projectId: string | string[];
  from: Date;
  to: Date;
  service?: string;
  /** Latency histogram only; applied after the entry selection. */
  operation?: string;
  /** Operation stats only: exact operation name. */
  operationExact?: string;
  kinds: SpanKind[];
  /** Explicit kinds never fall back to root spans. */
  kindsExplicit: boolean;
  /** `kinds: 'all'`: no kind predicate at all, no fallback. */
  allKinds: boolean;
  limit: number;
}

/**
 * Validates through the shared normalizer (time range, limit default and
 * clamp, non-empty known kinds) and fills the default entry kinds.
 */
export function normalizeEntryParams(params: OperationStatsParams & { operation?: string }): EntryScope {
  const normalized = normalizeOperationStatsParams(params);
  return {
    projectId: normalized.projectId,
    from: normalized.from,
    to: normalized.to,
    ...(normalized.service !== undefined ? { service: normalized.service } : {}),
    ...(params.operation !== undefined ? { operation: params.operation } : {}),
    ...(normalized.operationExact !== undefined ? { operationExact: normalized.operationExact } : {}),
    kinds: Array.isArray(normalized.kinds) ? [...normalized.kinds] : [...DEFAULT_OPERATION_KINDS],
    kindsExplicit: normalized.kinds !== undefined,
    allKinds: normalized.kinds === 'all',
    limit: normalized.limit ?? OPERATION_STATS_DEFAULT_LIMIT,
  };
}

/**
 * `project_id = {<name>:String}` for one project, `project_id IN
 * {<name>s:Array(String)}` for a list: a single project reads exactly as
 * before lists.
 */
function projectSql(projectId: string | string[], queryParams: Record<string, unknown>, name: string, column = 'project_id'): string {
  if (Array.isArray(projectId)) {
    queryParams[`${name}s`] = [...projectId];
    return `${column} IN {${name}s:Array(String)}`;
  }
  queryParams[name] = projectId;
  return `${column} = {${name}:String}`;
}

/** Project, window on `time` (the span start, partition key; with `hours` spanTotalsSql adds it) and optional service. */
function entryScopeConditions(scope: EntryScope, queryParams: Record<string, unknown>, hours: WholeHours | null = null): string[] {
  const project = projectSql(scope.projectId, queryParams, 'p_pid');
  queryParams.p_from = toDateTime64(scope.from);
  queryParams.p_to = toDateTime64(scope.to);
  const conditions = [project];
  if (!hours) conditions.push('time >= {p_from:DateTime64(3)}', 'time <= {p_to:DateTime64(3)}');
  if (scope.service !== undefined) {
    conditions.push('service_name = {p_service:String}');
    queryParams.p_service = scope.service;
  }
  return conditions;
}

function entryModeCondition(scope: EntryScope, mode: EntryMode, queryParams: Record<string, unknown>): string {
  if (mode === 'root') return ROOT_SPAN_SQL;
  if (mode === 'all') return '1';
  queryParams.p_kinds = [...scope.kinds];
  return 'kind IN {p_kinds:Array(String)}';
}

/**
 * `LIMIT 1` probe over the scope (never the operation) for one span of the
 * entry kinds. With kinds omitted and no such span in scope, the root spans
 * of the scope are used instead, whatever other kinds are present (Wave D
 * ruling C1, conformance O08 and LH07). `hours` as in spanAggregateSql.
 */
export function entryProbeSql(scope: EntryScope, hours: WholeHours | null = null): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  if (hours) {
    const filters = [...entryScopeConditions(scope, queryParams, hours), entryModeCondition(scope, 'kinds', queryParams)];
    return { query: `SELECT 1 FROM ${spanTotalsSql(scope, hours, { dims: [], columns: [], conditions: filters }, queryParams)} LIMIT 1`, parameters: [queryParams] };
  }
  const conditions = [...entryScopeConditions(scope, queryParams), entryModeCondition(scope, 'kinds', queryParams)];
  return { query: `SELECT 1 FROM spans WHERE ${conditions.join(' AND ')} LIMIT 1`, parameters: [queryParams] };
}

/**
 * Per (service, operation) weighted count, errors and average, and the
 * percentiles of the stored entry spans; `quantiles` interpolates linearly (exact below 8,192 values
 * per group, a reservoir sample above). Busiest operations first. `hours` as
 * in spanAggregateSql.
 */
export function operationStatsSql(scope: EntryScope, mode: EntryMode, hours: WholeHours | null = null): NativeQuery {
  const queryParams: Record<string, unknown> = { p_limit: scope.limit };
  const conditions = [...entryScopeConditions(scope, queryParams, hours), entryModeCondition(scope, mode, queryParams)];
  if (scope.operationExact !== undefined) {
    conditions.push('operation_name = {p_opx:String}');
    queryParams.p_opx = scope.operationExact;
  }
  const measure = hours ? TOTALS_CH : WEIGHTED_CH;
  const source = hours
    ? spanTotalsSql(scope, hours, { dims: ['service_name', 'operation_name'], columns: ['quantum'], conditions }, queryParams)
    : `spans WHERE ${conditions.join(' AND ')}`;
  const query =
    `SELECT service_name AS service, operation_name AS operation, ${measure.count} AS n,` +
    ` ${measure.errors} AS error_count, ${measure.avgMs} AS avg_ms, ${measure.estimated} AS estimated,` +
    ` ${hours ? TOTALS_QUANTILES_SQL : QUANTILES_SQL} AS p` +
    ` FROM ${source}` +
    ` GROUP BY service_name, operation_name ORDER BY n DESC, service_name ASC, operation_name ASC LIMIT {p_limit:UInt32}`;
  return { query, parameters: [queryParams] };
}

/** `operationStatsSql` rows to the contract shape. */
export function assembleOperationStats(rows: Record<string, unknown>[]): OperationStat[] {
  return rows.map((row) => {
    const p = Array.isArray(row.p) ? row.p.map(Number) : [];
    return {
      service: String(row.service),
      operation: String(row.operation),
      count: Number(row.n),
      errorCount: Number(row.error_count),
      avgMs: Number(row.avg_ms),
      p50Ms: p[0] ?? 0,
      p95Ms: p[1] ?? 0,
      p99Ms: p[2] ?? 0,
      ...(Number(row.estimated) === 1 ? { estimated: true as const } : {}),
    };
  });
}

/**
 * Weighted entry span counts per latency bucket. The bucket index is the number of
 * bounds below the duration, so bucket i holds `bounds[i - 1] < d <= bounds[i]`
 * and the last one durations above the last bound (upper-inclusive). `hours` as
 * in spanAggregateSql.
 */
export function latencyHistogramSql(scope: EntryScope, mode: EntryMode, hours: WholeHours | null = null): NativeQuery {
  const queryParams: Record<string, unknown> = hours ? {} : { p_bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS] };
  const conditions = [...entryScopeConditions(scope, queryParams, hours), entryModeCondition(scope, mode, queryParams)];
  if (scope.operation !== undefined) {
    conditions.push('operation_name = {p_op:String}');
    queryParams.p_op = scope.operation;
  }
  if (hours) {
    const source = spanTotalsSql(scope, hours, { dims: [], columns: ['bucket'], conditions }, queryParams);
    return { query: `SELECT t_lb AS bucket, ${TOTALS_CH.count} AS n, ${TOTALS_CH.estimated} AS estimated FROM ${source} GROUP BY bucket`, parameters: [queryParams] };
  }
  const query =
    `SELECT arrayCount(b -> b < duration_ms, {p_bounds:Array(UInt32)}) AS bucket, ${WEIGHTED_CH.count} AS n, ${WEIGHTED_CH.estimated} AS estimated` +
    ` FROM spans WHERE ${conditions.join(' AND ')} GROUP BY bucket`;
  return { query, parameters: [queryParams] };
}

/** `latencyHistogramSql` rows to `bounds.length + 1` zero-filled counts. */
export function assembleLatencyHistogram(rows: Record<string, unknown>[]): LatencyHistogramResult {
  const counts = Array.from({ length: LATENCY_HISTOGRAM_BOUNDS_MS.length + 1 }, () => 0);
  for (const row of rows) {
    const bucket = Number(row.bucket);
    if (Number.isInteger(bucket) && bucket >= 0 && bucket < counts.length) counts[bucket] += Number(row.n);
  }
  const estimated = rows.some((row) => Number(row.estimated) === 1);
  return { bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS], counts, ...(estimated ? { estimated } : {}) };
}

// ----------------------------------------------------------------------------
// Service map: health and dependencies
// ----------------------------------------------------------------------------

/** ` AND <column> ...` for the ends of an optional range (`<name>_from`, `<name>_to`). */
function optionalRangeSql(column: string, from: Date | undefined, to: Date | undefined, queryParams: Record<string, unknown>, name = 'p'): string {
  if (from) queryParams[`${name}_from`] = toDateTime64(from);
  if (to) queryParams[`${name}_to`] = toDateTime64(to);
  return (from ? ` AND ${column} >= {${name}_from:DateTime64(3)}` : '') + (to ? ` AND ${column} <= {${name}_to:DateTime64(3)}` : '');
}

/**
 * Per service weighted calls, errors and average over the spans started in
 * the range, with the approximate p95 of the stored spans (over the window,
 * not a maximum of per-bucket percentiles). `hours` as in spanAggregateSql.
 */
export function serviceHealthSql(projectId: string | string[], from?: Date, to?: Date, hours: WholeHours | null = null): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  const project = projectSql(projectId, queryParams, 'projectId');
  if (hours) {
    const source = spanTotalsSql({ from, to }, hours, { dims: ['service_name'], columns: ['quantum'], conditions: [project] }, queryParams);
    return {
      query:
        `SELECT service_name, ${TOTALS_CH.count} AS total_calls, ${TOTALS_CH.errors} AS total_errors,` +
        ` ${TOTALS_CH.avgMs} AS avg_latency_ms, ${TOTALS_CH.estimated} AS estimated, ${totalsQuantilesSql([0.95])}[1] AS p95_latency_ms` +
        ` FROM ${source} GROUP BY service_name`,
      parameters: [queryParams],
    };
  }
  const range = optionalRangeSql('time', from, to, queryParams);
  return {
    query:
      `SELECT service_name, ${WEIGHTED_CH.count} AS total_calls, ${WEIGHTED_CH.errors} AS total_errors,` +
      ` ${WEIGHTED_CH.avgMs} AS avg_latency_ms, ${WEIGHTED_CH.estimated} AS estimated, quantile(0.95)(duration_ms) AS p95_latency_ms` +
      ` FROM spans WHERE ${project}${range} GROUP BY service_name`,
    parameters: [queryParams],
  };
}

/**
 * Calls between services: spans started in the range whose parent, in the same
 * trace and project, is of another service, by the weight of the called span.
 * With a list of projects the parent may be in any project of the list.
 * Parents are read from PARENT_MARGIN_MS around the range, so the cost follows
 * the range: a call from a parent that started earlier is not drawn. Both sides
 * are filtered before the join, which keeps the right side in memory.
 */
export function serviceDependenciesSql(projectId: string | string[], from?: Date, to?: Date): NativeQuery {
  const queryParams: Record<string, unknown> = {};
  const project = projectSql(projectId, queryParams, 'projectId');
  const range = optionalRangeSql('time', from, to, queryParams);
  const around = parentRange(from, to);
  const parents = optionalRangeSql('time', around.from, around.to, queryParams, 'p_parent');
  return {
    query:
      'SELECT parent.service_name AS source_service, child.service_name AS target_service,' +
      ` sum(child.${SAMPLE_WEIGHT_CH}) AS call_count, max(child.${SAMPLE_WEIGHT_CH}) > 1 AS estimated` +
      ` FROM (SELECT trace_id, parent_span_id, service_name, sample_weight FROM spans WHERE ${project} AND parent_span_id IS NOT NULL${range}) AS child` +
      ` INNER JOIN (SELECT trace_id, span_id, service_name FROM spans WHERE ${project}${parents}) AS parent` +
      ' ON child.parent_span_id = parent.span_id AND child.trace_id = parent.trace_id' +
      ' WHERE child.service_name != parent.service_name' +
      ' GROUP BY parent.service_name, child.service_name',
    parameters: [queryParams],
  };
}
