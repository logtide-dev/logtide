// ============================================================================
// Param normalization for the Reservoir client (spec 6.4, plan D4 and D6)
// ============================================================================
// Every function returns a NEW object and never mutates its input; invalid
// input throws RangeError before any engine sees it. Defaults and limits
// live here once, so engines receive the same shape on every backend.

import { isValidFieldKey, SPAN_KINDS } from '@logtide/shared';
import {
  MAX_HISTOGRAM_BUCKETS,
  FACETS_DEFAULT_LIMIT,
  LOG_SAMPLE_SIZE,
  LOG_SAMPLE_SCAN_LIMIT,
  FACETS_MAX_LIMIT,
  FACETS_SAMPLE_SIZE,
  FACETS_SCAN_LIMIT,
  FACETS_MAX_FIELDS,
  DISCOVER_DEFAULT_DEPTH, DISCOVER_DEFAULT_SAMPLE_SIZE, DISCOVER_MAX_DEPTH, DISCOVER_MAX_MINUTES,
  SERVICE_ACTIVITY_DEFAULT_LIMIT, SERVICE_ACTIVITY_DEFAULT_MINUTES,
  DISCOVER_MAX_SAMPLE_SIZE,
  OPERATION_STATS_DEFAULT_LIMIT,
  OPERATION_STATS_MAX_LIMIT,
  OPERATION_EXACT_MAX_LENGTH,
  SESSIONS_MAX_LIMIT,
  SPAN_ATTRIBUTE_KEYS_MAX,
  SPAN_AGGREGATE_DEFAULT_LIMIT,
  SPAN_AGGREGATE_MAX_LIMIT,
  SPAN_AGGREGATE_MAX_MIN_STORED,
  SPAN_AGGREGATE_MAX_ONLY_GROUPS,
  SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS,
  SPAN_ANALYTICS_MAX_BUCKETS,
  SPAN_ANALYTICS_MAX_RANGE_MS,
  SPAN_CONVERSATION_ID_MAX_LENGTH,
  SPAN_CONVERSATION_TURNS_MAX_LIMIT,
  SPAN_CONVERSATIONS_DEFAULT_LIMIT,
  SPAN_CONVERSATIONS_MAX_CANDIDATES,
  SPAN_CONVERSATIONS_MAX_LIMIT,
  SPAN_CONVERSATIONS_MAX_OFFSET,
  SPAN_GROUP_ATTRIBUTE_MAX_LENGTH,
  SPAN_TIMESERIES_MAX_BUCKET_SECONDS,
  SPAN_TIMESERIES_MIN_BUCKET_SECONDS,
  TRACE_FACETS_DEFAULT_LIMIT,
  TRACE_FACETS_MAX_LIMIT,
  SPAN_TOKEN_USAGE_MAX_THRESHOLDS,
} from './constants.js';
import { decodeSessionCursor, facetFieldName } from './aggregation-helpers.js';
import { checkComparisons } from './numeric-filter.js';
import { isEmptyTextQuery, legacySearchToTextQuery } from './text-query.js';
import type {
  LogFilterParams,
  LogExclude,
  LogHistogramParams,
  LogFacetsParams,
  LogSampleParams,
  DiscoverMetadataKeysParams,
  ServiceActivityParams,
  OperationStatsParams,
  SpanAggregateOrderBy,
  SpanConversationSortBy,
  SpanConversationsParams,
  SpanConversationTurnsParams,
  SpanModelsParams,
  SpanTokenUsageParams,
  SpanConversationOpeningsParams,
  SpanAggregateParams,
  SpanAttributeKeysParams,
  SpanDurationRankParams,
  SpanFilterParams,
  SpanGroupDimension,
  SpanGroupField,
  SpanHeatmapParams,
  SpanKind,
  SpanQueryParams,
  SpanRecord,
  SpanSortBy,
  SpanTimeseriesParams,
  TraceFacetParams,
  TraceStatsParams,
  TraceVolumeParams,
  TraceQueryParams,
  TraceSortBy,
  ListSessionsParams,
  TextQuery,
  NumericComparison,
} from './types.js';

const fmt = (n: number): string => n.toLocaleString('en-US');

const WORD_ONLY = /^[\p{L}\p{N}_]+$/u;
const FACET_BUILTINS = new Set<string>(['level', 'service', 'hostname']);
const SPAN_SORTS = new Set<string>(['start_time', 'duration', 'end_time', 'duration_ms', 'service_name', 'operation_name'] satisfies SpanSortBy[]);
const TRACE_SORTS = new Set<string>(['start_time', 'duration'] satisfies TraceSortBy[]);
const SORT_ORDERS = new Set<string>(['asc', 'desc']);
const KINDS = new Set<string>(SPAN_KINDS);

function isValidDate(d: unknown): d is Date {
  return d instanceof Date && !Number.isNaN(d.getTime());
}

/** Rejects invalid dates and reversed ranges (new 1.6 methods only). */
export function assertTimeRange(from: Date, to: Date): void {
  if (!isValidDate(from) || !isValidDate(to)) throw new RangeError('from and to must be valid dates');
  if (from.getTime() > to.getTime()) throw new RangeError('from must not be after to');
}

/** Integer limit: undefined gives the default, the value is floored and clamped. */
function clampLimit(value: number | undefined, fallback: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || Number.isNaN(value)) throw new RangeError(`${name} must be a number`);
  return Math.min(max, Math.max(1, Math.floor(value)));
}

function checkTerm(term: unknown, where: string): void {
  if (typeof term !== 'object' || term === null) throw new RangeError(`Invalid text term in ${where}`);
  const { kind, value } = term as { kind?: unknown; value?: unknown };
  if (kind !== 'word' && kind !== 'phrase') throw new RangeError(`Invalid text term kind in ${where}`);
  if (typeof value !== 'string' || value === '') throw new RangeError(`Empty text term in ${where}`);
  // Engines rely on it: a word is one token of letters, digits and _ (plan D3).
  if (kind === 'word' && !WORD_ONLY.test(value)) {
    throw new RangeError(`Word terms contain only letters, digits and _ (got "${value}" in ${where})`);
  }
}

