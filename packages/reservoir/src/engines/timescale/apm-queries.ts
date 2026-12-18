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

export interface SqlConditions {
  conditions: string[];
  values: unknown[];
  nextIdx: number;
}

const RESOURCE_PREFIX = 'resource.';

/** The sample weight of a span row: how many spans it stands for, 1 when stored without one. */
export const SAMPLE_WEIGHT_SQL = 'COALESCE(sample_weight, 1)';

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
function weightedSql(w: string) {
  const count = `SUM(${w})`;
  const sumMs = `SUM(${w} * duration_ms)`;
  return {
    count,
    errors: `COALESCE(SUM(${w}) FILTER (WHERE status_code = 'ERROR'), 0)`,
    sumMs,
    avgMs: `${sumMs} / ${count}`,
    estimated: `MAX(${w}) > 1`,
  };
}

/** Over the rows of `spans` itself. */
const ROW_WEIGHTED = weightedSql(SAMPLE_WEIGHT_SQL);
/** Over the rows of spanGroupSource, which carry the weight as `w`. */
const GROUP_WEIGHTED = weightedSql('w');

/** Order key expressions of the top groups query (full aggregates: ORDER BY cannot use output aliases in expressions). */
const SPAN_AGGREGATE_ORDER_SQL: Record<SpanAggregateOrderBy, string> = {
  count: GROUP_WEIGHTED.count,
  errorCount: GROUP_WEIGHTED.errors,
  errorRate: `${GROUP_WEIGHTED.errors} / ${GROUP_WEIGHTED.count}`,
  avgMs: GROUP_WEIGHTED.avgMs,
  p50Ms: 'percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)',
  p95Ms: 'percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)',
  p99Ms: 'percentile_cont(0.99) WITHIN GROUP (ORDER BY duration_ms)',
  sumMs: GROUP_WEIGHTED.sumMs,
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
 * through bindJsonKey after the span conditions.
 */
function spanGroupSource(schema: string, params: SpanAggregateScope): { sql: string; values: unknown[]; nextIdx: number; dims: string[] } {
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
  const sql =
    `SELECT ${[...selects, 'time', 'status_code', 'duration_ms', `${SAMPLE_WEIGHT_SQL} AS w`].join(', ')} FROM ${schema}.spans WHERE ${conditions.join(' AND ')}`;
  return { sql, values, nextIdx: idx, dims };
}

const PERCENTILES_SQL = 'percentile_cont(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY duration_ms) AS p';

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
): { top: NativeQuery; total: NativeQuery | null; percentilesIncluded: boolean } {
  const source = spanGroupSource(schema, params);
  const percentilesIncluded = source.dims.length === 0 || isPercentileOrder(params.orderBy);
  const values = [...source.values];
  const bind = (value: unknown): string => `$${values.push(value)}`;
  const where = params.onlyGroups ? spanGroupsWhere(source.dims, params.onlyGroups, bind) : '';
  const groupBy = source.dims.length > 0 ? ` GROUP BY ${source.dims.join(', ')}` : '';
  // Without dimensions the HAVING drops the one row of no span at all.
  const having = params.minStored !== undefined ? ` HAVING COUNT(*) >= ${bind(params.minStored)}::bigint` : '';
  const limitIdx = values.length + 1;
  const order = [
    `${SPAN_AGGREGATE_ORDER_SQL[params.orderBy]} ${params.orderDirection === 'asc' ? 'ASC' : 'DESC'}`,
    ...source.dims.map((d) => `${d} COLLATE "C" ASC NULLS LAST`),
  ].join(', ');
  const top: NativeQuery = {
    query:
      `SELECT ${[...source.dims, ''].join(', ')}${GROUP_WEIGHTED.count} AS cnt, ${GROUP_WEIGHTED.errors} AS error_count,` +
      ` COUNT(*)::bigint AS stored, ${GROUP_WEIGHTED.estimated} AS estimated,` +
      ` ${GROUP_WEIGHTED.avgMs} AS avg_ms, ${GROUP_WEIGHTED.sumMs} AS sum_ms${percentilesIncluded ? `, ${PERCENTILES_SQL}` : ''}` +
      ` FROM (${source.sql}) s${where}${groupBy}${having || ' HAVING COUNT(*) > 0'} ORDER BY ${order} LIMIT $${limitIdx}`,
    parameters: [...values, params.limit],
  };
  if (source.dims.length === 0) return { top, total: null, percentilesIncluded };
  const total: NativeQuery = {
    query:
      `SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM (${source.sql}) s${where}${groupBy}${having} LIMIT $${limitIdx}) t`,
    parameters: [...values, SPAN_AGGREGATE_TOTAL_GROUPS_CAP],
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
export function spanAggregatePercentilesSql(schema: string, params: SpanAggregateScope, groups: Array<Array<string | null>>): NativeQuery {
  const source = spanGroupSource(schema, params);
  const values = [...source.values];
  const where = spanGroupsWhere(source.dims, groups, (value) => `$${values.push(value)}`);
  return {
    query: `SELECT ${source.dims.join(', ')}, ${PERCENTILES_SQL} FROM (${source.sql}) s${where} GROUP BY ${source.dims.join(', ')}`,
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
): NativeQuery {
  const source = spanGroupSource(schema, params);
  const values = [...source.values];
  const bind = (value: unknown): string => `$${values.push(value)}`;
  const where = spanGroupsWhere(source.dims, groups, bind);
  const size = bind(params.bucketSeconds);
  return {
    query:
      `SELECT ${[...source.dims, ''].join(', ')}(floor(extract(epoch FROM time) / ${size}) * ${size})::bigint AS bucket_s,` +
      ` ${GROUP_WEIGHTED.count} AS cnt, ${GROUP_WEIGHTED.errors} AS error_count, COUNT(*)::bigint AS stored,` +
      ` ${GROUP_WEIGHTED.avgMs} AS avg_ms,` +
      ' percentile_cont(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY duration_ms) AS p' +
      ` FROM (${source.sql}) s${where} GROUP BY ${[...source.dims, 'bucket_s'].join(', ')} ORDER BY bucket_s ASC`,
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
export function spanHeatmapSql(schema: string, params: SpanFilterParams & { bucketSeconds: number }): NativeQuery {
  const { conditions, values, nextIdx } = buildSpanConditions(params, 1);
  const size = `$${nextIdx}`;
  const bounds = `$${nextIdx + 1}`;
  return {
    query:
      `SELECT (floor(extract(epoch FROM time) / ${size}) * ${size})::bigint AS bucket_s,` +
      ` ${LATENCY_HISTOGRAM_BOUNDS_MS.length} - width_bucket((-duration_ms)::float8, ${bounds}::float8[]) AS idx,` +
      ` ${ROW_WEIGHTED.count} AS n, ${ROW_WEIGHTED.errors} AS e, ${ROW_WEIGHTED.estimated} AS estimated` +
      ` FROM ${schema}.spans WHERE ${conditions.join(' AND ')} GROUP BY 1, 2 ORDER BY 1 ASC, 2 ASC`,
    parameters: [...values, params.bucketSeconds, [...NEGATED_LATENCY_BOUNDS]],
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

/** spanAggregateSql rows to the contract shape (percentiles are exact; 0 until withSpanPercentiles when the rows have none). */
export function assembleSpanAggregate(rows: SpanAggregateRow[], totalRows: { n: number | string }[] | null, dimCount: number): SpanAggregateResult {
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
  return { groups, totalGroups, percentiles: 'exact', estimated: groups.some((g) => g.estimated) };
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

/**
 * The span-match block of queryTraces (S12, F3 contract, Wave D ruling C3):
 * active when `operation` or `attributeFilters` is set, it keeps traces
 * with one span starting inside [from, to] that matches the operation and
 * every attribute filter together (conformance TQ12, TQ13). `serviceName`
 * stays a trace-level filter (conformance TQ08, TQ10, TQ11). Inactive
 * block: `condition` is null.
 */
export function traceSpanMatchSql(
  params: Pick<TraceQueryParams, 'from' | 'to' | 'operation' | 'attributeFilters'>,
  startIdx: number,
  schema: string,
): { condition: string | null; values: unknown[]; nextIdx: number } {
  const hasFilters = (params.attributeFilters?.length ?? 0) > 0;
  if (params.operation === undefined && !hasFilters) return { condition: null, values: [], nextIdx: startIdx };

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
export function spanTimeseriesSql(schema: string, params: SpanTimeseriesParams): NativeQuery {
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

  let bucketSelect: string;
  if (params.bucketSeconds !== undefined) {
    const size = bind(params.bucketSeconds);
    bucketSelect = `(floor(extract(epoch FROM start_time) / ${size}) * ${size})::bigint AS bucket_s`;
  } else {
    bucketSelect = `date_trunc('${params.bucket === 'day' ? 'day' : 'hour'}', start_time) AS bucket`;
  }
  const query =
    `SELECT ${bucketSelect},${params.groupByService ? ' service_name,' : ''} ${ROW_WEIGHTED.count} AS span_count,` +
    ` ${ROW_WEIGHTED.errors} AS error_count, ${ROW_WEIGHTED.estimated} AS estimated,` +
    ' percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50,' +
    ' percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95,' +
    ' percentile_cont(0.99) WITHIN GROUP (ORDER BY duration_ms) AS p99' +
    ` FROM ${schema}.spans WHERE ${out.conditions.join(' AND ')}` +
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
  projectId: string;
  service?: string;
  from: Date;
  to: Date;
  kinds?: SpanKind[] | 'all';
  operationExact?: string;
}

const ROOT_SPAN_SQL = "(parent_span_id IS NULL OR parent_span_id = '')";

/** Latency thresholds for the upper-inclusive buckets, see latencyHistogramSql. */
const NEGATED_LATENCY_BOUNDS: readonly number[] = Object.freeze([...LATENCY_HISTOGRAM_BOUNDS_MS].reverse().map((b) => -b));

/** The entry kinds of a call: `kinds` when given, else DEFAULT_OPERATION_KINDS. */
export function entryKinds(kinds: SpanKind[] | 'all' | undefined): SpanKind[] {
  return Array.isArray(kinds) ? [...kinds] : [...DEFAULT_OPERATION_KINDS];
}

/** Scope plus selection conditions shared by the entry span queries, bound from $1. */
function entryConditions(p: EntryScope, mode: EntryMode, operation?: string): SqlConditions {
  const out: SqlConditions = { conditions: [], values: [], nextIdx: 1 };
  const bind = (value: unknown): string => {
    out.values.push(value);
    return `$${out.nextIdx++}`;
  };
  out.conditions.push(`project_id = ${bind(p.projectId)}`, `time >= ${bind(p.from)}`, `time <= ${bind(p.to)}`);
  if (p.service !== undefined) out.conditions.push(`service_name = ${bind(p.service)}`);
  if (mode === 'kinds') out.conditions.push(`kind = ANY(${bind(entryKinds(p.kinds))})`);
  else if (mode === 'root') out.conditions.push(ROOT_SPAN_SQL);
  if (operation !== undefined) out.conditions.push(`operation_name = ${bind(operation)}`);
  return out;
}

/** Whether the scope has one span of the entry kinds (`LIMIT 1` probe). */
export function entryProbeSql(schema: string, p: EntryScope): NativeQuery {
  const { conditions, values } = entryConditions(p, 'kinds');
  return { query: `SELECT 1 FROM ${schema}.spans WHERE ${conditions.join(' AND ')} LIMIT 1`, parameters: values };
}

/**
 * Per (service, operation) stats of the selected spans: weighted count,
 * errors and average, exact `percentile_cont` percentiles of the stored spans, ordered by count desc, then service and
 * operation in byte order (S6), cut to `limit`.
 */
export function operationStatsSql(schema: string, p: EntryScope & { limit: number }, mode: EntryMode): NativeQuery {
  const { conditions, values, nextIdx } = entryConditions(p, mode, p.operationExact);
  values.push(p.limit);
  const query =
    `SELECT service_name, operation_name, ${ROW_WEIGHTED.count} AS cnt, ` +
    `${ROW_WEIGHTED.errors} AS error_count, ${ROW_WEIGHTED.estimated} AS estimated, ` +
    `${ROW_WEIGHTED.avgMs} AS avg_ms, ` +
    `percentile_cont(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY duration_ms) AS p ` +
    `FROM ${schema}.spans WHERE ${conditions.join(' AND ')} ` +
    `GROUP BY service_name, operation_name ` +
    `ORDER BY cnt DESC, service_name COLLATE "C" ASC, operation_name COLLATE "C" ASC LIMIT $${nextIdx}`;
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
export function latencyHistogramSql(schema: string, p: EntryScope & { operation?: string }, mode: EntryMode): NativeQuery {
  const { conditions, values, nextIdx } = entryConditions(p, mode, p.operation);
  values.push([...NEGATED_LATENCY_BOUNDS]);
  const query =
    `SELECT ${LATENCY_HISTOGRAM_BOUNDS_MS.length} - width_bucket((-duration_ms)::float8, $${nextIdx}::float8[]) AS idx, ` +
    `${ROW_WEIGHTED.count} AS n, ${ROW_WEIGHTED.estimated} AS estimated FROM ${schema}.spans WHERE ${conditions.join(' AND ')} GROUP BY 1`;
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
export function serviceHealthSql(schema: string, projectId: string, from?: Date, to?: Date): NativeQuery {
  const values: unknown[] = [projectId];
  const range = optionalRangeSql('time', from, to, values);
  return {
    query:
      `SELECT service_name, ${ROW_WEIGHTED.count} AS total_calls, ${ROW_WEIGHTED.errors} AS total_errors,` +
      ` ${ROW_WEIGHTED.avgMs} AS avg_latency_ms, ${ROW_WEIGHTED.estimated} AS estimated,` +
      ' percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_latency_ms' +
      ` FROM ${schema}.spans WHERE project_id = $1${range} GROUP BY service_name`,
    parameters: values,
  };
}

/**
 * Calls between services: spans started in the range whose parent, in the same
 * trace and project, is of another service, by the weight of the called span.
 * Parents are read from PARENT_MARGIN_MS around the range, so the cost follows
 * the range: a call from a parent that started earlier is not drawn.
 */
export function serviceDependenciesSql(schema: string, projectId: string, from?: Date, to?: Date): NativeQuery {
  const values: unknown[] = [projectId];
  const range = optionalRangeSql('child.time', from, to, values);
  const around = parentRange(from, to);
  const parents = optionalRangeSql('parent.time', around.from, around.to, values);
  const weight = 'COALESCE(child.sample_weight, 1)';
  return {
    query:
      'SELECT parent.service_name AS source_service, child.service_name AS target_service,' +
      ` SUM(${weight}) AS call_count, MAX(${weight}) > 1 AS estimated` +
      ` FROM ${schema}.spans child INNER JOIN ${schema}.spans parent` +
      ' ON child.parent_span_id = parent.span_id AND child.trace_id = parent.trace_id AND parent.project_id = child.project_id' +
      ` WHERE child.project_id = $1 AND child.service_name <> parent.service_name${range}${parents}` +
      ' GROUP BY parent.service_name, child.service_name',
    parameters: values,
  };
}
