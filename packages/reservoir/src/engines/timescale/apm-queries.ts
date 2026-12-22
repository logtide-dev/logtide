// ============================================================================
// TimescaleDB APM queries (spec 6.4, plan S10 to S12)
// ============================================================================
// Span and trace filters and sort orders, plus (TS-9) the entry-span
// queries behind operation stats and the latency histogram. Values are
// always bound parameters; the only interpolated pieces are the schema and
// column names from fixed allowlists.

import type { NativeQuery } from '../../core/query-translator.js';
import { isPercentileOrder, parentRange } from '../../core/aggregation-helpers.js';
import type { SpanAggregateScope } from '../../core/normalize.js';
import { DEFAULT_OPERATION_KINDS, LATENCY_HISTOGRAM_BOUNDS_MS, SPAN_AGGREGATE_TOTAL_GROUPS_CAP, SPAN_ATTRIBUTE_KEYS_SAMPLE } from '../../core/constants.js';
import type {
  MetadataFilter,
  OperationStat,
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
  TraceStatsParams,
  TraceVolumeParams,
  TraceQueryParams,
} from '../../core/types.js';
import { bindJsonKey, compileJsonFilters } from './json-path.js';
import { TRACE_ROOT_SERVICE_SQL, bucketStartSql, traceTotalsRelation, type TraceTotalsPlan } from './trace-totals.js';
import {
  latencyBucketSql,
  NEGATED_LATENCY_BOUNDS,
  rankedQuantaSql,
  ROOT_SPAN_SQL,
  SAMPLE_WEIGHT_SQL,
  spanTotalsRelation,
  TOTALS_MEASURES,
  totalsBucketSql,
  type SpanMeasures,
  type SpanTotalsPlan,
} from './span-totals.js';

export { SAMPLE_WEIGHT_SQL };

export interface SqlConditions {
  conditions: string[];
  values: unknown[];
  nextIdx: number;
}

const RESOURCE_PREFIX = 'resource.';

const asList = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);

/**
 * Splits span attribute filters by column (S4): a key starting with
 * `resource.` addresses `resource_attributes` with the rest of the key,
 * any other key addresses `attributes`.
 */
export function routeAttributeFilters(filters: MetadataFilter[]): { attributes: MetadataFilter[]; resource: MetadataFilter[] } {
  const attributes: MetadataFilter[] = [];
  const resource: MetadataFilter[] = [];
  for (const filter of filters) {
    if (filter.key.startsWith(RESOURCE_PREFIX) && filter.key.length > RESOURCE_PREFIX.length) {
      resource.push({ ...filter, key: filter.key.slice(RESOURCE_PREFIX.length) });
    } else {
      attributes.push(filter);
    }
  }
  return { attributes, resource };
}

const SQL_OPERATORS = { gt: '>', gte: '>=', lt: '<', lte: '<=' } as const;

/**
 * The duration of a span in ms with its fraction: the microseconds when the
 * row has them and they agree with the whole milliseconds within one (as
 * readSpanDurationMs), the whole milliseconds otherwise.
 */
export const SPAN_DURATION_MS_SQL = `(CASE WHEN duration_us >= 0 AND abs(duration_us::float8 / 1000 - duration_ms) < 1 THEN duration_us::float8 / 1000 ELSE duration_ms::float8 END)`;

/** Attribute filters on `attributes`/`resource_attributes` (or the `s.` aliased columns). */
function pushAttributeFilters(out: SqlConditions, filters: MetadataFilter[] | undefined, alias: '' | 's.'): void {
  if (!filters || filters.length === 0) return;
  const { attributes, resource } = routeAttributeFilters(filters);
  for (const [list, column] of [
    [attributes, alias === 's.' ? 's.attributes' : 'attributes'],
    [resource, alias === 's.' ? 's.resource_attributes' : 'resource_attributes'],
  ] as const) {
    if (list.length === 0) continue;
    const compiled = compileJsonFilters(list, column, out.nextIdx);
    out.conditions.push(...compiled.conditions);
    out.values.push(...compiled.values);
    out.nextIdx = compiled.nextIdx;
  }
}

/**
 * WHERE conditions of querySpans and the span analytics reads (count and
 * page share them): time range on `time` (chunk exclusion), project, trace,
 * service, operation (`operationName` list and the `operation` alias, AND
 * when both are set), kind, status, inclusive duration bounds and attribute
 * filters (S12).
 */
export function buildSpanConditions(params: SpanQueryParams, startIdx: number): SqlConditions {
  const out: SqlConditions = { conditions: [], values: [], nextIdx: startIdx };
  const bind = (value: unknown): string => {
    out.values.push(value);
    return `$${out.nextIdx++}`;
  };

  out.conditions.push(`time ${params.fromExclusive ? '>' : '>='} ${bind(params.from)}`);
  out.conditions.push(`time ${params.toExclusive ? '<' : '<='} ${bind(params.to)}`);
  if (params.projectId) out.conditions.push(`project_id = ANY(${bind(asList(params.projectId))})`);
  if (params.traceId) out.conditions.push(`trace_id = ANY(${bind(asList(params.traceId))})`);
  if (params.serviceName) out.conditions.push(`service_name = ANY(${bind(asList(params.serviceName))})`);
  if (params.operationName) out.conditions.push(`operation_name = ANY(${bind(asList(params.operationName))})`);
  if (params.operation !== undefined) out.conditions.push(`operation_name = ${bind(params.operation)}`);
  if (params.kind) out.conditions.push(`kind = ANY(${bind(asList(params.kind))})`);
  if (params.statusCode) {
    const statuses = asList(params.statusCode);
    const listed = `status_code = ANY(${bind(statuses)})`;
    // A span stored without a status is UNSET (as in its group).
    out.conditions.push(statuses.includes('UNSET') ? `(${listed} OR status_code IS NULL)` : listed);
  }
  // duration_ms is an integer column and a bound may be fractional: compare as float8.
  if (params.minDurationMs !== undefined) out.conditions.push(`duration_ms >= ${bind(params.minDurationMs)}::float8`);
  if (params.maxDurationMs !== undefined) out.conditions.push(`duration_ms <= ${bind(params.maxDurationMs)}::float8`);
  for (const c of params.durationComparisons ?? []) out.conditions.push(`${SPAN_DURATION_MS_SQL} ${SQL_OPERATORS[c.op]} ${bind(c.value)}::float8`);
  pushAttributeFilters(out, params.attributeFilters, '');
  return out;
}