function checkTextQuery(q: TextQuery): void {
  if (typeof q !== 'object' || q === null || !Array.isArray(q.all) || !Array.isArray(q.anyOf) || !Array.isArray(q.none)) {
    throw new RangeError('textQuery needs all, anyOf and none arrays');
  }
  for (const term of q.all) checkTerm(term, 'textQuery.all');
  for (const term of q.none) checkTerm(term, 'textQuery.none');
  for (const group of q.anyOf) {
    if (!Array.isArray(group) || group.length === 0) throw new RangeError('Empty group in textQuery.anyOf');
    for (const term of group) checkTerm(term, 'textQuery.anyOf');
  }
}

function normalizeExclude(exclude: LogExclude): LogExclude | undefined {
  const out: LogExclude = {};
  for (const key of ['service', 'level', 'hostname'] as const) {
    const list = exclude[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new RangeError(`exclude.${key} must be an array`);
    if (list.length > 0) (out as Record<string, unknown>)[key] = list;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The filter part of query, count, countEstimate, histogram and facets:
 * derives `textQuery` from legacy `search`/`searchMode` when absent (both are
 * passed down, plan D4), validates and drops an empty `textQuery`, and drops
 * empty `exclude` lists. `matchNothing` is kept for the client to answer.
 */
export function normalizeLogFilter<T extends LogFilterParams>(params: T): T {
  const out: LogFilterParams = { ...params };
  if (out.textQuery === undefined) {
    const derived = legacySearchToTextQuery(out.search, out.searchMode);
    if (derived) out.textQuery = derived;
  } else {
    checkTextQuery(out.textQuery);
    if (isEmptyTextQuery(out.textQuery)) delete out.textQuery;
  }
  if (out.exclude !== undefined) {
    const exclude = normalizeExclude(out.exclude);
    if (exclude) out.exclude = exclude;
    else delete out.exclude;
  }
  return out as T;
}

/** Log sample: a positive size and scan limit (clamped), a non-negative integer seed, `from <= to`. */
export function normalizeLogSampleParams<T extends LogSampleParams>(params: T): T {
  assertTimeRange(params.from, params.to);
  if (params.timeoutMs !== undefined && !(params.timeoutMs > 0)) {
    throw new RangeError('timeoutMs must be a positive number');
  }
  if (!Number.isSafeInteger(params.seed) || params.seed < 0) {
    throw new RangeError('seed must be a non-negative integer');
  }
  return {
    ...normalizeLogFilter(params),
    size: clampLimit(params.size, LOG_SAMPLE_SIZE, LOG_SAMPLE_SIZE, 'size'),
    scanLimit: clampLimit(params.scanLimit, LOG_SAMPLE_SCAN_LIMIT, LOG_SAMPLE_SCAN_LIMIT, 'scanLimit'),
  };
}

/** Histogram: positive integer `bucketSeconds`, at most MAX_HISTOGRAM_BUCKETS buckets, `from <= to`. */
export function normalizeHistogramParams<T extends LogHistogramParams>(params: T): T {
  assertTimeRange(params.from, params.to);
  const b = params.bucketSeconds;
  if (typeof b !== 'number' || !Number.isInteger(b) || b <= 0) {
    throw new RangeError(`bucketSeconds must be a positive integer (got ${String(b)})`);
  }
  const ms = b * 1000;
  const first = Math.floor(params.from.getTime() / ms);
  const last = params.toExclusive ? Math.ceil(params.to.getTime() / ms) - 1 : Math.floor(params.to.getTime() / ms);
  const buckets = last - first + 1;
  if (buckets > MAX_HISTOGRAM_BUCKETS) {
    throw new RangeError(
      `A histogram can have at most ${fmt(MAX_HISTOGRAM_BUCKETS)} buckets (this range needs ${fmt(buckets)} buckets of ${fmt(b)} s)`,
    );
  }
  return normalizeLogFilter(params);
}

/** Facets: 1 to FACETS_MAX_FIELDS distinct valid fields, `limit` defaulted and clamped. */
export function normalizeFacetsParams<T extends LogFacetsParams>(params: T): T {
  assertTimeRange(params.from, params.to);
  const fields = params.fields;
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > FACETS_MAX_FIELDS) {
    throw new RangeError(`fields must list 1 to ${fmt(FACETS_MAX_FIELDS)} facet fields`);
  }
  const seen = new Set<string>();
  for (const field of fields) {
    if (typeof field !== 'object' || field === null) throw new RangeError('Invalid facet field');
    if ('builtin' in field) {
      if (!FACET_BUILTINS.has(field.builtin)) throw new RangeError(`Unknown facet field ${String(field.builtin)}`);
    } else if ('metadata' in field) {
      if (typeof field.metadata !== 'string' || !isValidFieldKey(field.metadata)) {
        throw new RangeError(`Invalid metadata facet key ${JSON.stringify(field.metadata)}`);
      }
    } else {
      throw new RangeError('Invalid facet field');
    }
    const name = facetFieldName(field);
    if (seen.has(name)) throw new RangeError(`Duplicate facet field ${name}`);
    seen.add(name);
  }
  const out = normalizeLogFilter(params);
  return {
    ...out,
    fields: [...fields],
    limit: clampLimit(params.limit, FACETS_DEFAULT_LIMIT, FACETS_MAX_LIMIT, 'limit'),
    sampleSize: clampLimit(params.sampleSize, FACETS_SAMPLE_SIZE, FACETS_SAMPLE_SIZE, 'sampleSize'),
    scanLimit: clampLimit(params.scanLimit, FACETS_SCAN_LIMIT, FACETS_SCAN_LIMIT, 'scanLimit'),
  };
}

/** Metadata key discovery: `sampleSize` defaulted and clamped, `from <= to`. */
export function normalizeDiscoverParams<T extends DiscoverMetadataKeysParams>(params: T): T {
  assertTimeRange(params.from, params.to);
  if (params.minutes && params.minutes.length > DISCOVER_MAX_MINUTES) {
    throw new RangeError(`At most ${DISCOVER_MAX_MINUTES} minutes`);
  }
  return {
    ...params,
    sampleSize: clampLimit(params.sampleSize, DISCOVER_DEFAULT_SAMPLE_SIZE, DISCOVER_MAX_SAMPLE_SIZE, 'sampleSize'),
    depth: clampLimit(params.depth, DISCOVER_DEFAULT_DEPTH, DISCOVER_MAX_DEPTH, 'depth'),
  };
}

/** Service activity: whole minutes, defaults filled in; `to` becomes exclusive. */
export function normalizeServiceActivity(params: ServiceActivityParams) {
  assertTimeRange(params.from, params.to);
  const minute = 60_000;
  return {
    projects: [...new Set([params.projectId].flat())],
    from: new Date(Math.floor(params.from.getTime() / minute) * minute),
    to: new Date((Math.floor(params.to.getTime() / minute) + 1) * minute),
    minutes: clampLimit(params.minutes, SERVICE_ACTIVITY_DEFAULT_MINUTES, DISCOVER_MAX_MINUTES, 'minutes'),
    limit: clampLimit(params.limit, SERVICE_ACTIVITY_DEFAULT_LIMIT, SERVICE_ACTIVITY_DEFAULT_LIMIT, 'limit'),
  };
}
export type NormalizedServiceActivity = ReturnType<typeof normalizeServiceActivity>;

/**
 * The project scope of the entry span, service map, sessions and conversations
 * reads: one id, or a
 * non-empty list of non-empty ids. Repeats are dropped and a list of one id
 * becomes that id, so a single project always reads as it did before lists.
 */
export function normalizeProjectScope(projectId: unknown): string | string[] {
  const list: unknown[] = Array.isArray(projectId) ? projectId : [projectId];
  if (list.length === 0 || list.some((p) => typeof p !== 'string' || p === '')) {
    throw new RangeError('projectId must name at least one project');
  }
  const unique = [...new Set(list as string[])];
  return unique.length === 1 ? unique[0] : unique;
}

/** Operation stats: project scope (normalizeProjectScope), `limit` defaulted and clamped; `kinds` stays undefined when omitted, is `'all'` or a non-empty list otherwise. */
export function normalizeOperationStatsParams<T extends OperationStatsParams>(params: T): T {
  assertTimeRange(params.from, params.to);
  const out: T = {
    ...params,
    projectId: normalizeProjectScope(params.projectId),
    limit: clampLimit(params.limit, OPERATION_STATS_DEFAULT_LIMIT, OPERATION_STATS_MAX_LIMIT, 'limit'),
  };
  if (params.kinds !== undefined && params.kinds !== 'all') {
    if (!Array.isArray(params.kinds) || params.kinds.length === 0) {
      throw new RangeError('kinds must list at least one span kind (omit it for the default entry spans)');
    }
    for (const kind of params.kinds) {
      if (!KINDS.has(kind)) throw new RangeError(`Unknown span kind ${String(kind)}`);
    }
    out.kinds = [...params.kinds];
  }
  if (params.operationExact !== undefined) checkOperationExact(params.operationExact);
  return out;
}

function checkOperationExact(value: unknown): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > OPERATION_EXACT_MAX_LENGTH) {
    throw new RangeError(`operationExact must be 1 to ${OPERATION_EXACT_MAX_LENGTH} characters`);
  }
}