// ----------------------------------------------------------------------------
// Span aggregate (span analytics 1.9)
// ----------------------------------------------------------------------------

/** Built-in group fields to their SQL; a span stored without a status is UNSET (as in the status filter). */
const SPAN_GROUP_COLUMNS: Record<SpanGroupField, string> = {
  service: 'service_name',
  operation: 'operation_name',
  kind: 'kind',
  status: "COALESCE(status_code, 'UNSET')",
};

/**
 * Aggregates over span rows whose sample weight is the expression `w`: counts,
 * errors, sum and average weigh every span; `estimated` tells whether one
 * stands for more than itself.
 */
function weightedSql(w: string): SpanMeasures {
  const count = `SUM(${w})`;
  const sumMs = `SUM(${w} * duration_ms)`;
  return {
    count,
    errors: `COALESCE(SUM(${w}) FILTER (WHERE status_code = 'ERROR'), 0)`,
    sumMs,
    avgMs: `${sumMs} / ${count}`,
    estimated: `MAX(${w}) > 1`,
    stored: 'COUNT(*)',
    percentile: (p) => `percentile_cont(${p}) WITHIN GROUP (ORDER BY duration_ms)`,
    percentiles: 'percentile_cont(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY duration_ms)',
  };
}

/** Over the rows of `spans` itself. */
const ROW_WEIGHTED = weightedSql(SAMPLE_WEIGHT_SQL);
/** Over the rows of spanGroupSource, which carry the weight as `w`. */
const GROUP_WEIGHTED = weightedSql('w');

/**
 * What the reads without percentiles select from: the spans table, or with
 * `totals` the relation that stands in for it. Both have the columns the
 * conditions name; `lb` is the latency bucket index. `operations` says whether
 * the conditions name the operation.
 */
function spanRows(schema: string, totals: SpanTotalsPlan | undefined, bind: (value: unknown) => string, operations: boolean) {
  return totals
    ? { from: `${spanTotalsRelation(schema, totals, bind, { quanta: false, operations })} t`, m: TOTALS_MEASURES, lb: () => 'lb' }
    : { from: `${schema}.spans`, m: ROW_WEIGHTED, lb: () => latencyBucketSql(bind([...NEGATED_LATENCY_BOUNDS])) };
}

/**
 * The same for reads grouped by `dims` (`as` the column, `sql` its expression
 * over a span) that need percentiles: the spans matching `conditions`, or with
 * `totals` their quanta ranked by group. `dim` is what to select and group by.
 */
function rankedSpanRows(
  schema: string,
  totals: SpanTotalsPlan | undefined,
  bind: (value: unknown) => string,
  dims: Array<{ as: string; sql: string }>,
  conditions: string[],
) {
  const where = conditions.join(' AND ');
  if (!totals) {
    return { from: `${schema}.spans WHERE ${where}`, m: ROW_WEIGHTED, dims: dims.map((d) => (d.sql === d.as ? d.sql : `${d.sql} AS ${d.as}`)) };
  }
  const select = dims.map((d) => `${d.sql} AS ${d.as}`).join(', ');
  const names = dims.map((d) => d.as);
  const relation = spanTotalsRelation(schema, totals, bind, { quanta: true, operations: names.includes('operation_name') });
  const rows = `SELECT ${select}, n, w, e, wd, mw, q FROM ${relation} t WHERE ${where}`;
  return { from: `(${rankedQuantaSql(rows, names)}) s`, m: TOTALS_MEASURES, dims: names };
}

/** Start of the bucket of `size` seconds `column` falls in, since the Unix epoch. */
const bucketSql = (column: string, size: string, totals: SpanTotalsPlan | undefined): string =>
  totals ? totalsBucketSql(column, size) : `(floor(extract(epoch FROM ${column}) / ${size}) * ${size})::bigint`;

/** Order key expressions of the top groups query (full aggregates: ORDER BY cannot use output aliases in expressions). */
const SPAN_AGGREGATE_ORDER_SQL: Record<SpanAggregateOrderBy, (m: SpanMeasures) => string> = {
  count: (m) => m.count,
  errorCount: (m) => m.errors,
  errorRate: (m) => `${m.errors} / ${m.count}`,
  avgMs: (m) => m.avgMs,
  p50Ms: (m) => m.percentile(0.5),
  p95Ms: (m) => m.percentile(0.95),
  p99Ms: (m) => m.percentile(0.99),
  sumMs: (m) => m.sumMs,
};

/** The JSON column and key of an attribute dimension, routed like the attribute filters. */
function routeGroupKey(attribute: string): { column: 'attributes' | 'resource_attributes'; key: string } {
  if (attribute.startsWith(RESOURCE_PREFIX) && attribute.length > RESOURCE_PREFIX.length) {
    return { column: 'resource_attributes', key: attribute.slice(RESOURCE_PREFIX.length) };
  }
  return { column: 'attributes', key: attribute };
}

/**
 * The inner select of the span aggregate: one row per matching span with
 * its group values `g0`, `g1` (scalar text of an attribute, NULL when it has
 * none) plus `time`, `status_code`, `duration_ms` and the sample weight `w`. Attribute keys are bound
 * through bindJsonKey after the span conditions. With `totals` the rows are
 * those of spanTotalsRelation instead. `from` is the FROM of the aggregates
 * over it, kept to the groups of `where`; `percentiles` says whether they
 * have any.
 */