/** Non-empty list of known span kinds (`what` names the param in the error). */
function checkKinds(kinds: unknown, what: string): SpanKind[] {
  if (!Array.isArray(kinds) || kinds.length === 0) throw new RangeError(`${what} must list at least one span kind`);
  for (const kind of kinds) {
    if (!KINDS.has(kind)) throw new RangeError(`Unknown span kind ${String(kind)}`);
  }
  return [...kinds] as SpanKind[];
}

/**
 * Span timeseries: `bucketSeconds`, when set, is an integer from 60 to
 * 86,400 and overrides `bucket`; otherwise `bucket` is `'hour'` or `'day'`.
 * `kinds`, when set, is a non-empty list of known kinds. An empty
 * `serviceName` string means no service filter (as before 1.8).
 * `groupByService`, when set, is a boolean; `false` is dropped.
 */
export function normalizeSpanTimeseriesParams<T extends SpanTimeseriesParams>(params: T): T {
  const out: SpanTimeseriesParams = { ...params };
  if (out.bucketSeconds !== undefined) {
    const b = out.bucketSeconds;
    if (
      typeof b !== 'number'
      || !Number.isInteger(b)
      || b < SPAN_TIMESERIES_MIN_BUCKET_SECONDS
      || b > SPAN_TIMESERIES_MAX_BUCKET_SECONDS
    ) {
      throw new RangeError(
        `bucketSeconds must be an integer from ${fmt(SPAN_TIMESERIES_MIN_BUCKET_SECONDS)} to ${fmt(SPAN_TIMESERIES_MAX_BUCKET_SECONDS)} (got ${String(b)})`,
      );
    }
    delete out.bucket;
  } else if (out.bucket !== 'hour' && out.bucket !== 'day') {
    throw new RangeError(`bucket must be 'hour' or 'day' when bucketSeconds is not set (got ${String(out.bucket)})`);
  }
  if (out.kinds !== undefined) out.kinds = checkKinds(out.kinds, 'kinds');
  if (out.serviceName === '') delete out.serviceName;
  else if (Array.isArray(out.serviceName)) out.serviceName = [...out.serviceName];
  if (out.attributeFilters !== undefined && out.attributeFilters.length === 0) delete out.attributeFilters;
  if (out.groupByService !== undefined && typeof out.groupByService !== 'boolean') {
    throw new RangeError(`groupByService must be a boolean (got ${String(out.groupByService)})`);
  }
  if (out.groupByService === false) delete out.groupByService;
  return out as T;
}