function spanGroupSource(schema: string, params: SpanAggregateScope, totals: SpanTotalsPlan | undefined) {
  const { conditions, values, nextIdx } = buildSpanConditions(params, 1);
  let idx = nextIdx;
  const selects: string[] = [];
  const dims: string[] = [];
  params.groupBy.forEach((dim, i) => {
    let expr: string;
    if ('field' in dim) {
      expr = SPAN_GROUP_COLUMNS[dim.field];
    } else {
      const { column, key } = routeGroupKey(dim.attribute);
      const bound = bindJsonKey(column, key, idx);
      values.push(...bound.values);
      idx = bound.nextIdx;
      expr = bound.key.text;
    }
    selects.push(`${expr} AS g${i}`);
    dims.push(`g${i}`);
  });
  const where = conditions.join(' AND ');
  const bind = (value: unknown): string => `$${values.push(value)}`;
  if (!totals) {
    const sql =
      `SELECT ${[...selects, 'time', 'status_code', 'duration_ms', `${SAMPLE_WEIGHT_SQL} AS w`].join(', ')} FROM ${schema}.spans WHERE ${where}`;
    const from = (groups: string, _percentiles: boolean, bucket?: string) => ({
      from: `(${sql}) s${groups}`,
      bucket: bucket ?? '',
    });
    return { values, bind, dims, m: GROUP_WEIGHTED, from };
  }
  const operations =
    params.operationName !== undefined || params.groupBy.some((d) => 'field' in d && d.field === 'operation');
  const from = (groups: string, percentiles: boolean, bucket?: string) => {
    const rows =
      `SELECT ${[...selects, 'time', 'n', 'w', 'e', 'wd', 'mw', 'q'].join(', ')}` +
      ` FROM ${spanTotalsRelation(schema, totals, bind, { quanta: percentiles, operations })} t WHERE ${where}`;
    if (!percentiles) return { from: `(${rows}) s${groups}`, bucket: bucket ?? '' };
    // The bucket is part of the group the quanta are ranked in, so it is computed below the ranking.
    if (bucket === undefined) return { from: `(${rankedQuantaSql(rows, dims, groups)}) s`, bucket: '' };
    const bucketed = `SELECT ${[...dims, `${bucket} AS bucket_s`].join(', ')}, n, w, e, wd, mw, q FROM (${rows}) b${groups}`;
    return { from: `(${rankedQuantaSql(bucketed, [...dims, 'bucket_s'])}) s`, bucket: 'bucket_s' };
  };
  return { values, bind, dims, m: TOTALS_MEASURES, from };
}

/**
 * aggregateSpans as queries over the same bound conditions: `top`, the
 * groups ordered by the measure (descending unless `orderDirection` is `asc`)
 * then the group values in byte order (`COLLATE "C"`) with NULL last, cut to
 * `limit`; `total`, the number of distinct groups up to
 * SPAN_AGGREGATE_TOTAL_GROUPS_CAP. Both keep to `onlyGroups` and to groups of
 * at least `minStored` spans (`total` is null without
 * dimensions: the top query returns the one group, or none when no span
 * matches, through HAVING). `percentile_cont` sorts every duration of every
 * group, so `top` carries the percentiles (`p`) only when it needs them to
 * order, or has a single group; otherwise `percentilesIncluded` is false and
 * spanAggregatePercentilesSql reads them for the top groups alone.
 */
export function spanAggregateSql(
  schema: string,
  params: SpanAggregateScope,
  totals?: SpanTotalsPlan,
): { top: NativeQuery; total: NativeQuery | null; percentilesIncluded: boolean } {
  const percentilesIncluded = params.groupBy.length === 0 || isPercentileOrder(params.orderBy);
  /** Both queries up to their LIMIT, each with its own parameters. */
  const build = (select: (m: SpanMeasures, dims: string[]) => string, percentiles: boolean) => {
    const source = spanGroupSource(schema, params, totals);
    const { values, bind, dims, m } = source;
    const where = params.onlyGroups ? spanGroupsWhere(dims, params.onlyGroups, bind) : '';
    const groupBy = dims.length > 0 ? ` GROUP BY ${dims.join(', ')}` : '';
    // Without dimensions the HAVING drops the one row of no span at all.
    const having = params.minStored !== undefined ? ` HAVING ${m.stored} >= ${bind(params.minStored)}::bigint` : '';
    return { values, dims, m, having, sql: `SELECT ${select(m, dims)} FROM ${source.from(where, percentiles).from}${groupBy}${having}` };
  };
  const t = build(
    (m, dims) =>
      `${[...dims, ''].join(', ')}${m.count} AS cnt, ${m.errors} AS error_count,` +
      ` ${m.stored}::bigint AS stored, ${m.estimated} AS estimated,` +
      ` ${m.avgMs} AS avg_ms, ${m.sumMs} AS sum_ms${percentilesIncluded ? `, ${m.percentiles} AS p` : ''}`,
    percentilesIncluded,
  );
  const order = [
    `${SPAN_AGGREGATE_ORDER_SQL[params.orderBy](t.m)} ${params.orderDirection === 'asc' ? 'ASC' : 'DESC'}`,
    ...t.dims.map((d) => `${d} COLLATE "C" ASC NULLS LAST`),
  ].join(', ');
  const top: NativeQuery = {
    query: `${t.sql}${t.having ? '' : ` HAVING ${t.m.stored} > 0`} ORDER BY ${order} LIMIT $${t.values.length + 1}`,
    parameters: [...t.values, params.limit],
  };
  if (t.dims.length === 0) return { top, total: null, percentilesIncluded };
  const c = build(() => '1', false);
  const total: NativeQuery = {
    query: `SELECT COUNT(*)::int AS n FROM (${c.sql} LIMIT $${c.values.length + 1}) t`,
    parameters: [...c.values, SPAN_AGGREGATE_TOTAL_GROUPS_CAP],
  };
  return { top, total, percentilesIncluded };
}

/**
 * ` WHERE ...` keeping the rows of `groups` (values aligned with the
 * dimensions; per dimension `g = $n`, or `g IS NULL` for a null value;
 * groups ORed), empty without dimensions. Every value goes through `bind`.
 */
function spanGroupsWhere(dims: string[], groups: Array<Array<string | null>>, bind: (value: unknown) => string): string {
  if (dims.length === 0) return '';
  return ` WHERE (${groups
    .map((g) => `(${dims.map((d, i) => (g[i] === null ? `${d} IS NULL` : `${d} = ${bind(g[i])}`)).join(' AND ')})`)
    .join(' OR ')})`;
}

/** The percentiles (`p`) of the groups `groups` alone, one row per group. */
export function spanAggregatePercentilesSql(
  schema: string,
  params: SpanAggregateScope,
  groups: Array<Array<string | null>>,
  totals?: SpanTotalsPlan,
): NativeQuery {
  const { values, bind, dims, m, from } = spanGroupSource(schema, params, totals);
  const where = spanGroupsWhere(dims, groups, bind);
  return {
    query: `SELECT ${dims.join(', ')}, ${m.percentiles} AS p FROM ${from(where, true).from} GROUP BY ${dims.join(', ')}`,
    parameters: values,
  };
}

/**
 * The series of the top groups: the same source restricted to the groups
 * `groups` (spanGroupsWhere), grouped by the dimensions and the bucket start `bucket_s` (epoch seconds, a multiple of `bucketSeconds`
 * since the Unix epoch), ascending. Every value is bound.
 */
export function spanAggregateSeriesSql(
  schema: string,
  params: SpanAggregateScope & { bucketSeconds: number },
  groups: Array<Array<string | null>>,
  totals?: SpanTotalsPlan,
): NativeQuery {
  const { values, bind, dims, m, from } = spanGroupSource(schema, params, totals);
  const where = spanGroupsWhere(dims, groups, bind);
  const size = bind(params.bucketSeconds);
  const rows = from(where, true, bucketSql('time', size, totals));
  return {
    query:
      `SELECT ${[...dims, ''].join(', ')}${rows.bucket} AS bucket_s,` +
      ` ${m.count} AS cnt, ${m.errors} AS error_count, ${m.stored}::bigint AS stored,` +
      ` ${m.avgMs} AS avg_ms, ${m.percentiles} AS p` +
      ` FROM ${rows.from} GROUP BY ${[...dims, 'bucket_s'].join(', ')} ORDER BY bucket_s ASC`,
    parameters: values,
  };
}

/** spanAggregateSeriesSql rows as points keyed by their group values. */
export function spanSeriesPoints(
  rows: Array<Record<string, unknown>>,
  dimCount: number,
): Array<{ values: Array<string | null>; point: SpanAggregateSeriesPoint }> {
  return rows.map((row) => {
    const p = row.p as (number | string)[];
    return {
      values: rowGroupValues(row, dimCount),
      point: {
        time: new Date(Number(row.bucket_s) * 1000),
        count: Number(row.cnt),
        errorCount: Number(row.error_count),
        stored: Number(row.stored),
        avgMs: Number(row.avg_ms),
        p50Ms: Number(p[0]),
        p95Ms: Number(p[1]),
        p99Ms: Number(p[2]),
      },
    };
  });
}

/**
 * getSpanHeatmap: weighted span counts and errors per (`bucket_s`, the epoch-aligned
 * bucket start of `time` in seconds; `idx`, the upper-inclusive latency
 * bucket index computed as in latencyHistogramSql) over buildSpanConditions,
 * ordered by time then bucket. Expects normalizeSpanHeatmapParams; every
 * value is bound.
 */
export function spanHeatmapSql(schema: string, params: SpanFilterParams & { bucketSeconds: number }, totals?: SpanTotalsPlan): NativeQuery {
  const { conditions, values } = buildSpanConditions(params, 1);
  const bind = (value: unknown): string => `$${values.push(value)}`;
  const size = bind(params.bucketSeconds);
  const { from, m, lb } = spanRows(schema, totals, bind, params.operationName !== undefined);
  return {
    query:
      `SELECT ${bucketSql('time', size, totals)} AS bucket_s,` +
      ` ${lb()} AS idx,` +
      ` ${m.count} AS n, ${m.errors} AS e, ${m.estimated} AS estimated` +
      ` FROM ${from} WHERE ${conditions.join(' AND ')} GROUP BY 1, 2 ORDER BY 1 ASC, 2 ASC`,
    parameters: values,
  };
}

/**
 * getSpanDurationRank: spans below, at and at any duration over
 * buildSpanConditions (project, service, operation, `time` range), in one
 * read. `duration_ms` is an integer column and the duration may be
 * fractional: compared as float8. Every value is bound.
 */
export function spanDurationRankSql(schema: string, { durationMs, ...scope }: SpanDurationRankParams): NativeQuery {
  const { conditions, values, nextIdx } = buildSpanConditions(scope, 1);
  return {
    query:
      `SELECT (COUNT(*) FILTER (WHERE duration_ms < $${nextIdx}::float8))::bigint AS below,` +
      ` (COUNT(*) FILTER (WHERE duration_ms = $${nextIdx}::float8))::bigint AS equal, COUNT(*)::bigint AS total` +
      ` FROM ${schema}.spans WHERE ${conditions.join(' AND ')}`,
    parameters: [...values, durationMs],
  };
}

/**
 * getSpanAttributeKeys over the newest SPAN_ATTRIBUTE_KEYS_SAMPLE spans
 * matching buildSpanConditions: `(source, key, n)` rows, `n` the sampled
 * spans with the key. One sample branch per project with an equality on
 * `project_id` (an ordered scan of the project/time index stopped at the
 * sample size; `= ANY` gives no index order), then the newest of those. The
 * keys follow translateDiscoverKeys: an object value lists its children, the
 * CASE guards are required because jsonb_each errors on anything but an object.
 */
export function spanAttributeKeysSql(schema: string, { projectId, limit, ...scope }: SpanAttributeKeysParams & { limit: number }): NativeQuery {
  const { conditions, values, nextIdx } = buildSpanConditions(scope, 1);
  const sampleIdx = nextIdx;
  values.push(SPAN_ATTRIBUTE_KEYS_SAMPLE);
  const branches = [...new Set(asList(projectId))].map((project) => {
    values.push(project);
    return `(SELECT attributes, resource_attributes, time FROM ${schema}.spans` +
      ` WHERE project_id = $${values.length} AND ${conditions.join(' AND ')} ORDER BY time DESC LIMIT $${sampleIdx})`;
  });
  values.push(limit);
  const object = (expr: string): string => `CASE WHEN jsonb_typeof(${expr}) = 'object' THEN ${expr} ELSE '{}'::jsonb END`;
  return {
    query:
      'WITH sample AS (SELECT attributes, resource_attributes, row_number() OVER () AS rid FROM (' +
      `SELECT * FROM (${branches.join(' UNION ALL ')}) u ORDER BY time DESC LIMIT $${sampleIdx}) newest)` +
      ' SELECT d.source, k.key, COUNT(DISTINCT r.rid)::bigint AS n FROM sample r' +
      " CROSS JOIN LATERAL (VALUES ('span', r.attributes), ('resource', r.resource_attributes)) d(source, doc)" +
      ` CROSS JOIN LATERAL jsonb_each(${object('d.doc')}) t` +
      " CROSS JOIN LATERAL (SELECT t.key AS key WHERE jsonb_typeof(t.value) <> 'object'" +
      ` UNION ALL SELECT t.key || '.' || c.key FROM jsonb_each(${object('t.value')}) c) k` +
      ` GROUP BY d.source, k.key ORDER BY n DESC, k.key COLLATE "C" ASC, (d.source = 'resource') ASC LIMIT $${values.length}`,
    parameters: values,
  };
}