/**
 * A span as engines store it: a `sampleWeight` other than a positive finite
 * number is an error; an empty scope name or version is no scope (every
 * engine stores and reads it back as undefined).
 */
export function normalizeSpanRecord(span: SpanRecord): SpanRecord {
  const weight: unknown = span.sampleWeight;
  if (weight !== undefined && (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0)) {
    throw new RangeError(`sampleWeight must be a positive finite number (got ${String(weight)})`);
  }
  if (span.scopeName !== '' && span.scopeVersion !== '') return span;
  const out = { ...span };
  if (out.scopeName === '') delete out.scopeName;
  if (out.scopeVersion === '') delete out.scopeVersion;
  return out;
}

/** Spans: `operation` becomes `operationName` (a different operationName is an error), `'duration'` sorts by `'duration_ms'`. */
export function normalizeSpanQueryParams<T extends SpanQueryParams>(params: T): T {
  const out: SpanQueryParams = { ...params };
  if (out.operation !== undefined) {
    const operation = out.operation;
    const existing = out.operationName;
    if (existing === undefined) {
      out.operationName = operation;
    } else {
      const same = typeof existing === 'string' ? existing === operation : existing.length === 1 && existing[0] === operation;
      if (!same) throw new RangeError('operation and operationName must not differ');
    }
    delete out.operation;
  }
  if (out.sortBy !== undefined) {
    if (!SPAN_SORTS.has(out.sortBy)) throw new RangeError(`Unknown span sortBy ${String(out.sortBy)}`);
    if (out.sortBy === 'duration') out.sortBy = 'duration_ms';
  }
  checkDurationBounds(out.minDurationMs, out.maxDurationMs);
  setComparisons(out, 'durationComparisons');
  return out as T;
}

/** Replaces a comparison list by a checked copy, or drops it when empty. */
function setComparisons<K extends string>(out: { [P in K]?: NumericComparison[] }, key: K): void {
  const checked = checkComparisons(out[key], key);
  if (checked === undefined) delete out[key];
  else out[key] = checked;
}

/** `minDurationMs` / `maxDurationMs`, when set, are finite numbers >= 0 with min <= max. */
function checkDurationBounds(min: unknown, max: unknown): void {
  for (const [name, value] of [['minDurationMs', min], ['maxDurationMs', max]] as const) {
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`${name} must be a finite number of milliseconds >= 0 (got ${String(value)})`);
    }
  }
  if (typeof min === 'number' && typeof max === 'number' && min > max) {
    throw new RangeError(`minDurationMs must not be above maxDurationMs (${fmt(min)} > ${fmt(max)})`);
  }
}

/** Drops `undefined`, `''` and `[]`; a list must hold strings only and is copied. */
function normalizeNameFilter<T extends string>(value: T | T[] | undefined, name: string): T | T[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    if (value.some((v) => typeof v !== 'string')) throw new RangeError(`${name} must be a string or a list of strings`);
    return value.length === 0 ? undefined : [...value];
  }
  if (typeof value !== 'string') throw new RangeError(`${name} must be a string or a list of strings`);
  return value === '' ? undefined : value;
}

/** The optional fields of SpanFilterParams. */
const SPAN_FILTER_KEYS = [
  'serviceName', 'operationName', 'kind', 'statusCode', 'attributeFilters', 'minDurationMs', 'maxDurationMs', 'durationComparisons',
] as const satisfies readonly (keyof SpanFilterParams)[];

/**
 * The span filters of every span analytics method: a valid range of at
 * most SPAN_ANALYTICS_MAX_RANGE_MS, at least one project, known span kinds,
 * duration bounds (finite, >= 0, min <= max); empty name filters and empty
 * attribute filter lists are dropped, lists are copied. Only the fields of
 * SpanFilterParams are kept: the engines' span filters also read other span
 * query fields (traceId, fromExclusive), which a caller must not smuggle in.
 * Never mutates its input.
 */
export function normalizeSpanFilterParams(params: SpanFilterParams): SpanFilterParams {
  assertTimeRange(params.from, params.to);
  const span = params.to.getTime() - params.from.getTime();
  if (span > SPAN_ANALYTICS_MAX_RANGE_MS) {
    throw new RangeError(`The time range can be at most ${fmt(SPAN_ANALYTICS_MAX_RANGE_MS / 86_400_000)} days`);
  }
  const out: SpanFilterParams = { projectId: params.projectId, from: params.from, to: params.to };
  for (const key of SPAN_FILTER_KEYS) {
    if (params[key] !== undefined) (out as Record<string, unknown>)[key] = params[key];
  }
  const projects = Array.isArray(out.projectId) ? out.projectId : [out.projectId];
  if (projects.length === 0 || projects.some((p) => typeof p !== 'string' || p === '')) {
    throw new RangeError('projectId must name at least one project');
  }
  if (Array.isArray(out.projectId)) out.projectId = [...out.projectId];

  for (const key of ['serviceName', 'operationName', 'statusCode'] as const) {
    const value = normalizeNameFilter(out[key] as string | string[] | undefined, key);
    if (value === undefined) delete out[key];
    else (out as Record<string, unknown>)[key] = value;
  }
  const kind = normalizeNameFilter(out.kind, 'kind');
  if (kind === undefined) delete out.kind;
  else out.kind = Array.isArray(kind) ? checkKinds(kind, 'kind') : checkKinds([kind], 'kind')[0];

  if (out.attributeFilters !== undefined) {
    if (!Array.isArray(out.attributeFilters)) throw new RangeError('attributeFilters must be a list');
    if (out.attributeFilters.length === 0) delete out.attributeFilters;
    else out.attributeFilters = [...out.attributeFilters];
  }
  checkDurationBounds(out.minDurationMs, out.maxDurationMs);
  setComparisons(out, 'durationComparisons');
  return out;
}

const SPAN_GROUP_FIELDS = new Set<string>(['service', 'operation', 'kind', 'status'] satisfies SpanGroupField[]);
const SPAN_AGGREGATE_ORDERS = new Set<string>(
  ['count', 'errorCount', 'errorRate', 'avgMs', 'p50Ms', 'p95Ms', 'p99Ms', 'sumMs'] satisfies SpanAggregateOrderBy[],
);

/**
 * Zero, one or two distinct dimensions, each a known field or an attribute
 * key of 1 to SPAN_GROUP_ATTRIBUTE_MAX_LENGTH characters; returns a copy.
 */
function normalizeGroupBy(groupBy: unknown): SpanGroupDimension[] {
  if (groupBy === undefined) return [];
  if (!Array.isArray(groupBy)) throw new RangeError('groupBy must be a list of dimensions');
  if (groupBy.length > 2) throw new RangeError('groupBy takes at most 2 dimensions');
  const seen = new Set<string>();
  return groupBy.map((dim: unknown) => {
    if (typeof dim !== 'object' || dim === null) throw new RangeError('Invalid groupBy dimension');
    let out: SpanGroupDimension;
    if ('field' in dim) {
      const field = (dim as { field: unknown }).field;
      if (typeof field !== 'string' || !SPAN_GROUP_FIELDS.has(field)) throw new RangeError(`Unknown groupBy field ${String(field)}`);
      out = { field: field as SpanGroupField };
    } else if ('attribute' in dim) {
      const key = (dim as { attribute: unknown }).attribute;
      if (typeof key !== 'string' || key.length === 0 || key.length > SPAN_GROUP_ATTRIBUTE_MAX_LENGTH) {
        throw new RangeError(`groupBy attribute keys are 1 to ${fmt(SPAN_GROUP_ATTRIBUTE_MAX_LENGTH)} characters`);
      }
      out = { attribute: key };
    } else {
      throw new RangeError('A groupBy dimension is { field } or { attribute }');
    }
    const id = JSON.stringify(out);
    if (seen.has(id)) throw new RangeError(`Duplicate groupBy dimension ${id}`);
    seen.add(id);
    return out;
  });
}

/**
 * A span analytics bucket size: an integer from 60 to 86,400 seconds whose
 * epoch-aligned buckets over `[from, to]` (`floor(to / size) - floor(from /
 * size) + 1`) number at most SPAN_ANALYTICS_MAX_BUCKETS.
 */
export function checkSpanBuckets(from: Date, to: Date, bucketSeconds: unknown): void {
  const b = bucketSeconds;
  if (
    typeof b !== 'number'
    || !Number.isInteger(b)
    || b < SPAN_TIMESERIES_MIN_BUCKET_SECONDS
    || b > SPAN_TIMESERIES_MAX_BUCKET_SECONDS
  ) {
    throw new RangeError(
      `bucketSeconds must be an integer from ${fmt(SPAN_TIMESERIES_MIN_BUCKET_SECONDS)} to ${fmt(SPAN_TIMESERIES_MAX_BUCKET_SECONDS)} (got ${String(b)})`,
    );
  }
  const ms = b * 1000;
  const buckets = Math.floor(to.getTime() / ms) - Math.floor(from.getTime() / ms) + 1;
  if (buckets > SPAN_ANALYTICS_MAX_BUCKETS) {
    throw new RangeError(
      `A series can have at most ${fmt(SPAN_ANALYTICS_MAX_BUCKETS)} buckets (this range needs ${fmt(buckets)} buckets of ${fmt(b)} s)`,
    );
  }
}

/** getSpanHeatmap: the span filter rules and a required bucketSeconds (checkSpanBuckets). */
export function normalizeSpanHeatmapParams(params: SpanHeatmapParams): SpanHeatmapParams {
  const out = normalizeSpanFilterParams(params);
  checkSpanBuckets(params.from, params.to, params.bucketSeconds);
  return { ...out, bucketSeconds: params.bucketSeconds };
}

/**
 * getSpanDurationRank: one project or several (normalizeProjectScope), one
 * service and one operation (non-empty strings), a finite duration >= 0 and
 * the span analytics range rules.
 */
export function normalizeSpanDurationRankParams(params: SpanDurationRankParams): SpanDurationRankParams {
  const projectId = normalizeProjectScope(params.projectId);
  for (const key of ['serviceName', 'operationName'] as const) {
    const value: unknown = params[key];
    if (typeof value !== 'string' || value === '') throw new RangeError(`${key} must be a non-empty string`);
  }
  const d: unknown = params.durationMs;
  if (typeof d !== 'number' || !Number.isFinite(d) || d < 0) {
    throw new RangeError(`durationMs must be a finite number of milliseconds >= 0 (got ${String(d)})`);
  }
  const { serviceName, operationName, from, to, durationMs } = params;
  normalizeSpanFilterParams({ projectId, from, to });
  return { projectId, serviceName, operationName, from, to, durationMs };
}

/**
 * getSpanAttributeKeys: the span analytics project and range rules, an
 * empty `serviceName` dropped, `limit` defaulted and clamped to
 * 1..SPAN_ATTRIBUTE_KEYS_MAX. Only the documented fields are kept.
 */
export function normalizeSpanAttributeKeysParams(params: SpanAttributeKeysParams): SpanAttributeKeysParams & { limit: number } {
  const { projectId, from, to, serviceName } = params;
  if (serviceName !== undefined && typeof serviceName !== 'string') throw new RangeError('serviceName must be a string');
  return {
    projectId: normalizeSpanFilterParams({ projectId, from, to }).projectId,
    from,
    to,
    ...(serviceName ? { serviceName } : {}),
    limit: clampLimit(params.limit, SPAN_ATTRIBUTE_KEYS_MAX, SPAN_ATTRIBUTE_KEYS_MAX, 'limit'),
  };
}