export interface SpanAggregateRow {
  [group: `g${number}`]: string | null;
  /** Weighted counts, float8. */
  cnt: number | string;
  error_count: number | string;
  stored: number | string;
  estimated: boolean;
  avg_ms: number | string;
  sum_ms: number | string;
  /** float8[] of p50, p95, p99; absent when spanAggregateSql left them out. */
  p?: (number | string)[];
}

function rowGroupValues(row: { [group: `g${number}`]: unknown }, dimCount: number): Array<string | null> {
  return Array.from({ length: dimCount }, (_, i) => {
    const v = row[`g${i}`];
    return v === null || v === undefined ? null : String(v);
  });
}

/** spanAggregateSql rows to the contract shape (percentiles 0 until withSpanPercentiles when the rows have none). */
export function assembleSpanAggregate(
  rows: SpanAggregateRow[],
  totalRows: { n: number | string }[] | null,
  dimCount: number,
  percentiles: SpanAggregateResult['percentiles'] = 'exact',
): SpanAggregateResult {
  const groups: SpanAggregateGroup[] = rows.map((row) => ({
    values: rowGroupValues(row, dimCount),
    count: Number(row.cnt),
    errorCount: Number(row.error_count),
    stored: Number(row.stored),
    estimated: row.estimated,
    avgMs: Number(row.avg_ms),
    p50Ms: Number(row.p?.[0] ?? 0),
    p95Ms: Number(row.p?.[1] ?? 0),
    p99Ms: Number(row.p?.[2] ?? 0),
    sumMs: Number(row.sum_ms),
  }));
  const totalGroups = totalRows ? Number(totalRows[0]?.n ?? 0) : groups.length;
  return { groups, totalGroups, percentiles, estimated: groups.some((g) => g.estimated) };
}

/** `groups` with the percentiles of the spanAggregatePercentilesSql rows, matched by group values. */
export function withSpanPercentiles(groups: SpanAggregateGroup[], rows: Array<Record<string, unknown>>, dimCount: number): SpanAggregateGroup[] {
  const byKey = new Map(rows.map((row) => [JSON.stringify(rowGroupValues(row, dimCount)), row.p as (number | string)[]]));
  return groups.map((g) => {
    const p = byKey.get(JSON.stringify(g.values));
    return p ? { ...g, p50Ms: Number(p[0]), p95Ms: Number(p[1]), p99Ms: Number(p[2]) } : g;
  });
}

/** Span sort keys to SQL; text columns sort in byte order (S6). */
const SPAN_SORT_SQL: Record<string, string> = {
  start_time: 'start_time',
  end_time: 'end_time',
  duration: 'duration_ms',
  duration_ms: 'duration_ms',
  service_name: 'service_name COLLATE "C"',
  operation_name: 'operation_name COLLATE "C"',
};