/** `onlyGroups` of aggregateSpans: 1 to SPAN_AGGREGATE_MAX_ONLY_GROUPS lists of text or null, one value per dimension; copied. */
function normalizeOnlyGroups(groups: unknown, dimCount: number): Array<Array<string | null>> {
  if (!Array.isArray(groups)) throw new RangeError('onlyGroups must be a list of group values');
  if (dimCount === 0) throw new RangeError('onlyGroups needs a groupBy');
  if (groups.length === 0 || groups.length > SPAN_AGGREGATE_MAX_ONLY_GROUPS) {
    throw new RangeError(`onlyGroups takes 1 to ${fmt(SPAN_AGGREGATE_MAX_ONLY_GROUPS)} groups (got ${fmt(groups.length)})`);
  }
  return groups.map((values: unknown) => {
    if (!Array.isArray(values) || values.length !== dimCount || values.some((v) => v !== null && typeof v !== 'string')) {
      throw new RangeError('Each entry of onlyGroups is one string or null per groupBy dimension');
    }
    return [...values] as Array<string | null>;
  });
}

/** The fields normalizeSpanAggregateParams always sets. */
export type SpanAggregateDefaults = { groupBy: SpanGroupDimension[]; orderBy: SpanAggregateOrderBy; limit: number };
/** aggregateSpans params as engines receive them. */
export type SpanAggregateScope = SpanAggregateParams & SpanAggregateDefaults;

/**
 * aggregateSpans: the span filter rules, `groupBy` (default none), `orderBy`
 * (default `count`), `limit` defaulted to SPAN_AGGREGATE_DEFAULT_LIMIT and
 * clamped to 1..SPAN_AGGREGATE_MAX_LIMIT, `orderDirection` (default `desc`),
 * `minStored` and `onlyGroups` as documented on SpanAggregateParams; an
 * attribute dimension limits the range to SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS.
 */
export function normalizeSpanAggregateParams(params: SpanAggregateParams): SpanAggregateScope {
  const out = normalizeSpanFilterParams(params);
  const groupBy = normalizeGroupBy(params.groupBy);
  if (groupBy.some((d) => 'attribute' in d) && params.to.getTime() - params.from.getTime() > SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS) {
    throw new RangeError(
      `With an attribute group-by the time range can be at most ${fmt(SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS / 86_400_000)} days`,
    );
  }
  const orderBy = params.orderBy ?? 'count';
  if (typeof orderBy !== 'string' || !SPAN_AGGREGATE_ORDERS.has(orderBy)) throw new RangeError(`Unknown orderBy ${String(orderBy)}`);
  const orderDirection = params.orderDirection ?? 'desc';
  if (!SORT_ORDERS.has(orderDirection)) throw new RangeError(`Unknown orderDirection ${String(orderDirection)} (use asc or desc)`);
  const { minStored } = params;
  if (minStored !== undefined && (!Number.isInteger(minStored) || minStored < 1 || minStored > SPAN_AGGREGATE_MAX_MIN_STORED)) {
    throw new RangeError(`minStored must be an integer from 1 to ${fmt(SPAN_AGGREGATE_MAX_MIN_STORED)} (got ${String(minStored)})`);
  }
  if (params.bucketSeconds !== undefined) checkSpanBuckets(params.from, params.to, params.bucketSeconds);
  return {
    ...out,
    ...(params.bucketSeconds !== undefined ? { bucketSeconds: params.bucketSeconds } : {}),
    ...(minStored !== undefined ? { minStored } : {}),
    ...(params.onlyGroups !== undefined ? { onlyGroups: normalizeOnlyGroups(params.onlyGroups, groupBy.length) } : {}),
    groupBy,
    orderBy,
    orderDirection,
    limit: clampLimit(params.limit, SPAN_AGGREGATE_DEFAULT_LIMIT, SPAN_AGGREGATE_MAX_LIMIT, 'limit'),
  };
}

const CONVERSATION_SORTS = new Set<string>(['lastAt', 'turns', 'calls', 'tokens', 'errors'] satisfies SpanConversationSortBy[]);

/** A valid range of at most SPAN_ANALYTICS_MAX_RANGE_MS and the projects (normalizeProjectScope). */
function checkConversationScope(params: { projectId: unknown; from: Date; to: Date }): string | string[] {
  assertTimeRange(params.from, params.to);
  if (params.to.getTime() - params.from.getTime() > SPAN_ANALYTICS_MAX_RANGE_MS) {
    throw new RangeError(`The time range can be at most ${fmt(SPAN_ANALYTICS_MAX_RANGE_MS / 86_400_000)} days`);
  }
  return normalizeProjectScope(params.projectId);
}

/** getSpanConversations params as engines receive them. */
export type SpanConversationsScope = Omit<SpanConversationsParams, 'service' | 'hasService' | 'search'> & {
  service?: string[];
  hasService?: string[];
  search?: string;
  sortBy: SpanConversationSortBy;
  sortOrder: 'asc' | 'desc';
  limit: number;
  offset: number;
};

/**
 * getSpanConversations: the range rules of the span analytics, one project,
 * `service` as a list (empty dropped), `search` of at most
 * SPAN_CONVERSATION_ID_MAX_LENGTH characters (empty dropped), `sortBy`
 * (default `lastAt`), `sortOrder` (default `desc`), `limit` defaulted to
 * SPAN_CONVERSATIONS_DEFAULT_LIMIT and clamped to 1..SPAN_CONVERSATIONS_MAX_LIMIT,
 * `offset` an integer from 0 to SPAN_CONVERSATIONS_MAX_OFFSET.
 */