/** `ORDER BY` of querySpans: default `start_time ASC`, unknown keys fall back to it, tie-break `span_id ASC`. */
export function spanOrderSql(params: Pick<SpanQueryParams, 'sortBy' | 'sortOrder'>): string {
  const key = params.sortBy !== undefined && Object.hasOwn(SPAN_SORT_SQL, params.sortBy) ? SPAN_SORT_SQL[params.sortBy] : 'start_time';
  const order = String(params.sortOrder ?? '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  return `ORDER BY ${key} ${order}, span_id ASC`;
}

/** The span-match block applies when an operation, a span service or at least one attribute filter is set. */
export function isTraceSpanMatchActive(params: Pick<TraceQueryParams, 'operation' | 'spanServiceName' | 'attributeFilters'>): boolean {
  return params.operation !== undefined || (params.spanServiceName?.length ?? 0) > 0 || (params.attributeFilters?.length ?? 0) > 0;
}

/**
 * The span-match block of queryTraces (S12, F3 contract, Wave D ruling C3):
 * active when `operation` or `attributeFilters` is set, it keeps traces
 * with one span starting inside [from, to] that matches the operation and
 * every attribute filter together (conformance TQ12, TQ13). `serviceName`
 * stays a trace-level filter (conformance TQ08, TQ10, TQ11). Inactive
 * block: `condition` is null.
 */
export function traceSpanMatchSql(
  params: Pick<TraceQueryParams, 'from' | 'to' | 'operation' | 'spanServiceName' | 'attributeFilters'>,
  startIdx: number,
  schema: string,
): { condition: string | null; values: unknown[]; nextIdx: number } {
  if (!isTraceSpanMatchActive(params)) return { condition: null, values: [], nextIdx: startIdx };

  const out: SqlConditions = { conditions: [], values: [], nextIdx: startIdx };
  out.conditions.push('s.project_id = traces.project_id', 's.trace_id = traces.trace_id');
  out.values.push(params.from);
  out.conditions.push(`s.time >= $${out.nextIdx++}`);
  out.values.push(params.to);
  out.conditions.push(`s.time <= $${out.nextIdx++}`);
  if (params.operation !== undefined) {
    out.values.push(params.operation);
    out.conditions.push(`s.operation_name = $${out.nextIdx++}`);
  }
  if (params.spanServiceName?.length) {
    out.values.push(asList(params.spanServiceName));
    out.conditions.push(`s.service_name = ANY($${out.nextIdx++})`);
  }
  pushAttributeFilters(out, params.attributeFilters, 's.');
  return {
    condition: `EXISTS (SELECT 1 FROM ${schema}.spans s WHERE ${out.conditions.join(' AND ')})`,
    values: out.values,
    nextIdx: out.nextIdx,
  };
}

/**
 * getSpanTimeseries over spans starting inside `[from, to]` of the projects,
 * with the optional service, kinds and attribute filters (the querySpans
 * predicates). `bucketSeconds` buckets start at multiples of it since the
 * Unix epoch (`bucket_s`, time_bucket would align some sizes to its own
 * origin instead); otherwise `bucket` goes through `date_trunc` (`bucket`).
 * `groupByService` adds `service_name` to the select, the grouping and the
 * order (byte order, `COLLATE "C"`). Expects params validated by
 * normalizeSpanTimeseriesParams; every value is bound, the trunc unit comes
 * from the validated union.
 */
export function spanTimeseriesSql(schema: string, params: SpanTimeseriesParams, totals?: SpanTotalsPlan): NativeQuery {
  const out: SqlConditions = { conditions: [], values: [], nextIdx: 1 };
  const bind = (value: unknown): string => {
    out.values.push(value);
    return `$${out.nextIdx++}`;
  };
  out.conditions.push(`project_id = ANY(${bind(params.projectIds)})`);
  out.conditions.push(`start_time >= ${bind(params.from)}`);
  out.conditions.push(`start_time <= ${bind(params.to)}`);
  if (Array.isArray(params.serviceName)) out.conditions.push(`service_name = ANY(${bind(params.serviceName)})`);
  else if (params.serviceName) out.conditions.push(`service_name = ${bind(params.serviceName)}`);
  if (params.kinds) out.conditions.push(`kind = ANY(${bind(params.kinds)})`);
  pushAttributeFilters(out, params.attributeFilters, '');

  let bucket: { as: string; sql: string };
  if (params.bucketSeconds !== undefined) {
    const size = bind(params.bucketSeconds);
    bucket = { as: 'bucket_s', sql: bucketSql('start_time', size, totals) };
  } else {
    bucket = { as: 'bucket', sql: `date_trunc('${params.bucket === 'day' ? 'day' : 'hour'}', start_time)` };
  }
  const service = params.groupByService ? [{ as: 'service_name', sql: 'service_name' }] : [];
  const { from, m, dims } = rankedSpanRows(schema, totals, bind, [bucket, ...service], out.conditions);
  const query =
    `SELECT ${dims.join(', ')}, ${m.count} AS span_count,` +
    ` ${m.errors} AS error_count, ${m.estimated} AS estimated,` +
    ` ${m.percentile(0.5)} AS p50, ${m.percentile(0.95)} AS p95, ${m.percentile(0.99)} AS p99` +
    ` FROM ${from}` +
    (params.groupByService ? ' GROUP BY 1, service_name ORDER BY 1 ASC, service_name COLLATE "C" ASC' : ' GROUP BY 1 ORDER BY 1 ASC');
  return { query, parameters: out.values };
}

/**
 * WHERE conditions of queryTraces and getTraceFacets over `${schema}.traces`
 * (count, page and every facet share them), bound from `startIdx`: time
 * range, organization, project, trace-level service, root service, root
 * operation, error, durations and the span-match block. Every value is a
 * bound parameter.
 */
export function buildTraceConditions(params: TraceQueryParams, startIdx: number, schema: string): SqlConditions {
  const out: SqlConditions = { conditions: [], values: [], nextIdx: startIdx };
  const bind = (value: unknown): string => {
    out.values.push(value);
    return `$${out.nextIdx++}`;
  };
  out.conditions.push(`start_time >= ${bind(params.from)}`, `start_time <= ${bind(params.to)}`);
  if (params.organizationId) out.conditions.push(`organization_id = ANY(${bind(asList(params.organizationId))})`);
  if (params.projectId) {
    // With = ANY the planner cannot read idx_traces_project_time in order, so
    // the newest page of one project would sort the whole range.
    const projects = asList(params.projectId);
    out.conditions.push(projects.length === 1 ? `project_id = ${bind(projects[0])}` : `project_id = ANY(${bind(projects)})`);
  }
  if (params.serviceName) out.conditions.push(`service_name = ANY(${bind(asList(params.serviceName))})`);
  if (params.rootServiceName) out.conditions.push(`${TRACE_ROOT_SERVICE_SQL} = ANY(${bind(asList(params.rootServiceName))})`);
  if (params.operationExact !== undefined) out.conditions.push(`root_operation_name = ${bind(params.operationExact)}`);
  if (params.error !== undefined) out.conditions.push(`error = ${bind(params.error)}`);
  if (params.minDurationMs !== undefined) out.conditions.push(`duration_ms >= ${bind(params.minDurationMs)}`);
  if (params.maxDurationMs !== undefined) out.conditions.push(`duration_ms <= ${bind(params.maxDurationMs)}`);
  for (const c of params.durationComparisons ?? []) out.conditions.push(`duration_ms::float8 ${SQL_OPERATORS[c.op]} ${bind(c.value)}::float8`);
  for (const c of params.spanCountComparisons ?? []) out.conditions.push(`span_count::float8 ${SQL_OPERATORS[c.op]} ${bind(c.value)}::float8`);
  const spanMatch = traceSpanMatchSql(params, out.nextIdx, schema);
  if (spanMatch.condition) {
    out.conditions.push(spanMatch.condition);
    out.values.push(...spanMatch.values);
    out.nextIdx = spanMatch.nextIdx;
  }
  return out;
}

/**
 * getTraceVolume over the traces matching `params` (buildTraceConditions):
 * `bucket_s` is the bucket start in epoch seconds, a multiple of
 * `bucketSeconds` (the half-open interval `[bucket_s, bucket_s + size)`),
 * `n` the traces and `e` those with `error` true; ascending. Expects params
 * validated by normalizeTraceVolumeParams; every value is bound.
 */
export function traceVolumeSql(schema: string, params: TraceVolumeParams, totals?: TraceTotalsPlan): NativeQuery {
  const { from, values, count, errors } = traceSource(schema, params, totals);
  const size = `$${values.push(params.bucketSeconds)}`;
  // In float8: the numeric of extract takes most of the time of this query, and whole seconds are exact in both.
  return {
    query: `SELECT ${bucketStartSql('start_time', size)} AS bucket_s, ${count} AS n, ${errors} AS e ${from} GROUP BY 1 ORDER BY 1 ASC`,
    parameters: values,
  };
}

/** getTraceStats: one row of totals over the traces matching buildTraceConditions, in one read; NULL average, sum and maximum when none does. */
export function traceStatsSql(schema: string, params: TraceStatsParams, totals?: TraceTotalsPlan): NativeQuery {
  const { from, values, count, errors, spans, avgMs, maxMs } = traceSource(schema, params, totals);
  return {
    query: `SELECT ${count} AS total, ${errors} AS errors, ${spans} AS spans, ${avgMs} AS avg_ms, ${maxMs} AS max_ms ${from}`,
    parameters: values,
  };
}

/** The number of traces matching `params`, as `count`. */
export function traceCountSql(schema: string, params: TraceQueryParams, totals?: TraceTotalsPlan): NativeQuery {
  const { from, values, count } = traceSource(schema, params, totals);
  return { query: `SELECT ${count} AS count ${from}`, parameters: values };
}

/**
 * FROM and WHERE of a read over the traces matching `params`, and its
 * measures: from the traces, or from the totals of a plan. `operations` when
 * the read groups by root operation.
 */
function traceSource(schema: string, params: TraceQueryParams, totals: TraceTotalsPlan | undefined, operations = false) {
  const { conditions, values } = buildTraceConditions(params, 1, schema);
  const where = ` WHERE ${conditions.join(' AND ')}`;
  if (!totals) {
    return {
      from: `FROM ${schema}.traces${where}`,
      values,
      count: 'COUNT(*)::bigint',
      errors: '(COUNT(*) FILTER (WHERE error))::bigint',
      spans: 'SUM(span_count)::bigint',
      avgMs: 'AVG(duration_ms)::float8',
      maxMs: 'MAX(duration_ms)',
    };
  }
  const relation = traceTotalsRelation(schema, totals, (v) => `$${values.push(v)}`, operations || params.operationExact !== undefined);
  return {
    from: `FROM ${relation}${where}`,
    values,
    count: 'COALESCE(SUM(n), 0)::bigint',
    errors: 'COALESCE(SUM(n) FILTER (WHERE error), 0)::bigint',
    spans: 'SUM(spans)::bigint',
    avgMs: '(SUM(ms) / SUM(n))::float8',
    maxMs: 'MAX(max_ms)',
  };
}

export type TraceFacetKind = 'status' | 'services' | 'operations';

/**
 * One grouped read of getTraceFacets over the traces matching `params`
 * (the caller drops the facet's own filter first). Status groups by
 * `error`; services by the root service and operations by the root
 * operation, empty and null values left out, count desc then byte order
 * (`COLLATE "C"`), cut to `limit`.
 */
export function traceFacetSql(schema: string, params: TraceQueryParams, facet: TraceFacetKind, limit: number, totals?: TraceTotalsPlan): NativeQuery {
  const { from, values, count } = traceSource(schema, params, totals, facet === 'operations');
  if (facet === 'status') return { query: `SELECT error AS value, ${count} AS n ${from} GROUP BY error`, parameters: values };
  const expr = facet === 'services' ? TRACE_ROOT_SERVICE_SQL : 'root_operation_name';
  return {
    query:
      `SELECT ${expr} AS value, ${count} AS n ${from} AND ${expr} <> '' ` +
      `GROUP BY ${expr} ORDER BY n DESC, ${expr} COLLATE "C" ASC LIMIT $${values.push(limit)}`,
    parameters: values,
  };
}

/** `ORDER BY` of queryTraces: `start_time` (default) or `duration`, default `DESC`, tie-break `trace_id ASC`. */
export function traceOrderSql(params: Pick<TraceQueryParams, 'sortBy' | 'sortOrder'>): string {
  const key = params.sortBy === 'duration' ? 'duration_ms' : 'start_time';
  const order = String(params.sortOrder ?? '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  return `ORDER BY ${key} ${order}, trace_id ASC`;
}

// ----------------------------------------------------------------------------
// Entry spans: operation stats and latency histogram (S10, S11, F3 contract)
// ----------------------------------------------------------------------------
// Entry spans are the spans of the project (and service) in the window whose
// kind is in `kinds` (default SERVER and CONSUMER). With `kinds` omitted and
// no such span in that scope, the root spans of the same scope are used
// instead; explicit kinds never fall back. The latency histogram decides the
// population on the project and service scope first and only then filters
// by operation.

/** `kinds` mode selects entry kinds, `root` mode selects root spans, `all` every span (`kinds: 'all'`). */
export type EntryMode = 'kinds' | 'root' | 'all';

interface EntryScope {
  projectId: string | string[];
  service?: string;
  from: Date;
  to: Date;
  kinds?: SpanKind[] | 'all';
  operationExact?: string;
}

/** The entry kinds of a call: `kinds` when given, else DEFAULT_OPERATION_KINDS. */
export function entryKinds(kinds: SpanKind[] | 'all' | undefined): SpanKind[] {
  return Array.isArray(kinds) ? [...kinds] : [...DEFAULT_OPERATION_KINDS];
}

/**
 * `<column> = $n` for one project, `<column> = ANY($n)` for a list: a single
 * project reads exactly as before lists.
 */
function projectSql(column: string, projectId: string | string[], bind: (value: unknown) => string): string {
  return Array.isArray(projectId) ? `${column} = ANY(${bind([...projectId])})` : `${column} = ${bind(projectId)}`;
}

/** Scope plus selection conditions shared by the entry span queries, bound from $1. */
function entryConditions(p: EntryScope, mode: EntryMode, operation: string | undefined, totals: SpanTotalsPlan | undefined): SqlConditions {
  const out: SqlConditions = { conditions: [], values: [], nextIdx: 1 };
  const bind = (value: unknown): string => {
    out.values.push(value);
    return `$${out.nextIdx++}`;
  };
  out.conditions.push(projectSql('project_id', p.projectId, bind), `time >= ${bind(p.from)}`, `time <= ${bind(p.to)}`);
  if (p.service !== undefined) out.conditions.push(`service_name = ${bind(p.service)}`);
  if (mode === 'kinds') out.conditions.push(`kind = ANY(${bind(entryKinds(p.kinds))})`);
  else if (mode === 'root') out.conditions.push(totals ? 'root' : ROOT_SPAN_SQL);
  if (operation !== undefined) out.conditions.push(`operation_name = ${bind(operation)}`);
  return out;
}

/** Whether the scope has one span of the entry kinds (`LIMIT 1` probe). */
export function entryProbeSql(schema: string, p: EntryScope, totals?: SpanTotalsPlan): NativeQuery {
  const { conditions, values } = entryConditions(p, 'kinds', undefined, totals);
  const { from } = spanRows(schema, totals, (value) => `$${values.push(value)}`, false);
  return { query: `SELECT 1 FROM ${from} WHERE ${conditions.join(' AND ')} LIMIT 1`, parameters: values };
}

/**
 * Per (service, operation) stats of the selected spans: weighted count,
 * errors and average, exact `percentile_cont` percentiles of the stored spans, ordered by count desc, then service and
 * operation in byte order (S6), cut to `limit`.
 */
export function operationStatsSql(schema: string, p: EntryScope & { limit: number }, mode: EntryMode, totals?: SpanTotalsPlan): NativeQuery {
  const { conditions, values } = entryConditions(p, mode, p.operationExact, totals);
  const bind = (value: unknown): string => `$${values.push(value)}`;
  const limit = bind(p.limit);
  const group = ['service_name', 'operation_name'].map((c) => ({ as: c, sql: c }));
  const { from, m, dims } = rankedSpanRows(schema, totals, bind, group, conditions);
  const query =
    `SELECT ${dims.join(', ')}, ${m.count} AS cnt, ` +
    `${m.errors} AS error_count, ${m.estimated} AS estimated, ` +
    `${m.avgMs} AS avg_ms, ` +
    `${m.percentiles} AS p ` +
    `FROM ${from} ` +
    `GROUP BY service_name, operation_name ` +
    `ORDER BY cnt DESC, service_name COLLATE "C" ASC, operation_name COLLATE "C" ASC LIMIT ${limit}`;
  return { query, parameters: values };
}

/**
 * Weighted span counts per latency bucket index of the selected spans (and
 * operation). Buckets are upper-inclusive (`bounds[i-1] < d <= bounds[i]`),
 * so the index is the number of bounds below the duration. `width_bucket`
 * counts thresholds at or below its operand, hence the negation: the
 * number of bounds `>= d` is `width_bucket(-d, negated bounds ascending)`,
 * and the index is the bound count minus that.
 */
export function latencyHistogramSql(
  schema: string,
  p: EntryScope & { operation?: string },
  mode: EntryMode,
  totals?: SpanTotalsPlan,
): NativeQuery {
  const { conditions, values } = entryConditions(p, mode, p.operation, totals);
  const { from, m, lb } = spanRows(schema, totals, (value) => `$${values.push(value)}`, p.operation !== undefined);
  const query =
    `SELECT ${lb()} AS idx, ` +
    `${m.count} AS n, ${m.estimated} AS estimated FROM ${from} WHERE ${conditions.join(' AND ')} GROUP BY 1`;
  return { query, parameters: values };
}

export interface OperationStatRow {
  service_name: string;
  operation_name: string;
  /** Weighted counts, float8. */
  cnt: number | string;
  error_count: number | string;
  estimated?: boolean;
  avg_ms: number | string;
  /** float8[] of p50, p95, p99. */
  p: (number | string)[];
}

export function operationStatRows(rows: OperationStatRow[]): OperationStat[] {
  return rows.map((row) => ({
    service: row.service_name,
    operation: row.operation_name,
    count: Number(row.cnt),
    errorCount: Number(row.error_count),
    avgMs: Number(row.avg_ms),
    p50Ms: Number(row.p[0]),
    p95Ms: Number(row.p[1]),
    p99Ms: Number(row.p[2]),
    ...(row.estimated ? { estimated: true as const } : {}),
  }));
}

/** `bounds.length + 1` counts from `(idx, n)` rows. */
export function latencyCounts(rows: { idx: number | string; n: number | string }[]): number[] {
  const counts = Array.from({ length: LATENCY_HISTOGRAM_BOUNDS_MS.length + 1 }, () => 0);
  for (const row of rows) counts[Number(row.idx)] += Number(row.n);
  return counts;
}

// ----------------------------------------------------------------------------
// Service map: health and dependencies
// ----------------------------------------------------------------------------

/** ` AND <column> >= $n` and ` AND <column> <= $n` for the ends of an optional range. */
function optionalRangeSql(column: string, from: Date | undefined, to: Date | undefined, values: unknown[]): string {
  return (from ? ` AND ${column} >= $${values.push(from)}` : '') + (to ? ` AND ${column} <= $${values.push(to)}` : '');
}

/**
 * Per service weighted calls, errors and average over the spans started in
 * the range, with the p95 of the stored spans (percentile_cont over the
 * window, not a maximum of per-bucket percentiles).
 */
export function serviceHealthSql(schema: string, projectId: string | string[], from?: Date, to?: Date, totals?: SpanTotalsPlan): NativeQuery {
  const values: unknown[] = [];
  const project = projectSql('project_id', projectId, (value) => `$${values.push(value)}`);
  const range = optionalRangeSql('time', from, to, values);
  const rows = rankedSpanRows(
    schema,
    totals,
    (value) => `$${values.push(value)}`,
    [{ as: 'service_name', sql: 'service_name' }],
    [`${project}${range}`],
  );
  const { m } = rows;
  return {
    query:
      `SELECT service_name, ${m.count} AS total_calls, ${m.errors} AS total_errors,` +
      ` ${m.avgMs} AS avg_latency_ms, ${m.estimated} AS estimated,` +
      ` ${m.percentile(0.95)} AS p95_latency_ms` +
      ` FROM ${rows.from} GROUP BY service_name`,
    parameters: values,
  };
}

/**
 * Calls between services: spans started in the range whose parent, in the same
 * trace and project, is of another service, by the weight of the called span.
 * With a list of projects the parent may be in any project of the list.
 * Parents are read from PARENT_MARGIN_MS around the range, so the cost follows
 * the range: a call from a parent that started earlier is not drawn.
 */
export function serviceDependenciesSql(schema: string, projectId: string | string[], from?: Date, to?: Date): NativeQuery {
  const values: unknown[] = [Array.isArray(projectId) ? [...projectId] : projectId];
  const range = optionalRangeSql('child.time', from, to, values);
  const around = parentRange(from, to);
  const parents = optionalRangeSql('parent.time', around.from, around.to, values);
  const weight = 'COALESCE(child.sample_weight, 1)';
  const scope = Array.isArray(projectId)
    ? { join: '', where: 'child.project_id = ANY($1) AND parent.project_id = ANY($1)' }
    : { join: ' AND parent.project_id = child.project_id', where: 'child.project_id = $1' };
  return {
    query:
      'SELECT parent.service_name AS source_service, child.service_name AS target_service,' +
      ` SUM(${weight}) AS call_count, MAX(${weight}) > 1 AS estimated` +
      ` FROM ${schema}.spans child INNER JOIN ${schema}.spans parent` +
      ` ON child.parent_span_id = parent.span_id AND child.trace_id = parent.trace_id${scope.join}` +
      ` WHERE ${scope.where} AND child.service_name <> parent.service_name${range}${parents}` +
      ' GROUP BY parent.service_name, child.service_name',
    parameters: values,
  };
}