export function normalizeSpanConversationsParams(params: SpanConversationsParams): SpanConversationsScope {
  const projectId = checkConversationScope(params);
  const service = normalizeNameFilter(params.service, 'service');
  const hasService = normalizeNameFilter(params.hasService, 'hasService');
  if (params.model !== undefined && typeof params.model !== 'string') throw new RangeError('model must be a string');
  const { search } = params;
  if (search !== undefined && typeof search !== 'string') throw new RangeError('search must be a string');
  if (search !== undefined && search.length > SPAN_CONVERSATION_ID_MAX_LENGTH) {
    throw new RangeError(`search can be at most ${fmt(SPAN_CONVERSATION_ID_MAX_LENGTH)} characters`);
  }
  const sortBy = params.sortBy ?? 'lastAt';
  if (!CONVERSATION_SORTS.has(sortBy)) throw new RangeError(`Unknown sortBy ${String(sortBy)}`);
  const sortOrder = params.sortOrder ?? 'desc';
  if (!SORT_ORDERS.has(sortOrder)) throw new RangeError(`Unknown sortOrder ${String(sortOrder)} (use asc or desc)`);
  const offset = params.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0 || offset > SPAN_CONVERSATIONS_MAX_OFFSET) {
    throw new RangeError(`offset must be an integer from 0 to ${fmt(SPAN_CONVERSATIONS_MAX_OFFSET)} (got ${String(offset)})`);
  }
  return {
    projectId,
    from: params.from,
    to: params.to,
    ...(service !== undefined ? { service: Array.isArray(service) ? service : [service] } : {}),
    ...(search ? { search } : {}),
    ...(hasService !== undefined ? { hasService: Array.isArray(hasService) ? hasService : [hasService] } : {}),
    ...(params.model ? { model: params.model } : {}),
    ...(params.hasErrors ? { hasErrors: true } : {}),
    sortBy,
    sortOrder,
    limit: clampLimit(params.limit, SPAN_CONVERSATIONS_DEFAULT_LIMIT, SPAN_CONVERSATIONS_MAX_CANDIDATES, 'limit'),
    offset,
  };
}

/** getSpanConversationTurns params as engines receive them. */
export type SpanConversationTurnsScope = SpanConversationTurnsParams & { limit: number };

/** getSpanConversationTurns: the range rules of the span analytics, one project, a conversation id of 1 to SPAN_CONVERSATION_ID_MAX_LENGTH characters, `limit` defaulted to and clamped at SPAN_CONVERSATION_TURNS_MAX_LIMIT. */
export function normalizeSpanConversationTurnsParams(params: SpanConversationTurnsParams): SpanConversationTurnsScope {
  const projectId = checkConversationScope(params);
  const id = params.conversationId;
  if (typeof id !== 'string' || id === '' || id.length > SPAN_CONVERSATION_ID_MAX_LENGTH) {
    throw new RangeError(`conversationId must be 1 to ${fmt(SPAN_CONVERSATION_ID_MAX_LENGTH)} characters`);
  }
  return {
    projectId,
    conversationId: id,
    from: params.from,
    to: params.to,
    limit: clampLimit(params.limit, SPAN_CONVERSATION_TURNS_MAX_LIMIT, SPAN_CONVERSATION_TURNS_MAX_LIMIT, 'limit'),
  };
}

/** getSpanConversationOpenings: the scope rules of the conversation reads, ids and traces deduplicated. */
export function normalizeSpanConversationOpeningsParams(params: SpanConversationOpeningsParams): SpanConversationOpeningsParams {
  const projectId = checkConversationScope(params);
  const names = (value: unknown, what: string): string[] => {
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || v === '')) {
      throw new RangeError(`${what} must be a list of non-empty strings`);
    }
    if (value.length > SPAN_CONVERSATIONS_MAX_LIMIT) throw new RangeError(`${what} can be at most ${fmt(SPAN_CONVERSATIONS_MAX_LIMIT)}`);
    return [...new Set(value as string[])];
  };
  return {
    projectId,
    from: params.from,
    to: params.to,
    conversationIds: names(params.conversationIds, 'conversationIds'),
    traceIds: names(params.traceIds, 'traceIds'),
  };
}

/** getSpanTokenUsage params as engines receive them. */
export type SpanTokenUsageScope = Omit<SpanTokenUsageParams, 'service'> & { service?: string[] };

/**
 * getSpanTokenUsage: the scope rules of the conversation reads, `service` as a
 * list (empty dropped), the ids deduplicated (at most
 * SPAN_CONVERSATIONS_MAX_LIMIT, each a conversation id) and the thresholds
 * deduplicated and ascending.
 */
export function normalizeSpanTokenUsageParams(params: SpanTokenUsageParams): SpanTokenUsageScope {
  const projectId = checkConversationScope(params);
  const service = normalizeNameFilter(params.service, 'service');
  const conversationIds = [...new Set(params.conversationIds)];
  if (conversationIds.length > SPAN_CONVERSATIONS_MAX_LIMIT) {
    throw new RangeError(`conversationIds can be at most ${fmt(SPAN_CONVERSATIONS_MAX_LIMIT)}`);
  }
  if (conversationIds.some((id) => typeof id !== 'string' || id === '' || id.length > SPAN_CONVERSATION_ID_MAX_LENGTH)) {
    throw new RangeError(`Each conversation id must be 1 to ${fmt(SPAN_CONVERSATION_ID_MAX_LENGTH)} characters`);
  }
  const contextThresholds = [...new Set(params.contextThresholds)].sort((a, b) => a - b);
  if (contextThresholds.length > SPAN_TOKEN_USAGE_MAX_THRESHOLDS || contextThresholds.some((t) => !Number.isSafeInteger(t) || t < 0)) {
    throw new RangeError(`contextThresholds must be at most ${fmt(SPAN_TOKEN_USAGE_MAX_THRESHOLDS)} non-negative integers`);
  }
  return {
    projectId,
    from: params.from,
    to: params.to,
    ...(service !== undefined ? { service: Array.isArray(service) ? service : [service] } : {}),
    conversationIds,
    groupByTrace: params.groupByTrace === true,
    contextThresholds,
  };
}

/** getSpanModels: one project or several, a range of at most SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS. */
export function normalizeSpanModelsParams(params: SpanModelsParams): SpanModelsParams {
  const projectId = checkConversationScope(params);
  if (params.to.getTime() - params.from.getTime() > SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS) {
    throw new RangeError(`The time range can be at most ${fmt(SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS / 86_400_000)} days`);
  }
  return { projectId, from: params.from, to: params.to };
}

/**
 * The root filters shared by traces and trace facets: an empty
 * `rootServiceName` (string or list) means no filter and is dropped, a list
 * is copied; `operationExact` is 1 to OPERATION_EXACT_MAX_LENGTH characters.
 */
function normalizeTraceRootFilters<T extends TraceFacetParams>(out: T): T {
  const root = out.rootServiceName;
  if (root !== undefined) {
    if (Array.isArray(root)) {
      if (root.some((name) => typeof name !== 'string')) throw new RangeError('rootServiceName must be a string or a list of strings');
      if (root.length === 0) delete out.rootServiceName;
      else out.rootServiceName = [...root];
    } else if (typeof root !== 'string') {
      throw new RangeError('rootServiceName must be a string or a list of strings');
    } else if (root === '') {
      delete out.rootServiceName;
    }
  }
  if (out.operationExact !== undefined) checkOperationExact(out.operationExact);
  if (out.spanServiceName !== undefined) {
    const names = normalizeNameFilter(out.spanServiceName, 'spanServiceName');
    if (names === undefined) delete out.spanServiceName;
    else out.spanServiceName = names;
  }
  setComparisons(out, 'durationComparisons');
  setComparisons(out, 'spanCountComparisons');
  return out;
}

/** Traces: `sortBy` is `'start_time' | 'duration'`, `sortOrder` is `'asc' | 'desc'`, plus the root filters. */
export function normalizeTraceQueryParams<T extends TraceQueryParams>(params: T): T {
  if (params.sortBy !== undefined && !TRACE_SORTS.has(params.sortBy)) {
    throw new RangeError(`Unknown trace sortBy ${String(params.sortBy)} (use start_time or duration)`);
  }
  if (params.sortOrder !== undefined && !SORT_ORDERS.has(params.sortOrder)) {
    throw new RangeError(`Unknown sortOrder ${String(params.sortOrder)} (use asc or desc)`);
  }
  return normalizeTraceRootFilters({ ...params });
}

/** Trace facets: `from <= to`, the root filters, `limit` defaulted to TRACE_FACETS_DEFAULT_LIMIT and clamped to 1..TRACE_FACETS_MAX_LIMIT. */
export function normalizeTraceFacetParams<T extends TraceFacetParams>(params: T): T {
  assertTimeRange(params.from, params.to);
  const out = normalizeTraceRootFilters({ ...params });
  out.limit = clampLimit(params.limit, TRACE_FACETS_DEFAULT_LIMIT, TRACE_FACETS_MAX_LIMIT, 'limit');
  return out;
}

/** Trace volume: `from <= to`, the root filters, and an integer `bucketSeconds` from 60 to 86,400. */
export function normalizeTraceVolumeParams<T extends TraceVolumeParams>(params: T): T {
  assertTimeRange(params.from, params.to);
  const b = params.bucketSeconds;
  if (
    typeof b !== 'number'
    || !Number.isInteger(b)
    || b < SPAN_TIMESERIES_MIN_BUCKET_SECONDS
    || b > SPAN_TIMESERIES_MAX_BUCKET_SECONDS
  ) {
    throw new RangeError(
      `bucketSeconds must be an integer from ${fmt(SPAN_TIMESERIES_MIN_BUCKET_SECONDS)} to ${fmt(SPAN_TIMESERIES_MAX_BUCKET_SECONDS)} (got ${String(b)})`,
    );
  }
  return normalizeTraceRootFilters({ ...params });
}

/** Trace stats: `from <= to` and the root filters; sort and paging do not apply and are dropped. */
export function normalizeTraceStatsParams(params: TraceStatsParams): TraceStatsParams {
  assertTimeRange(params.from, params.to);
  const { sortBy: _sortBy, sortOrder: _sortOrder, limit: _limit, offset: _offset, ...filters } = params as TraceQueryParams;
  return normalizeTraceRootFilters(filters);
}

/**
 * The trace filters of each facet: every param except the facet's own
 * filter (status drops `error`, services drop `rootServiceName` and
 * `serviceName`, operations drop `operationExact`). Engines hand each copy to
 * their one trace condition builder.
 */
export function traceFacetScopes(params: TraceFacetParams): {
  status: TraceQueryParams;
  services: TraceQueryParams;
  operations: TraceQueryParams;
} {
  const { limit: _limit, ...base } = params;
  const { error: _error, ...status } = base;
  const { rootServiceName: _root, serviceName: _service, ...services } = base;
  const { operationExact: _op, ...operations } = base;
  return { status, services, operations };
}

/** Sessions: positive integer `limit` clamped to SESSIONS_MAX_LIMIT, a valid cursor, `from <= to`, the projects. */
export function normalizeListSessionsParams<T extends ListSessionsParams>(params: T): T {
  assertTimeRange(params.from, params.to);
  const limit = params.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer (got ${String(limit)})`);
  }
  const projectId = normalizeProjectScope(params.projectId);
  if (params.cursor !== undefined) decodeSessionCursor(params.cursor);
  return { ...params, projectId, limit: Math.min(limit, SESSIONS_MAX_LIMIT) };
}
