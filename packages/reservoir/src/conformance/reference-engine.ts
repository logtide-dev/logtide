// ============================================================================
// In-memory reference engine for the conformance suite
// ============================================================================
// Implements the 1.6 semantics (plan D3, D6) directly over arrays so the whole
// suite runs in CI without databases. Log text and metadata matching reuse
// `matchesLogSearch`, the same oracle live tail uses. It is wrapped by the
// normalizing `Reservoir` client exactly like a real engine, and it asserts
// the client contract: `matchNothing` and the span `operation` alias never
// reach an engine.

import { matchesLogSearch, metadataValueText, regexSubject, resolveMetadataPath } from '@logtide/shared';
import { toJs } from '../core/regex-dialect.js';
import type { BuiltinField, FieldClause, LogSearchQuery } from '@logtide/shared';
import { Reservoir } from '../client.js';
import {
  DEFAULT_OPERATION_KINDS,
  DISCOVER_DEFAULT_SAMPLE_SIZE,
  FACETS_DEFAULT_LIMIT,
  FACETS_SAMPLE_SIZE,
  FACETS_SCAN_LIMIT,
  LATENCY_HISTOGRAM_BOUNDS_MS,
  OPERATION_STATS_DEFAULT_LIMIT,
  SPAN_ATTRIBUTE_KEYS_MAX,
  SPAN_ATTRIBUTE_KEYS_SAMPLE,
  SPAN_AGGREGATE_DEFAULT_LIMIT,
  SPAN_AGGREGATE_TOTAL_GROUPS_CAP,
  SPAN_CONVERSATION_TURNS_MAX_LIMIT,
  SPAN_CONVERSATIONS_DEFAULT_LIMIT,

  TRACE_FACETS_DEFAULT_LIMIT,
  LOG_SAMPLE_MESSAGE_CHARS,
  SPAN_CONVERSATION_OPENING_CALLS,
} from '../core/constants.js';
import { billedTokens, callTokens, conversationIdOf, isBilledCall, isModelCall, modelOf, providerOf } from '../core/conversation.js';
import { assembleServiceActivity } from '../core/log-volume.js';
import { normalizeServiceActivity, traceFacetScopes } from '../core/normalize.js';
import { runLogSample, sampleOrderAt, sampleScope, type SampleWindow } from '../core/log-sample.js';
import {
  buildFacet,
  attachSpanSeries,
  buildServiceDependencies,
  compareByteOrder,
  compareSpanGroupValues,
  countMetadataKeys,
  decodeSessionCursor,
  encodeSessionCursor,
  latencyBucketIndex,
  zeroFillHistogram,
  parentRange,
} from '../core/aggregation-helpers.js';
import type { StorageEngine } from '../core/storage-engine.js';
import { mergeTraceSummaries, mergeTraceSummary } from '../core/trace-merge.js';
import { readSpanDurationMs, spanDurationUs } from '../core/span-duration.js';
import {
  compareNumber, isNumericMetadataFilter, numericFilterBound, satisfiesComparisons, storedNumber,
  type NumericOp,
} from '../core/numeric-filter.js';
import {
  GLOBAL_SCOPE,
  metricAttrLabel,
  type CompiledNode,
  type MetricAttrFilter,
  type MetricAttrRef,
  type MetricSourcesParams,
  type MetricSourceSeriesParams,
  type MetricSourceSeriesResult,
  type MetricSourcesResult,
  type CountParams,
  type CountResult,
  type DiscoverMetadataKeysParams,
  type ServiceActivityParams,
  type ServiceActivityResult,
  type AggregationInterval,
  type DistinctParams,
  type DistinctResult,
  type IngestMetricsResult,
  type MetricAggregateParams,
  type MetricsOverviewParams,
  type MetricsOverviewResult,
  type MetricAggregateResult,
  type MetricAggregationFn,
  type MetricHistogramValue,
  type MetricLabelParams,
  type MetricNamesParams,
  type MetricNamesResult,
  type MetricType,
  type MetricLabelResult,
  type MetricQueryParams,
  type MetricQueryResult,
  type MetricRecord,
  type StoredMetricRecord,
  type TopValuesParams,
  type TopValuesResult,
  type EngineCapabilities,
  type EngineType,
  type HasSessionsParams,
  type HealthStatus,
  type IngestResult,
  type IngestSpansResult,
  type UpsertTracesResult,
  type LatencyHistogramParams,
  type LatencyHistogramResult,
  type ListSessionsParams,
  type ListSessionsResult,
  type LogFacetField,
  type LogFacetsParams,
  type LogFacetsResult,
  type LogFilterParams,
  type LogHistogramParams,
  type LogHistogramResult,
  type LogLevel,
  type LogRecord,
  type MetadataFilter,
  type MetadataKeyOccurrence,
  type OperationStat,
  type OperationStatsParams,
  type QueryParams,
  type QueryResult,
  type ServiceDependencyResult,
  type ServiceHealthStat,
  type SessionSummary,
  type SpanConversation,
  type SpanConversationsParams,
  type SpanConversationsResult,
  type SpanConversationTurn,
  type SpanConversationTurnsParams,
  type SpanConversationTurnsResult,
  type SpanModel,
  type SpanModelsParams,
  type SpanTokenUsage,
  type SpanTokenUsageParams,
  type SpanConversationOpening,
  type SpanConversationOpeningsParams,
  type SpanAggregateGroup,
  type SpanAggregateParams,
  type SpanAggregateResult,
  type SpanAggregateSeriesPoint,
  type SpanHeatmap,
  type SpanHeatmapCell,
  type SpanHeatmapParams,
  type SpanAttributeKey,
  type SpanAttributeKeysParams,
  type SpanDurationRank,
  type SpanDurationRankParams,
  type SpanGroupDimension,
  type SpanKind,
  type SpanQueryParams,
  type SpanQueryResult,
  type SpanRecord,
  type SpanTimeseriesBucket,
  type SpanTimeseriesParams,
  type StoredLogRecord,
  type TextQuery,
  type TraceFacetParams,
  type TraceFacetValue,
  type TraceFacets,
  type TraceVolumeBucket,
  type TraceStatsParams,
  type TraceStatsResult,
  type TraceVolumeParams,
  type TraceQueryParams,
  type TraceQueryResult,
  type TraceQueryResultWithoutTotal,
  type TraceRecord,
  DeleteResult,
  DeleteSpansByTimeRangeParams,
  LogSampleParams,
  LogSampleResult,
} from '../core/types.js';

const NAME = 'ReferenceEngine';
const EMPTY_TEXT: TextQuery = { all: [], anyOf: [], none: [] };

const asList = <T>(v: T | T[] | undefined): T[] | undefined => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);

function inRange(t: number, p: { from: Date; to: Date; fromExclusive?: boolean; toExclusive?: boolean }): boolean {
  const from = p.from.getTime();
  const to = p.to.getTime();
  return (p.fromExclusive ? t > from : t >= from) && (p.toExclusive ? t < to : t <= to);
}

/** Root service of a trace summary, or its own service while the root is unknown. */
function rootServiceOf(t: TraceRecord): string {
  return t.rootServiceName ? t.rootServiceName : t.serviceName;
}

/** Non-empty values counted, count desc then byte order, cut to `limit`. */
function topFacetValues(values: (string | undefined)[], limit: number): TraceFacetValue[] {
  const counts = new Map<string, number>();
  for (const value of values) {
    if (value === undefined || value === '') continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || compareByteOrder(a.value, b.value))
    .slice(0, limit);
}

function toClause(f: MetadataFilter): FieldClause {
  const field = { metadata: f.key };
  switch (f.op) {
    case 'in':
    case 'not_in':
      return { field, op: f.op, values: f.values ?? [] };
    case 'exists':
    case 'not_exists':
      return { field, op: f.op };
    default:
      return { field, op: f.op, value: f.value ?? '' };
  }
}

/** D3 metadata semantics over `metadata` (logs) or one span attribute map. */
function filtersMatch(
  values: Record<string, unknown> | undefined,
  filters: MetadataFilter[] | undefined,
  text: TextQuery = EMPTY_TEXT,
  message = '',
): boolean {
  const numeric = (filters ?? []).filter(isNumericMetadataFilter);
  for (const f of numeric) {
    const actual = storedNumber(resolveMetadataPath(values, f.key));
    if (actual === null || !compareNumber(f.op as NumericOp, actual, numericFilterBound(f))) return false;
  }
  const query: LogSearchQuery = { text, fields: (filters ?? []).filter((f) => !isNumericMetadataFilter(f)).map(toClause) };
  if (!matchesLogSearch({ message, level: '', service: '', metadata: values ?? null }, query)) return false;
  for (const f of filters ?? []) {
    // include_missing: false on a value exclusion also requires the key to resolve.
    if ((f.op === 'not_equals' || f.op === 'not_in') && f.include_missing === false) {
      if (resolveMetadataPath(values, f.key) === undefined) return false;
    }
  }
  return true;
}

const RESOURCE_PREFIX = 'resource.';

/**
 * Span attribute filters (Wave D ruling C2): a key starting with `resource.`
 * reads `resourceAttributes` with the rest of the key, any other key reads
 * `attributes`; every filter must hold.
 */
function spanFiltersMatch(span: SpanRecord, filters: MetadataFilter[] | undefined): boolean {
  const attributes: MetadataFilter[] = [];
  const resource: MetadataFilter[] = [];
  for (const f of filters ?? []) {
    if (f.key.startsWith(RESOURCE_PREFIX) && f.key.length > RESOURCE_PREFIX.length) {
      resource.push({ ...f, key: f.key.slice(RESOURCE_PREFIX.length) });
    } else {
      attributes.push(f);
    }
  }
  return filtersMatch(span.attributes, attributes) && filtersMatch(span.resourceAttributes, resource);
}

/** A span's value for one group-by dimension: the field, or the attribute's scalar text; null when it has none. */
function spanGroupValue(span: SpanRecord, dim: SpanGroupDimension): string | null {
  if ('field' in dim) {
    switch (dim.field) {
      case 'service': return span.serviceName;
      case 'operation': return span.operationName;
      case 'kind': return span.kind ?? null;
      case 'status': return span.statusCode ?? 'UNSET';
    }
  }
  const key = dim.attribute;
  const resource = key.startsWith(RESOURCE_PREFIX) && key.length > RESOURCE_PREFIX.length;
  const source = resource ? span.resourceAttributes : span.attributes;
  return metadataValueText(resolveMetadataPath(source, resource ? key.slice(RESOURCE_PREFIX.length) : key)) ?? null;
}

function hostnameOf(log: LogRecord): string | undefined {
  const fromMetadata = log.metadata?.hostname;
  return typeof fromMetadata === 'string' ? fromMetadata : log.hostname;
}

/** A legacy `attributes` filter label: the literal attribute key (dots included), string values only. */
function metricLabel(metric: MetricRecord, key: string): string | undefined {
  const attributes = metric.attributes;
  if (!attributes || !Object.prototype.hasOwnProperty.call(attributes, key)) return undefined;
  const value = attributes[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * 1.8 attribute ref: a literal key (dots included) of `attributes` (metric
 * scope) or `resourceAttributes` (resource scope).
 */
function metricAttrValue(metric: MetricRecord, ref: MetricAttrRef): { present: boolean; value: unknown } {
  const map = ref.scope === 'resource' ? metric.resourceAttributes : metric.attributes;
  if (!map || typeof map !== 'object' || !Object.prototype.hasOwnProperty.call(map, ref.key)) return { present: false, value: undefined };
  const value = map[ref.key];
  // A JSON null counts as a missing key.
  return value === null || value === undefined ? { present: false, value: undefined } : { present: true, value };
}

/** Text form: strings as they are, numbers and booleans as JSON scalars (200, true), anything else none. */
function metricAttrText(metric: MetricRecord, ref: MetricAttrRef): string | undefined {
  const { value } = metricAttrValue(metric, ref);
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return undefined;
}

/** Plain decimal numbers only (no Infinity, NaN, hex or blanks). */
const NUMERIC_TEXT_RE = /^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$/;

function numericText(text: string | undefined): number | undefined {
  return text !== undefined && NUMERIC_TEXT_RE.test(text) ? Number(text) : undefined;
}

/**
 * 1.8 attribute filter: eq/neq/in/nin compare the text form (neq and nin
 * also match a missing key), exists/notExists test the key, gte/lt compare
 * the number the text form parses to (booleans, objects and text that is
 * not a plain number never match).
 */
function metricAttrFilterMatches(metric: MetricRecord, filter: MetricAttrFilter): boolean {
  const values = filter.values ?? [];
  const text = metricAttrText(metric, filter);
  switch (filter.op) {
    case 'eq':
      return values.length > 0 && text === values[0];
    case 'neq':
      return values.length === 0 || text !== values[0];
    case 'in':
      return text !== undefined && values.includes(text);
    case 'nin':
      return text === undefined || !values.includes(text);
    case 'exists':
      return metricAttrValue(metric, filter).present;
    case 'notExists':
      return !metricAttrValue(metric, filter).present;
    case 'gte':
    case 'lt': {
      const threshold = numericText(values[0]);
      const n = typeof metricAttrValue(metric, filter).value === 'boolean' ? undefined : numericText(text);
      if (threshold === undefined || n === undefined) return false;
      return filter.op === 'gte' ? n >= threshold : n < threshold;
    }
    default:
      throw new Error(`${NAME}: unsupported metric attribute filter op ${String((filter as MetricAttrFilter).op)}`);
  }
}

const METRIC_INTERVAL_MS: Record<AggregationInterval, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '6h': 21_600_000,
  '1d': 86_400_000,
  '1w': 604_800_000,
};

function aggregatePoints(points: StoredMetricRecord[], aggregation: MetricAggregationFn): number {
  const values = points.map((p) => p.value);
  switch (aggregation) {
    case 'sum':
      return values.reduce((a, b) => a + b, 0);
    case 'count':
      return values.length;
    case 'avg':
      return values.reduce((a, b) => a + b, 0) / values.length;
    case 'min':
      return Math.min(...values);
    case 'max':
      return Math.max(...values);
    default:
      throw new Error(`${NAME}: unsupported metric aggregation ${aggregation}`);
  }
}

/** The grid id of a point stored on a canonical grid, or undefined. */
function histogramGrid(p: StoredMetricRecord): string | undefined {
  const g = p.histogramData?.grid;
  return typeof g === 'string' && g !== '' ? g : undefined;
}

/**
 * The buckets of a point, or undefined when it has none (ignored by hist_*):
 * a grid point (grid id + non-empty bucket_counts, bounds []) or explicit
 * buckets (bucket_counts.length = explicit_bounds.length + 1).
 */
function explicitHistogram(p: StoredMetricRecord): MetricHistogramValue | undefined {
  const h = p.histogramData;
  if (!h || !Array.isArray(h.bucket_counts)) return undefined;
  const grid = histogramGrid(p);
  if (grid !== undefined) {
    if (h.bucket_counts.length === 0) return undefined;
    return { bounds: [], grid, counts: h.bucket_counts, sum: h.sum ?? 0, count: h.count ?? 0 };
  }
  if (!Array.isArray(h.explicit_bounds)) return undefined;
  if (h.bucket_counts.length !== h.explicit_bounds.length + 1) return undefined;
  return { bounds: h.explicit_bounds, counts: h.bucket_counts, sum: h.sum ?? 0, count: h.count ?? 0 };
}

/** Same merge class: same grid id and counts length, or no grid and identical bounds. */
function sameMergeClass(a: MetricHistogramValue, b: MetricHistogramValue): boolean {
  if (a.grid !== undefined || b.grid !== undefined) return a.grid === b.grid && a.counts.length === b.counts.length;
  return a.bounds.length === b.bounds.length && a.bounds.every((x, i) => x === b.bounds[i]);
}

/**
 * hist_last / hist_sum over the points of one bucket and group. The pick is
 * the latest point (by time); hist_sum adds up the points of the pick's merge
 * class (identical explicit bounds, or the same grid id and counts length)
 * and skips the rest.
 */
function aggregateHistograms(points: StoredMetricRecord[], aggregation: 'hist_last' | 'hist_sum'): MetricHistogramValue {
  const hs = points
    .map((p) => ({ time: p.time.getTime(), h: explicitHistogram(p)! }))
    .sort((a, b) => a.time - b.time);
  const pick = hs[hs.length - 1].h;
  if (aggregation === 'hist_last') return structuredClone(pick);
  const same = hs.filter((x) => sameMergeClass(x.h, pick)).map((x) => x.h);
  return {
    bounds: [...pick.bounds],
    ...(pick.grid !== undefined ? { grid: pick.grid } : {}),
    counts: pick.counts.map((_, i) => same.reduce((acc, h) => acc + h.counts[i], 0)),
    sum: same.reduce((acc, h) => acc + h.sum, 0),
    count: same.reduce((acc, h) => acc + h.count, 0),
  };
}

/** Built-in columns topValues and distinct accept (the translators' ALLOWED_COLUMNS). */
const BUILTIN_FIELD_READERS: Record<string, (log: StoredLogRecord) => string | undefined> = {
  service: (log) => log.service,
  level: (log) => log.level,
  message: (log) => log.message,
  trace_id: (log) => log.traceId,
  span_id: (log) => log.spanId,
  project_id: (log) => log.projectId,
};

function assertNoClientOnlyParams(params: object, method: string): void {
  if ('matchNothing' in params) throw new Error(`${method}: matchNothing must be answered by the client, never sent to an engine`);
}

function logMatches(log: StoredLogRecord, p: LogFilterParams): boolean {
  if (p.projectId !== GLOBAL_SCOPE && !asList(p.projectId)!.includes(log.projectId)) return false;
  if (!inRange(log.time.getTime(), p)) return false;
  const services = asList(p.service);
  if (services && !services.includes(log.service)) return false;
  const levels = asList(p.level);
  if (levels && !levels.includes(log.level)) return false;
  const host = hostnameOf(log);
  const hosts = asList(p.hostname);
  if (hosts && (host === undefined || !hosts.includes(host))) return false;
  if (p.traceId !== undefined && log.traceId !== p.traceId) return false;
  if (p.sessionId !== undefined && log.sessionId !== p.sessionId) return false;
  if (p.spanId !== undefined && log.spanId !== p.spanId) return false;
  const ex = p.exclude;
  if (ex?.service && ex.service.includes(log.service)) return false;
  if (ex?.level && ex.level.includes(log.level)) return false;
  // A hostname exclusion keeps logs without a hostname.
  if (ex?.hostname && host !== undefined && ex.hostname.includes(host)) return false;
  if (p.expression && !expressionMatches(log, p.expression)) return false;
  return filtersMatch(log.metadata, p.metadataFilters, p.textQuery ?? EMPTY_TEXT, log.message);
}

function expressionMatches(log: StoredLogRecord, node: CompiledNode): boolean {
  switch (node.kind) {
    case 'and':
      return node.nodes.every((child) => expressionMatches(log, child));
    case 'or':
      return node.nodes.some((child) => expressionMatches(log, child));
    case 'not':
      return !expressionMatches(log, node.node);
    case 'text':
      return matchesLogSearch(
        { message: log.message, level: '', service: '' },
        { text: { all: [node.term], anyOf: [], none: [] }, fields: [] },
      );
    case 'builtin': {
      const value = typedValue(log, node.field);
      return value !== undefined && node.values.includes(value);
    }
    case 'metadata':
      return filtersMatch(log.metadata, [node.filter]);
    case 'regex': {
      const { field } = node;
      const subject =
        field !== 'message' && 'builtin' in field
          ? typedValue(log, field.builtin)
          : regexSubject({ message: log.message, level: '', service: '', metadata: log.metadata }, field);
      return subject !== undefined && new RegExp(toJs(node.regex)).test(subject);
    }
  }
}

function typedValue(log: StoredLogRecord, field: BuiltinField): string | undefined {
  return field === 'hostname' ? hostnameOf(log) : (log[field] ?? undefined);
}

/** The text form a facet counts for one log; undefined when the log has none. */
function facetValue(log: StoredLogRecord, field: LogFacetField): string | undefined {
  if ('builtin' in field) {
    if (field.builtin === 'hostname') return hostnameOf(log);
    return field.builtin === 'level' ? log.level : log.service;
  }
  return metadataValueText(resolveMetadataPath(log.metadata, field.metadata));
}

function compareLogs(a: StoredLogRecord, b: StoredLogRecord): number {
  return a.time.getTime() - b.time.getTime() || compareByteOrder(a.id, b.id);
}

const SPAN_SORT_KEYS: Record<string, (s: SpanRecord) => number | string> = {
  start_time: (s) => s.startTime.getTime(),
  end_time: (s) => s.endTime.getTime(),
  duration_ms: (s) => s.durationMs,
  service_name: (s) => s.serviceName,
  operation_name: (s) => s.operationName,
};

function compareValues(a: number | string, b: number | string): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return compareByteOrder(String(a), String(b));
}

/** PostgreSQL `percentile_cont`: linear interpolation over the sorted values. */
function percentileCont(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const position = fraction * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function page<T>(rows: T[], limit: number | undefined, offset: number | undefined) {
  const l = limit ?? 50;
  const o = offset ?? 0;
  const slice = rows.slice(o, o + l);
  return { rows: slice, total: rows.length, hasMore: o + slice.length < rows.length, limit: l, offset: o };
}

/** Counts, errors and summed duration of spans by their sample weight (1 when absent). */
function weighSpans(spans: SpanRecord[]): { count: number; errorCount: number; sumMs: number; estimated: boolean } {
  const out = { count: 0, errorCount: 0, sumMs: 0, estimated: false };
  for (const s of spans) {
    const weight = s.sampleWeight ?? 1;
    out.count += weight;
    out.sumMs += weight * s.durationMs;
    if (s.statusCode === 'ERROR') out.errorCount += weight;
    if (weight > 1) out.estimated = true;
  }
  return out;
}

/** Spans ordered by `time`, then trace id in byte order. */
const spanOrder = (a: SpanRecord, b: SpanRecord): number =>
  a.time.getTime() - b.time.getTime() || compareByteOrder(a.traceId, b.traceId);

/** spanOrder, then the project: the first turn of a conversation read over several projects. */
const turnSpanOrder = (a: SpanRecord, b: SpanRecord): number => spanOrder(a, b) || compareByteOrder(a.projectId, b.projectId);

/** A conversation turn: one trace of one project. */
const turnKey = (s: SpanRecord): string => JSON.stringify([s.projectId, s.traceId]);

/** Model calls, their tokens and the error spans of the spans of a conversation. */
function conversationTotals(spans: SpanRecord[]): { calls: number; inputTokens: number; outputTokens: number; errors: number } {
  const out = { calls: 0, inputTokens: 0, outputTokens: 0, errors: 0 };
  for (const s of spans) {
    if (s.statusCode === 'ERROR') out.errors += 1;
    if (!isModelCall(s.attributes)) continue;
    out.calls += 1;
    out.inputTokens += callTokens(s.attributes, 'input');
    out.outputTokens += callTokens(s.attributes, 'output');
  }
  return out;
}

export class ReferenceEngine {
  private logs: StoredLogRecord[] = [];
  private spans: SpanRecord[] = [];
  private metrics: StoredMetricRecord[] = [];
  private traces = new Map<string, TraceRecord>();
  private nextId = 1;
  private rankShift = 0;

  /**
   * The same engine over the same spans whose percentiles are read some ranks
   * below (-1) or above (1) the exact one: the two ends between which an
   * approximate percentile may lie.
   */
  shifted(direction: -1 | 1): ReferenceEngine {
    return Object.assign(Object.create(this) as ReferenceEngine, { rankShift: direction });
  }

  private percentile(sorted: number[], fraction: number): number {
    if (this.rankShift === 0 || sorted.length < 2) return percentileCont(sorted, fraction);
    const shift = (this.rankShift * (1.5 + sorted.length / 100)) / (sorted.length - 1);
    return percentileCont(sorted, Math.min(1, Math.max(0, fraction + shift)));
  }

  async connect(): Promise<void> {}

  async disconnect(): Promise<void> {}

  async initialize(): Promise<void> {}

  getCapabilities(): EngineCapabilities {
    return {
      engine: 'reference' as unknown as EngineType,
      supportsFullTextSearch: true,
      supportsAggregations: true,
      supportsStreaming: false,
      supportsTransactions: false,
      maxBatchSize: 100_000,
      nativeCompression: false,
      nativeTiering: false,
      supportedOperators: [],
      supportedIntervals: [],
    };
  }

  /** Every regex runs in memory: nothing a server could refuse. */
  async regexProblem(): Promise<string | null> {
    return null;
  }

  async healthCheck(): Promise<HealthStatus> {
    return { status: 'healthy', engine: 'reference' as unknown as EngineType, connected: true, responseTimeMs: 0 };
  }

  // --------------------------------------------------------------------------
  // Logs
  // --------------------------------------------------------------------------

  async ingest(logs: LogRecord[]): Promise<IngestResult> {
    for (const log of logs) {
      const id = log.id ?? `00000000-0000-4000-8000-${(this.nextId++).toString(16).padStart(12, '0')}`;
      this.logs.push({ ...structuredClone(log), id });
    }
    return { ingested: logs.length, failed: 0, durationMs: 0 };
  }

  private matchLogs(params: LogFilterParams & { filters?: unknown[]; cursor?: string }, method: string): StoredLogRecord[] {
    assertNoClientOnlyParams(params, method);
    if (params.filters && params.filters.length > 0) throw new Error(`${NAME} does not support legacy filters`);
    if (params.cursor !== undefined) throw new Error(`${NAME} does not support cursors`);
    return this.logs.filter((log) => logMatches(log, params));
  }

  async query(params: QueryParams): Promise<QueryResult<StoredLogRecord>> {
    const rows = this.matchLogs(params, 'query').sort(compareLogs);
    if (params.sortOrder !== 'asc') rows.reverse();
    const { rows: logs, ...rest } = page(rows, params.limit, params.offset);
    return { logs: structuredClone(logs), ...rest };
  }

  async count(params: CountParams): Promise<CountResult> {
    return { count: this.matchLogs(params, 'count').length };
  }

  async countEstimate(params: CountParams): Promise<CountResult> {
    return { count: this.matchLogs(params, 'countEstimate').length };
  }

  /** Text values of `field` over the logs of the top values / distinct scope (S5 text, empty skipped). */
  private fieldValues(params: TopValuesParams | DistinctParams): { value: string; time: Date }[] {
    const field = params.field;
    const read = BUILTIN_FIELD_READERS[field];
    if (!read && !(field.startsWith('metadata.') && field.length > 'metadata.'.length)) {
      throw new Error(`${NAME}: unsupported field ${field}`);
    }
    const key = field.slice('metadata.'.length);
    const out: { value: string; time: Date }[] = [];
    for (const log of this.logs) {
      if (!logMatches(log, params)) continue;
      const value = read ? read(log) : metadataValueText(resolveMetadataPath(log.metadata, key));
      if (value === undefined || value === '') continue;
      out.push({ value, time: log.time });
    }
    return out;
  }

  async topValues(params: TopValuesParams): Promise<TopValuesResult> {
    const groups = new Map<string, { count: number; lastSeen: number }>();
    for (const { value, time } of this.fieldValues(params)) {
      const group = groups.get(value);
      if (group) {
        group.count++;
        group.lastSeen = Math.max(group.lastSeen, time.getTime());
      } else {
        groups.set(value, { count: 1, lastSeen: time.getTime() });
      }
    }
    const rows = [...groups]
      .map(([value, g]) => ({
        value,
        count: g.count,
        ...(params.includeLastSeen ? { lastSeen: new Date(g.lastSeen).toISOString() } : {}),
      }))
      .sort((a, b) => b.count - a.count || compareByteOrder(a.value, b.value));
    return { values: params.limit ? rows.slice(0, params.limit) : rows };
  }

  async distinct(params: DistinctParams): Promise<DistinctResult> {
    const values = [...new Set(this.fieldValues(params).map((v) => v.value))].sort(compareByteOrder);
    return { values: params.limit ? values.slice(0, params.limit) : values };
  }

  async histogram(params: LogHistogramParams): Promise<LogHistogramResult> {
    const b = params.bucketSeconds * 1000;
    const groups = new Map<string, { time: Date; level: LogLevel; count: number }>();
    for (const log of this.matchLogs(params, 'histogram')) {
      const start = Math.floor(log.time.getTime() / b) * b;
      const key = `${start}|${log.level}`;
      const group = groups.get(key);
      if (group) group.count++;
      else groups.set(key, { time: new Date(start), level: log.level, count: 1 });
    }
    return zeroFillHistogram(params, [...groups.values()]);
  }

  async facets(params: LogFacetsParams): Promise<LogFacetsResult> {
    // Newest scanLimit logs of each project in the window (time, then id,
    // descending), then the filters, then the newest sampleSize of those.
    this.matchLogs(params, 'facets');
    const window = {
      from: params.from,
      to: params.to,
      ...(params.fromExclusive !== undefined ? { fromExclusive: params.fromExclusive } : {}),
      ...(params.toExclusive !== undefined ? { toExclusive: params.toExclusive } : {}),
    };
    const projects = params.projectId === GLOBAL_SCOPE
      ? [GLOBAL_SCOPE]
      : [...new Set(Array.isArray(params.projectId) ? params.projectId : [params.projectId])];
    const scanned = projects.flatMap((projectId) =>
      this.logs.filter((log) => logMatches(log, { ...window, projectId } as LogFilterParams)).sort(compareLogs).reverse()
        .slice(0, params.scanLimit ?? FACETS_SCAN_LIMIT));
    const rows = scanned.filter((log) => logMatches(log, params)).sort(compareLogs).reverse()
      .slice(0, params.sampleSize ?? FACETS_SAMPLE_SIZE);
    const limit = params.limit ?? FACETS_DEFAULT_LIMIT;
    const facets = params.fields.map((field) => {
      const counts = new Map<string, number>();
      let present = 0;
      for (const log of rows) {
        const value = facetValue(log, field);
        if (value === undefined || value === '') continue;
        present++;
        counts.set(value, (counts.get(value) ?? 0) + 1);
      }
      return buildFacet(field, [...counts].map(([value, count]) => ({ value, count })), present, limit);
    });
    return { facets, sampleSize: rows.length };
  }

  async sampleLogs(params: LogSampleParams): Promise<LogSampleResult> {
    this.matchLogs(params, 'sampleLogs');
    const matching = (windows: SampleWindow[] | undefined): StoredLogRecord[] =>
      this.logs.filter((log) => {
        const at = log.time.getTime();
        return (!windows || windows.some((w) => at >= w.from && at < w.to)) && logMatches(log, params);
      });
    const key = (id: string, seed: number): string => id.slice(sampleOrderAt(seed)) + id.slice(0, sampleOrderAt(seed));
    return runLogSample(params, {
      volume: async () => ({ rows: this.logs.filter((log) => logMatches(log, sampleScope(params))).length, exact: true }),
      count: async (windows) => matching(windows).length,
      rows: async (windows, size, seed) =>
        matching(windows)
          .map((log) => ({ log, k: key(log.id, seed) }))
          .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0))
          .slice(0, size)
          .map(({ log }) => ({
            id: log.id,
            time: new Date(log.time),
            service: log.service,
            level: log.level,
            message: Array.from(log.message).slice(0, LOG_SAMPLE_MESSAGE_CHARS).join(''),
          })),
    });
  }

  async discoverMetadataKeys(params: DiscoverMetadataKeysParams): Promise<MetadataKeyOccurrence[]> {
    assertNoClientOnlyParams(params, 'discoverMetadataKeys');
    const projects = asList(params.projectId)!;
    const sample = this.logs
      .filter((log) => projects.includes(log.projectId) && inRange(log.time.getTime(), params)
        && (params.service === undefined || asList(params.service)!.includes(log.service))
        && (params.minutes === undefined || params.minutes.some((m) => Math.floor(m.getTime() / 60_000) === Math.floor(log.time.getTime() / 60_000))))
      .sort((a, b) => compareLogs(b, a))
      .slice(0, params.sampleSize ?? DISCOVER_DEFAULT_SAMPLE_SIZE);
    return countMetadataKeys(sample.map((log) => log.metadata), params.depth);
  }

  async getServiceActivity(params: ServiceActivityParams): Promise<ServiceActivityResult> {
    const { projects, from, to, minutes, limit } = normalizeServiceActivity(params);
    const rows = this.logs
      .filter((log) => projects.includes(log.projectId) && log.time >= from && log.time < to)
      .map((log) => ({ service: log.service, minute: Math.floor(log.time.getTime() / 60_000) * 60_000 }));
    return { services: assembleServiceActivity(rows, { minutes, limit }), complete: true };
  }

  /** Logs of the project in range with a non-empty session id (plan D6). */
  private sessionLogs(params: { projectId: string | string[]; from: Date; to: Date; service?: string }): StoredLogRecord[] {
    const projects = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    return this.logs.filter((log) =>
      projects.includes(log.projectId)
      && inRange(log.time.getTime(), params)
      && typeof log.sessionId === 'string'
      && log.sessionId !== ''
      && (params.service === undefined || log.service === params.service));
  }

  async listSessions(params: ListSessionsParams): Promise<ListSessionsResult> {
    // Grouped by (project, session id): the same id in two projects is two sessions.
    const groups = new Map<string, SessionSummary>();
    for (const log of this.sessionLogs(params)) {
      const id = log.sessionId!;
      const key = JSON.stringify([log.projectId, id]);
      const time = log.time.getTime();
      const isError = log.level === 'error' || log.level === 'critical' ? 1 : 0;
      const group = groups.get(key);
      if (!group) {
        groups.set(key, {
          projectId: log.projectId, sessionId: id, service: log.service, firstEvent: new Date(time), lastEvent: new Date(time), eventCount: 1, errorCount: isError,
        });
        continue;
      }
      if (compareByteOrder(log.service, group.service) < 0) group.service = log.service;
      if (time < group.firstEvent.getTime()) group.firstEvent = new Date(time);
      if (time > group.lastEvent.getTime()) group.lastEvent = new Date(time);
      group.eventCount++;
      group.errorCount += isError;
    }
    const order = (a: { lastEvent: Date; sessionId: string; projectId: string }, b: { lastEvent: Date; sessionId: string; projectId: string }): number =>
      b.lastEvent.getTime() - a.lastEvent.getTime()
      || compareByteOrder(a.sessionId, b.sessionId)
      || compareByteOrder(a.projectId, b.projectId);
    let rows = [...groups.values()].sort(order);
    if (params.cursor !== undefined) {
      const after = decodeSessionCursor(params.cursor);
      rows = rows.filter((r) => order(after, r) < 0);
    }
    const fetched = rows.slice(0, params.limit + 1);
    const sessions = fetched.slice(0, params.limit);
    const tail = sessions[sessions.length - 1];
    return fetched.length > params.limit
      ? { sessions, nextCursor: encodeSessionCursor(tail.lastEvent, tail.sessionId, tail.projectId) }
      : { sessions };
  }

  async hasSessions(params: HasSessionsParams): Promise<boolean> {
    return this.sessionLogs(params).length > 0;
  }

  // --------------------------------------------------------------------------
  // Spans and traces
  // --------------------------------------------------------------------------

  async ingestSpans(spans: SpanRecord[]): Promise<IngestSpansResult> {
    for (const span of spans) this.spans.push({ ...structuredClone(span), sampleWeight: span.sampleWeight ?? 1, durationUs: spanDurationUs(span) });
    return { ingested: spans.length, failed: 0, durationMs: 0 };
  }

  async upsertTrace(trace: TraceRecord): Promise<void> {
    await this.upsertTraces([trace]);
  }

  async upsertTraces(traces: TraceRecord[]): Promise<UpsertTracesResult> {
    for (const trace of traces) {
      const key = `${trace.projectId}|${trace.traceId}`;
      const prev = this.traces.get(key);
      this.traces.set(key, structuredClone(prev ? mergeTraceSummary(prev, trace) : trace));
    }
    return { refused: 0 };
  }

  async getTraceById(traceId: string, projectId: string | string[]): Promise<TraceRecord | null> {
    const projects = Array.isArray(projectId) ? projectId : [projectId];
    const parts = projects.flatMap((p) => {
      const trace = this.traces.get(`${p}|${traceId}`);
      return trace ? [structuredClone(trace)] : [];
    });
    return mergeTraceSummaries(parts);
  }

  async getSpansByTraceId(traceId: string, projectId: string | string[], opts?: { limit?: number }): Promise<SpanRecord[]> {
    const projects = Array.isArray(projectId) ? projectId : [projectId];
    // One per span id: the copy stored last (later in this.spans) wins.
    const bySpanId = new Map<string, SpanRecord>();
    for (const s of this.spans) {
      if (s.traceId === traceId && projects.includes(s.projectId)) bySpanId.set(s.spanId, s);
    }
    const rows = [...bySpanId.values()];
    rows.sort((a, b) => a.startTime.getTime() - b.startTime.getTime() || compareByteOrder(a.spanId, b.spanId));
    return (opts?.limit !== undefined ? rows.slice(0, opts.limit) : rows).map(readSpan);
  }

  /**
   * The spans matching every span filter (sort and paging aside), shared by
   * querySpans and the span analytics methods: `time` in range, project,
   * organization, trace, service, operation, kind, status, inclusive
   * duration bounds and attribute filters.
   */
  private matchSpans(params: SpanQueryParams): SpanRecord[] {
    const projects = asList(params.projectId);
    const orgs = asList(params.organizationId);
    const traces = asList(params.traceId);
    const services = asList(params.serviceName);
    const operations = asList(params.operationName);
    const kinds = asList(params.kind);
    const statuses = asList(params.statusCode);
    return this.spans.filter((s) =>
      (!projects || projects.includes(s.projectId))
      && (!orgs || (s.organizationId !== undefined && orgs.includes(s.organizationId)))
      && inRange(s.time.getTime(), params)
      && (!traces || traces.includes(s.traceId))
      && (!services || services.includes(s.serviceName))
      && (!operations || operations.includes(s.operationName))
      && (!kinds || (s.kind !== undefined && kinds.includes(s.kind)))
      && (!statuses || statuses.includes(s.statusCode ?? 'UNSET'))
      && (params.minDurationMs === undefined || s.durationMs >= params.minDurationMs)
      && (params.maxDurationMs === undefined || s.durationMs <= params.maxDurationMs)
      && satisfiesComparisons(readSpanDurationMs(s.durationMs, s.durationUs), params.durationComparisons)
      && spanFiltersMatch(s, params.attributeFilters));
  }

  /**
   * Groups the matching spans by their dimension values (attribute text or
   * null), exact percentiles, ordered by the measure descending then the
   * values in byte order with null last; totalGroups capped.
   */
  async aggregateSpans(params: SpanAggregateParams): Promise<SpanAggregateResult> {
    const groupBy = params.groupBy ?? [];
    const orderBy = params.orderBy ?? 'count';
    const groups = new Map<string, { values: Array<string | null>; spans: SpanRecord[] }>();
    for (const span of this.matchSpans(params)) {
      const values = groupBy.map((dim) => spanGroupValue(span, dim));
      const key = JSON.stringify(values);
      let group = groups.get(key);
      if (!group) {
        group = { values, spans: [] };
        groups.set(key, group);
      }
      group.spans.push(span);
    }
    const only = params.onlyGroups && new Set(params.onlyGroups.map((values) => JSON.stringify(values)));
    const kept = [...groups].filter(([key, g]) => (!only || only.has(key)) && g.spans.length >= (params.minStored ?? 1));
    const rows: SpanAggregateGroup[] = kept.map(([, g]) => {
      const sorted = g.spans.map((s) => s.durationMs).sort((a, b) => a - b);
      const { count, errorCount, sumMs, estimated } = weighSpans(g.spans);
      return {
        values: g.values,
        count,
        errorCount,
        stored: g.spans.length,
        estimated,
        avgMs: sumMs / count,
        p50Ms: this.percentile(sorted, 0.5),
        p95Ms: this.percentile(sorted, 0.95),
        p99Ms: this.percentile(sorted, 0.99),
        sumMs,
      };
    });
    const measure = (g: SpanAggregateGroup): number =>
      orderBy === 'errorRate' ? g.errorCount / g.count : g[orderBy];
    const direction = params.orderDirection === 'asc' ? -1 : 1;
    rows.sort((a, b) => direction * (measure(b) - measure(a)) || compareSpanGroupValues(a.values, b.values));
    const top = rows.slice(0, params.limit ?? SPAN_AGGREGATE_DEFAULT_LIMIT);
    return {
      groups: params.bucketSeconds === undefined ? top : attachSpanSeries(top, this.spanSeriesPoints(params, groupBy, params.bucketSeconds)),
      totalGroups: Math.min(rows.length, SPAN_AGGREGATE_TOTAL_GROUPS_CAP),
      percentiles: 'exact',
      estimated: top.some((g) => g.estimated),
    };
  }

  /** The spans of a conversation read, by conversation id: project, `time` range and services as in the engines. */
  private conversationSpans(
    params: { projectId: string | string[]; from: Date; to: Date; service?: string[] },
  ): Array<{ id: string; span: SpanRecord }> {
    const projects = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const out: Array<{ id: string; span: SpanRecord }> = [];
    for (const span of this.spans) {
      if (!projects.includes(span.projectId) || !inRange(span.time.getTime(), params)) continue;
      if (params.service && !params.service.includes(span.serviceName)) continue;
      const id = conversationIdOf(span.attributes);
      if (id !== null) out.push({ id, span });
    }
    return out;
  }

  async getSpanConversations(params: SpanConversationsParams): Promise<SpanConversationsResult> {
    const sortBy = params.sortBy ?? 'lastAt';
    const needle = params.search?.toLowerCase();
    const groups = new Map<string, SpanRecord[]>();
    for (const { id, span } of this.conversationSpans({ ...params, service: asList(params.service) })) {
      if (needle && !id.toLowerCase().includes(needle)) continue;
      const list = groups.get(id);
      if (list) list.push(span);
      else groups.set(id, [span]);
    }
    // One conversation per id across the projects read; a turn is a (project, trace).
    const rows: SpanConversation[] = [...groups].map(([id, spans]) => {
      const first = spans.reduce((a, b) => (turnSpanOrder(b, a) < 0 ? b : a));
      return {
        id,
        turns: new Set(spans.map((s) => turnKey(s))).size,
        ...conversationTotals(spans),
        firstAt: new Date(first.time.getTime()),
        lastAt: new Date(Math.max(...spans.map((s) => s.time.getTime()))),
        firstTraceId: first.traceId,
        firstProjectId: first.projectId,
        projectIds: [...new Set(spans.map((s) => s.projectId))].sort(compareByteOrder),
        sampled: spans.some((s) => (s.sampleWeight ?? 1) > 1),
      };
    });
    const hasService = asList(params.hasService);
    const kept = rows.filter((c) => {
      const spans = groups.get(c.id)!;
      if (hasService && !spans.some((s) => hasService.includes(s.serviceName))) return false;
      if (params.model && !spans.some((s) => isBilledCall(s.attributes) && modelOf(s.attributes) === params.model)) return false;
      return !params.hasErrors || c.errors > 0;
    });
    const measure = (c: SpanConversation): number =>
      sortBy === 'lastAt' ? c.lastAt.getTime() : sortBy === 'tokens' ? c.inputTokens + c.outputTokens : c[sortBy];
    const direction = params.sortOrder === 'asc' ? 1 : -1;
    kept.sort((a, b) => direction * (measure(a) - measure(b)) || compareByteOrder(a.id, b.id));
    const offset = params.offset ?? 0;
    return {
      conversations: kept.slice(offset, offset + (params.limit ?? SPAN_CONVERSATIONS_DEFAULT_LIMIT)),
      total: Math.min(kept.length, SPAN_AGGREGATE_TOTAL_GROUPS_CAP),
    };
  }

  async getSpanConversationOpenings(params: SpanConversationOpeningsParams): Promise<SpanConversationOpening[]> {
    const calls = this.conversationSpans(params)
      .filter(({ id, span }) => params.conversationIds.includes(id) && params.traceIds.includes(span.traceId) && isModelCall(span.attributes))
      .sort((a, b) => a.span.time.getTime() - b.span.time.getTime() || compareByteOrder(a.span.spanId, b.span.spanId));
    const taken = new Map<string, number>();
    return calls.flatMap(({ id, span }) => {
      const key = JSON.stringify([span.projectId, id]);
      const n = taken.get(key) ?? 0;
      if (n >= SPAN_CONVERSATION_OPENING_CALLS) return [];
      taken.set(key, n + 1);
      return [{ conversationId: id, projectId: span.projectId, traceId: span.traceId, attributes: span.attributes, events: span.events }];
    });
  }

  async getSpanTokenUsage(params: SpanTokenUsageParams): Promise<SpanTokenUsage[]> {
    const rows = new Map<string, SpanTokenUsage>();
    for (const { id, span } of this.conversationSpans({ ...params, service: asList(params.service) })) {
      if (!params.conversationIds.includes(id) || !isBilledCall(span.attributes)) continue;
      const { contextInput, missingUsage, cacheOutsideInput, ...tokens } = billedTokens(span.attributes);
      const group = {
        conversationId: id,
        projectId: span.projectId,
        traceId: params.groupByTrace ? span.traceId : null,
        model: modelOf(span.attributes),
        provider: providerOf(span.attributes),
        day: span.time.toISOString().slice(0, 10),
        contextBand: params.contextThresholds.filter((t) => contextInput > t).length,
      };
      const key = JSON.stringify(group);
      const row = rows.get(key) ?? {
        ...group,
        calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
        hasUnpricedTokens: false, callsWithoutUsage: 0, cacheOutsideInput: false,
      };
      row.calls += 1;
      row.inputTokens += tokens.inputTokens;
      row.outputTokens += tokens.outputTokens;
      row.cacheReadTokens += tokens.cacheReadTokens;
      row.cacheWriteTokens += tokens.cacheWriteTokens;
      row.hasUnpricedTokens ||= tokens.hasUnpricedTokens;
      row.callsWithoutUsage += missingUsage ? 1 : 0;
      row.cacheOutsideInput ||= cacheOutsideInput;
      rows.set(key, row);
    }
    return [...rows.values()];
  }

  async getSpanModels(params: SpanModelsParams): Promise<SpanModel[]> {
    const projects = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const rows = new Map<string, SpanModel>();
    for (const span of this.spans) {
      if (!projects.includes(span.projectId) || !inRange(span.time.getTime(), params) || !isBilledCall(span.attributes)) continue;
      const model = modelOf(span.attributes);
      if (model === null) continue;
      const provider = providerOf(span.attributes);
      const key = JSON.stringify([provider, model]);
      const row = rows.get(key) ?? { provider, model, calls: 0 };
      row.calls += 1;
      rows.set(key, row);
    }
    return [...rows.values()];
  }

  async getSpanConversationTurns(params: SpanConversationTurnsParams): Promise<SpanConversationTurnsResult> {
    // A turn is a (project, trace): the same trace id in two projects is two turns.
    const byTrace = new Map<string, SpanRecord[]>();
    for (const { id, span } of this.conversationSpans(params)) {
      if (id !== params.conversationId) continue;
      const list = byTrace.get(turnKey(span));
      if (list) list.push(span);
      else byTrace.set(turnKey(span), [span]);
    }
    const turns: SpanConversationTurn[] = [...byTrace.values()].map((spans) => {
      const { calls, inputTokens, outputTokens, errors } = conversationTotals(spans);
      return {
        projectId: spans[0].projectId,
        traceId: spans[0].traceId,
        startedAt: new Date(Math.min(...spans.map((s) => s.time.getTime()))),
        calls,
        inputTokens,
        outputTokens,
        errors,
        sampled: spans.some((s) => (s.sampleWeight ?? 1) > 1),
      };
    });
    turns.sort((a, b) =>
      a.startedAt.getTime() - b.startedAt.getTime()
      || compareByteOrder(a.traceId, b.traceId)
      || compareByteOrder(a.projectId, b.projectId));
    const spans = [...byTrace.values()].flat();
    return {
      turns: turns.slice(-(params.limit ?? SPAN_CONVERSATION_TURNS_MAX_LIMIT)),
      total: turns.length,
      summary: spans.length === 0
        ? null
        : {
            turns: turns.length,
            ...conversationTotals(spans),
            firstAt: new Date(Math.min(...spans.map((s) => s.time.getTime()))),
            lastAt: new Date(Math.max(...spans.map((s) => s.time.getTime()))),
            sampled: spans.some((s) => (s.sampleWeight ?? 1) > 1),
          },
    };
  }

  /** Cells per (epoch multiple of `bucketSeconds` the span `time` falls in, upper-inclusive latency bucket). */
  async getSpanHeatmap(params: SpanHeatmapParams): Promise<SpanHeatmap> {
    const size = params.bucketSeconds * 1000;
    const cells = new Map<string, SpanHeatmapCell>();
    const spans = this.matchSpans(params);
    for (const span of spans) {
      const time = Math.floor(span.time.getTime() / size) * size;
      const bucket = latencyBucketIndex(span.durationMs);
      const key = `${time}|${bucket}`;
      let cell = cells.get(key);
      if (!cell) {
        cell = { time: new Date(time), bucket, count: 0, errorCount: 0 };
        cells.set(key, cell);
      }
      const weight = span.sampleWeight ?? 1;
      cell.count += weight;
      if (span.statusCode === 'ERROR') cell.errorCount += weight;
    }
    return {
      bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS],
      cells: [...cells.values()].sort((a, b) => a.time.getTime() - b.time.getTime() || a.bucket - b.bucket),
      estimated: weighSpans(spans).estimated,
    };
  }

  async getSpanDurationRank({ durationMs, ...scope }: SpanDurationRankParams): Promise<SpanDurationRank> {
    const spans = this.matchSpans(scope);
    return {
      below: spans.filter((s) => s.durationMs < durationMs).length,
      equal: spans.filter((s) => s.durationMs === durationMs).length,
      total: spans.length,
    };
  }

  /** Keys of the newest SPAN_ATTRIBUTE_KEYS_SAMPLE matching spans, counted like log metadata keys per source. */
  async getSpanAttributeKeys({ limit, ...scope }: SpanAttributeKeysParams): Promise<SpanAttributeKey[]> {
    const sample = this.matchSpans(scope)
      .sort((a, b) => b.time.getTime() - a.time.getTime())
      .slice(0, SPAN_ATTRIBUTE_KEYS_SAMPLE);
    const count = (source: SpanAttributeKey['source'], docs: (Record<string, unknown> | undefined)[]): SpanAttributeKey[] =>
      countMetadataKeys(docs).map(({ key, occurrences }) => ({ key, source, count: occurrences }));
    // The sort is stable: equal counts and keys keep `span` before `resource`.
    return [...count('span', sample.map((s) => s.attributes)), ...count('resource', sample.map((s) => s.resourceAttributes))]
      .sort((a, b) => b.count - a.count || compareByteOrder(a.key, b.key))
      .slice(0, limit ?? SPAN_ATTRIBUTE_KEYS_MAX);
  }

  /** One point per (group values, epoch multiple of `bucketSeconds` the span `time` falls in). */
  private spanSeriesPoints(
    params: SpanQueryParams,
    groupBy: SpanGroupDimension[],
    bucketSeconds: number,
  ): Array<{ values: Array<string | null>; point: SpanAggregateSeriesPoint }> {
    const size = bucketSeconds * 1000;
    const cells = new Map<string, { values: Array<string | null>; time: number; spans: SpanRecord[] }>();
    for (const span of this.matchSpans(params)) {
      const values = groupBy.map((dim) => spanGroupValue(span, dim));
      const time = Math.floor(span.time.getTime() / size) * size;
      const key = JSON.stringify([values, time]);
      let cell = cells.get(key);
      if (!cell) {
        cell = { values, time, spans: [] };
        cells.set(key, cell);
      }
      cell.spans.push(span);
    }
    return [...cells.values()].map((c) => {
      const sorted = c.spans.map((s) => s.durationMs).sort((a, b) => a - b);
      const { count, errorCount, sumMs } = weighSpans(c.spans);
      return {
        values: c.values,
        point: {
          time: new Date(c.time),
          count,
          errorCount,
          stored: c.spans.length,
          avgMs: sumMs / count,
          p50Ms: this.percentile(sorted, 0.5),
          p95Ms: this.percentile(sorted, 0.95),
          p99Ms: this.percentile(sorted, 0.99),
        },
      };
    });
  }

  async querySpans(params: SpanQueryParams): Promise<SpanQueryResult> {
    if ('operation' in params) throw new Error('querySpans: the client maps operation to operationName before the engine');
    const rows = this.matchSpans(params);
    const key = SPAN_SORT_KEYS[params.sortBy ?? 'start_time'] ?? SPAN_SORT_KEYS.start_time;
    const dir = params.sortOrder === 'desc' ? -1 : 1;
    rows.sort((a, b) => dir * compareValues(key(a), key(b)) || compareByteOrder(a.spanId, b.spanId));
    const { rows: spans, ...rest } = page(rows, params.limit, params.offset);
    const out = spans.map(readSpan);
    if (params.omitEventsAndLinks) for (const s of out) { delete s.events; delete s.links; }
    return { spans: out, ...rest };
  }

  /**
   * The traces matching every trace filter (sort and paging aside), shared
   * by queryTraces and getTraceFacets. The root service is the summary's
   * root service, or the trace's own service while the root is unknown.
   */
  private matchTraces(params: TraceQueryParams): TraceRecord[] {
    const projects = asList(params.projectId);
    const orgs = asList(params.organizationId);
    const services = asList(params.serviceName);
    const rootServices = asList(params.rootServiceName);
    const from = params.from.getTime();
    const to = params.to.getTime();
    const spanServices = asList(params.spanServiceName);
    const needsSpan = params.operation !== undefined || (spanServices?.length ?? 0) > 0 || (params.attributeFilters?.length ?? 0) > 0;
    return [...this.traces.values()].filter((t) => {
      const start = t.startTime.getTime();
      if (projects && !projects.includes(t.projectId)) return false;
      if (orgs && (t.organizationId === undefined || !orgs.includes(t.organizationId))) return false;
      if (start < from || start > to) return false;
      if (services && !services.includes(t.serviceName)) return false;
      if (rootServices && !rootServices.includes(rootServiceOf(t))) return false;
      if (params.operationExact !== undefined && t.rootOperationName !== params.operationExact) return false;
      if (params.error !== undefined && t.error !== params.error) return false;
      if (params.minDurationMs !== undefined && t.durationMs < params.minDurationMs) return false;
      if (params.maxDurationMs !== undefined && t.durationMs > params.maxDurationMs) return false;
      if (!satisfiesComparisons(t.durationMs, params.durationComparisons)) return false;
      if (!satisfiesComparisons(t.spanCount, params.spanCountComparisons)) return false;
      if (!needsSpan) return true;
      // One span of the trace, starting inside [from, to], must match the
      // operation and every attribute filter together (Wave D ruling C3).
      return this.spans.some((s) =>
        s.projectId === t.projectId
        && s.traceId === t.traceId
        && inRange(s.time.getTime(), params)
        && (params.operation === undefined || s.operationName === params.operation)
        && (!spanServices?.length || spanServices.includes(s.serviceName))
        && spanFiltersMatch(s, params.attributeFilters));
    });
  }

  async queryTraces(params: TraceQueryParams): Promise<TraceQueryResult | TraceQueryResultWithoutTotal> {
    const rows = this.matchTraces(params);
    const key = params.sortBy === 'duration' ? (t: TraceRecord) => t.durationMs : (t: TraceRecord) => t.startTime.getTime();
    const dir = params.sortOrder === 'asc' ? 1 : -1;
    rows.sort((a, b) => dir * (key(a) - key(b)) || compareByteOrder(a.traceId, b.traceId));
    const { rows: traces, total, ...rest } = page(rows, params.limit, params.offset);
    return { traces: structuredClone(traces), ...(params.skipTotal ? {} : { total }), ...rest };
  }

  async getTraceFacets(params: TraceFacetParams): Promise<TraceFacets> {
    const limit = params.limit ?? TRACE_FACETS_DEFAULT_LIMIT;
    const scopes = traceFacetScopes(params);
    const status = { error: 0, ok: 0 };
    for (const t of this.matchTraces(scopes.status)) {
      if (t.error) status.error++;
      else status.ok++;
    }
    return {
      status,
      services: topFacetValues(this.matchTraces(scopes.services).map(rootServiceOf), limit),
      operations: topFacetValues(this.matchTraces(scopes.operations).map((t) => t.rootOperationName), limit),
    };
  }

  async getTraceStats(params: TraceStatsParams): Promise<TraceStatsResult> {
    const traces = this.matchTraces(params);
    const total = traces.length;
    return {
      total,
      errorCount: traces.filter((t) => t.error).length,
      spanCount: traces.reduce((sum, t) => sum + t.spanCount, 0),
      avgDurationMs: total > 0 ? traces.reduce((sum, t) => sum + t.durationMs, 0) / total : 0,
      maxDurationMs: traces.reduce((max, t) => Math.max(max, t.durationMs), 0),
    };
  }

  /** Matching traces per epoch multiple of `bucketSeconds` (`Math.floor`), non-empty buckets ascending. */
  async getTraceVolume(params: TraceVolumeParams): Promise<TraceVolumeBucket[]> {
    const size = params.bucketSeconds * 1000;
    const buckets = new Map<number, { total: number; errors: number }>();
    for (const t of this.matchTraces(params)) {
      const start = Math.floor(t.startTime.getTime() / size) * size;
      const entry = buckets.get(start) ?? { total: 0, errors: 0 };
      entry.total++;
      if (t.error) entry.errors++;
      buckets.set(start, entry);
    }
    return [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([time, v]) => ({ time: new Date(time), ...v }));
  }

  /**
   * Entry spans of the project (and service) in range: kinds in `kinds`
   * (default DEFAULT_OPERATION_KINDS); with `kinds` omitted and no such span
   * in that scope, the root spans of the same scope (plan D6). `kinds: 'all'`
   * keeps every span of the scope, kindless ones included, with no fallback.
   */
  private entrySpans(params: { projectId: string | string[]; service?: string; from: Date; to: Date; kinds?: SpanKind[] | 'all' }): SpanRecord[] {
    const projects = [params.projectId].flat();
    const scope = this.spans.filter((s) =>
      projects.includes(s.projectId)
      && (params.service === undefined || s.serviceName === params.service)
      && inRange(s.time.getTime(), params));
    if (params.kinds === 'all') return scope;
    const kinds: readonly SpanKind[] = params.kinds ?? DEFAULT_OPERATION_KINDS;
    const entries = scope.filter((s) => s.kind !== undefined && kinds.includes(s.kind));
    if (entries.length > 0 || params.kinds !== undefined) return entries;
    return scope.filter((s) => !s.parentSpanId);
  }

  async getOperationStats(params: OperationStatsParams): Promise<OperationStat[]> {
    const groups = new Map<string, { service: string; operation: string; spans: SpanRecord[] }>();
    for (const span of this.entrySpans(params)) {
      if (params.operationExact !== undefined && span.operationName !== params.operationExact) continue;
      const key = JSON.stringify([span.serviceName, span.operationName]);
      let group = groups.get(key);
      if (!group) {
        group = { service: span.serviceName, operation: span.operationName, spans: [] };
        groups.set(key, group);
      }
      group.spans.push(span);
    }
    const rows: OperationStat[] = [...groups.values()].map((g) => {
      const sorted = g.spans.map((s) => s.durationMs).sort((a, b) => a - b);
      const { count, errorCount, sumMs, estimated } = weighSpans(g.spans);
      return {
        service: g.service,
        operation: g.operation,
        count,
        errorCount,
        avgMs: sumMs / count,
        p50Ms: this.percentile(sorted, 0.5),
        p95Ms: this.percentile(sorted, 0.95),
        p99Ms: this.percentile(sorted, 0.99),
        ...(estimated ? { estimated } : {}),
      };
    });
    rows.sort((a, b) => b.count - a.count || compareByteOrder(a.service, b.service) || compareByteOrder(a.operation, b.operation));
    return rows.slice(0, params.limit ?? OPERATION_STATS_DEFAULT_LIMIT);
  }

  /**
   * Spans starting inside [from, to] of the projects, filtered like
   * querySpans (service, kinds, attribute filters), per bucket: epoch
   * multiples of `bucketSeconds`, else the UTC start of the hour or day.
   * `groupByService` splits each bucket per service (byte order).
   */
  async getSpanTimeseries(params: SpanTimeseriesParams): Promise<SpanTimeseriesBucket[]> {
    const services = asList(params.serviceName);
    const kinds = params.kinds;
    const bucketStart = (t: number): number => {
      if (params.bucketSeconds !== undefined) {
        const ms = params.bucketSeconds * 1000;
        return Math.floor(t / ms) * ms;
      }
      const d = new Date(t);
      if (params.bucket === 'day') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours());
    };
    const byService = params.groupByService === true;
    const groups = new Map<string, { time: number; service?: string; spans: SpanRecord[] }>();
    for (const s of this.spans) {
      const start = s.startTime.getTime();
      if (!params.projectIds.includes(s.projectId)) continue;
      if (start < params.from.getTime() || start > params.to.getTime()) continue;
      if (services && !services.includes(s.serviceName)) continue;
      if (kinds && (s.kind === undefined || !kinds.includes(s.kind))) continue;
      if (!spanFiltersMatch(s, params.attributeFilters)) continue;
      const time = bucketStart(start);
      const key = byService ? JSON.stringify([time, s.serviceName]) : String(time);
      const group = groups.get(key) ?? { time, ...(byService ? { service: s.serviceName } : {}), spans: [] };
      group.spans.push(s);
      groups.set(key, group);
    }
    return [...groups.values()]
      .sort((a, b) => a.time - b.time || compareByteOrder(a.service ?? '', b.service ?? ''))
      .map((g) => {
        const sorted = g.spans.map((s) => s.durationMs).sort((a, b) => a - b);
        const { count, errorCount, estimated } = weighSpans(g.spans);
        return {
          time: new Date(g.time),
          ...(g.service !== undefined ? { serviceName: g.service } : {}),
          spanCount: count,
          errorCount,
          p50: this.percentile(sorted, 0.5),
          p95: this.percentile(sorted, 0.95),
          p99: this.percentile(sorted, 0.99),
          ...(estimated ? { estimated } : {}),
        };
      });
  }

  async refreshSpanTotals(): Promise<boolean> {
    return true;
  }

  async deleteSpansByTimeRange(params: DeleteSpansByTimeRangeParams): Promise<DeleteResult> {
    const projects = [params.projectId].flat();
    const services = params.serviceName === undefined ? null : [params.serviceName].flat();
    const before = this.spans.length;
    this.spans = this.spans.filter(
      (s) => !(projects.includes(s.projectId) && (!params.from || s.time >= params.from) && s.time <= params.to && (!services || services.includes(s.serviceName))),
    );
    return { deleted: before - this.spans.length };
  }

  /** Spans of the projects starting inside `[from, to]` (each end optional). */
  private spansStarted(projectId: string | string[], from?: Date, to?: Date): SpanRecord[] {
    const projects = [projectId].flat();
    return this.spans.filter((s) => projects.includes(s.projectId) && (!from || s.startTime >= from) && (!to || s.startTime <= to));
  }

  /** Distinct non-empty service names of the trace summaries of the projects starting inside `[from, to]`, byte order. */
  async getTraceServices(projectId: string | string[], from?: Date, to?: Date): Promise<string[]> {
    const projects = [projectId].flat();
    const names = new Set<string>();
    for (const t of this.traces.values()) {
      if (!projects.includes(t.projectId) || (from && t.startTime < from) || (to && t.startTime > to)) continue;
      if (t.serviceName) names.add(t.serviceName);
    }
    return [...names].sort(compareByteOrder);
  }

  async getServiceHealthStats(projectId: string | string[], from?: Date, to?: Date): Promise<ServiceHealthStat[]> {
    const services = new Map<string, SpanRecord[]>();
    for (const s of this.spansStarted(projectId, from, to)) services.set(s.serviceName, [...(services.get(s.serviceName) ?? []), s]);
    return [...services].map(([serviceName, spans]) => {
      const { count, errorCount, sumMs, estimated } = weighSpans(spans);
      return {
        serviceName,
        totalCalls: count,
        totalErrors: errorCount,
        avgLatencyMs: sumMs / count,
        p95LatencyMs: this.percentile(spans.map((s) => s.durationMs).sort((a, b) => a - b), 0.95),
        ...(estimated ? { estimated } : {}),
      };
    });
  }

  /**
   * Calls between services: a span and its parent of another service (started
   * around the range), in the same trace and one of the projects (a parent in
   * one project of the list calls a child in another), by the weight of the
   * called span.
   */
  async getServiceDependencies(projectId: string | string[], from?: Date, to?: Date): Promise<ServiceDependencyResult> {
    const around = parentRange(from, to);
    const parents = this.spansStarted(projectId, around.from, around.to);
    const calls = new Map<string, { source: string; target: string; spans: SpanRecord[] }>();
    for (const child of this.spansStarted(projectId, from, to)) {
      const parent = parents.find((s) => s.traceId === child.traceId && s.spanId === child.parentSpanId);
      if (!parent || parent.serviceName === child.serviceName) continue;
      const key = JSON.stringify([parent.serviceName, child.serviceName]);
      const call = calls.get(key) ?? { source: parent.serviceName, target: child.serviceName, spans: [] };
      call.spans.push(child);
      calls.set(key, call);
    }
    return buildServiceDependencies([...calls.values()].map(({ source, target, spans }) => {
      const { count, estimated } = weighSpans(spans);
      return { source, target, callCount: count, estimated };
    }));
  }

  // --------------------------------------------------------------------------
  // Metrics (the subset the metric label cases use)
  // --------------------------------------------------------------------------

  async ingestMetrics(metrics: MetricRecord[]): Promise<IngestMetricsResult> {
    for (const metric of metrics) {
      this.metrics.push({ ...structuredClone(metric), id: `metric-${this.nextId++}`, hasExemplars: false });
    }
    return { ingested: metrics.length, failed: 0, durationMs: 0 };
  }

  private matchMetrics(params: {
    projectId: string | string[];
    organizationId?: string | string[];
    metricName?: string | string[];
    metricType?: string | string[];
    serviceName?: string | string[];
    from?: Date;
    to?: Date;
    fromExclusive?: boolean;
    toExclusive?: boolean;
    attributes?: Record<string, string>;
    filters?: MetricAttrFilter[];
  }): StoredMetricRecord[] {
    const projects = asList(params.projectId)!;
    const orgs = asList(params.organizationId);
    const names = asList(params.metricName);
    const types = asList(params.metricType);
    const services = asList(params.serviceName);
    return this.metrics.filter((m) =>
      projects.includes(m.projectId)
      && (!orgs || orgs.includes(m.organizationId))
      && (!names || names.includes(m.metricName))
      && (!types || types.includes(m.metricType))
      && (!services || services.includes(m.serviceName))
      && (params.from === undefined || (params.fromExclusive ? m.time > params.from : m.time >= params.from))
      && (params.to === undefined || (params.toExclusive ? m.time < params.to : m.time <= params.to))
      // A label filter compares the literal attribute key with a string value.
      && Object.entries(params.attributes ?? {}).every(([key, value]) => metricLabel(m, key) === value)
      && (params.filters ?? []).every((f) => metricAttrFilterMatches(m, f)));
  }

  /** Label discovery: an empty metric name means every metric (both scopes). */
  private matchLabelMetrics(params: MetricLabelParams): StoredMetricRecord[] {
    return this.matchMetrics({ ...params, metricName: params.metricName === '' ? undefined : params.metricName });
  }

  async getMetricNames(params: MetricNamesParams): Promise<MetricNamesResult> {
    const seen = new Map<string, { name: string; type: MetricType }>();
    for (const m of this.matchMetrics(params)) {
      seen.set(JSON.stringify([m.metricName, m.metricType]), { name: m.metricName, type: m.metricType });
    }
    const names = [...seen.values()].sort((a, b) => compareByteOrder(a.name, b.name) || compareByteOrder(a.type, b.type));
    return { names: names.slice(0, params.limit ?? 1000) };
  }

  async queryMetrics(params: MetricQueryParams): Promise<MetricQueryResult> {
    const rows = this.matchMetrics(params).sort((a, b) => a.time.getTime() - b.time.getTime());
    if (params.sortOrder !== 'asc') rows.reverse();
    const { rows: metrics, ...rest } = page(rows, params.limit, params.offset);
    return { metrics: structuredClone(metrics), ...rest };
  }

  async aggregateMetrics(params: MetricAggregateParams): Promise<MetricAggregateResult> {
    const bucketMs = METRIC_INTERVAL_MS[params.interval];
    const groupBy = params.groupBy ?? [];
    const attrRefs = params.groupByAttrs ?? [];
    const grouped = groupBy.length > 0 || attrRefs.length > 0;
    const groups = new Map<string, { bucket: number; labels: Record<string, string>; points: StoredMetricRecord[] }>();
    const histogram = params.aggregation === 'hist_last' || params.aggregation === 'hist_sum';
    for (const m of this.matchMetrics(params)) {
      if (histogram && !explicitHistogram(m)) continue;
      const bucket = Math.floor(m.time.getTime() / bucketMs) * bucketMs;
      const entries: [string, string][] = [
        ...groupBy.map((key): [string, string] => [key, metricAttrText(m, { scope: 'metric', key }) ?? '']),
        ...attrRefs.map((ref): [string, string] => [metricAttrLabel(ref), metricAttrText(m, ref) ?? '']),
      ];
      const labels = Object.fromEntries(entries);
      const groupKey = JSON.stringify([bucket, entries]);
      const group = groups.get(groupKey) ?? { bucket, labels, points: [] };
      group.points.push(m);
      groups.set(groupKey, group);
    }
    const timeseries = [...groups.values()]
      .sort((a, b) => a.bucket - b.bucket)
      .map((g) => {
        if (histogram) {
          const h = aggregateHistograms(g.points, params.aggregation as 'hist_last' | 'hist_sum');
          return { bucket: new Date(g.bucket), value: h.count, ...(grouped ? { labels: g.labels } : {}), histogram: h };
        }
        return {
          bucket: new Date(g.bucket),
          value: aggregatePoints(g.points, params.aggregation),
          ...(grouped ? { labels: g.labels } : {}),
        };
      });
    return { metricName: params.metricName, metricType: params.metricType ?? 'gauge', timeseries };
  }

  /** Exact: every point of the range (engines with hourly totals may add the rest of the first hour). */
  async getMetricsOverview(params: MetricsOverviewParams): Promise<MetricsOverviewResult> {
    const groups = new Map<string, StoredMetricRecord[]>();
    for (const m of this.matchMetrics(params)) {
      const key = JSON.stringify([m.serviceName, m.metricName]);
      groups.set(key, [...(groups.get(key) ?? []), m]);
    }
    const services = new Map<string, MetricsOverviewResult['services'][number]['metrics']>();
    for (const points of groups.values()) {
      const values = points.map((m) => m.value);
      const latest = points.reduce((a, b) => (b.time > a.time ? b : a));
      const { serviceName, metricName, metricType } = latest;
      const list = services.get(serviceName) ?? [];
      list.push({
        metricName, metricType, serviceName, latestValue: latest.value,
        avgValue: values.reduce((a, b) => a + b, 0) / values.length,
        minValue: Math.min(...values), maxValue: Math.max(...values), pointCount: points.length,
      });
      services.set(serviceName, list);
    }
    return {
      services: [...services.entries()]
        .sort(([a], [b]) => compareByteOrder(a, b))
        .map(([serviceName, metrics]) => ({ serviceName, metrics: metrics.sort((a, b) => compareByteOrder(a.metricName, b.metricName)) })),
    };
  }

  async getMetricLabelKeys(params: MetricLabelParams): Promise<MetricLabelResult> {
    const keys = new Set<string>();
    for (const m of this.matchLabelMetrics(params)) {
      const map = params.scope === 'resource' ? m.resourceAttributes : m.attributes;
      for (const key of Object.keys(map ?? {})) keys.add(key);
    }
    const sorted = [...keys].sort(compareByteOrder);
    return { keys: params.limit ? sorted.slice(0, params.limit) : sorted };
  }

  async getMetricLabelValues(params: MetricLabelParams, labelKey: string): Promise<MetricLabelResult> {
    const values = new Set<string>();
    for (const m of this.matchLabelMetrics(params)) {
      const value = metricAttrText(m, { scope: params.scope ?? 'metric', key: labelKey });
      if (value !== undefined && value !== '') values.add(value);
    }
    const sorted = [...values].sort(compareByteOrder);
    return { values: params.limit ? sorted.slice(0, params.limit) : sorted };
  }

  async getMetricSources(params: MetricSourcesParams): Promise<MetricSourcesResult> {
    const include = params.includeMetricPrefixes ?? [];
    const exclude = params.excludeMetricPrefixes ?? [];
    const coKeys = params.coKeys ?? [];
    type Acc = { projects: Set<string>; lastSeen: number; names: Set<string>; points: number; co: Map<string, Set<string>> };
    const sources = new Map<string, Acc>();
    for (const m of this.matchMetrics({ projectId: params.projectId, organizationId: params.organizationId, from: params.from, to: params.to })) {
      if (include.length > 0 && !include.some((p) => m.metricName.startsWith(p))) continue;
      if (exclude.some((p) => m.metricName.startsWith(p))) continue;
      const value = metricAttrText(m, { scope: 'resource', key: params.key });
      if (value === undefined || value === '') continue;
      let acc = sources.get(value);
      if (!acc) {
        acc = { projects: new Set(), lastSeen: -Infinity, names: new Set(), points: 0, co: new Map(coKeys.map((k) => [k, new Set<string>()])) };
        sources.set(value, acc);
      }
      acc.projects.add(m.projectId);
      acc.lastSeen = Math.max(acc.lastSeen, m.time.getTime());
      acc.names.add(m.metricName);
      acc.points++;
      for (const key of coKeys) {
        const co = metricAttrText(m, { scope: 'resource', key });
        if (co !== undefined && co !== '') acc.co.get(key)!.add(co);
      }
    }
    const rows = [...sources.entries()]
      .sort(([a], [b]) => compareByteOrder(a, b))
      .slice(0, params.limit ?? 500)
      .map(([value, acc]) => ({
        value,
        projectIds: [...acc.projects].sort(compareByteOrder),
        lastSeen: new Date(acc.lastSeen),
        metricCount: acc.names.size,
        pointCount: acc.points,
        co: Object.fromEntries(coKeys.map((key) => [key, [...acc.co.get(key)!].sort(compareByteOrder).slice(0, 20)])),
      }));
    return { sources: rows };
  }

  async getMetricSourceSeries(params: MetricSourceSeriesParams): Promise<MetricSourceSeriesResult> {
    const groups = new Map<string, MetricSourceSeriesResult['series'][number]>();
    for (const m of this.matchMetrics({ projectId: params.projectId, organizationId: params.organizationId, from: params.from, to: params.to })) {
      const values = Object.fromEntries(params.keys.map((key) => [key, metricAttrText(m, { scope: 'resource', key }) ?? '']));
      if (Object.values(values).every((v) => v === '')) continue;
      const id = JSON.stringify([m.projectId, m.metricName, values]);
      const g = groups.get(id);
      if (!g) groups.set(id, { projectId: m.projectId, metricName: m.metricName, values, firstSeen: new Date(m.time), lastSeen: new Date(m.time) });
      else {
        if (m.time < g.firstSeen) g.firstSeen = new Date(m.time);
        if (m.time > g.lastSeen) g.lastSeen = new Date(m.time);
      }
    }
    return { series: [...groups.values()] };
  }

  async getLatencyHistogram(params: LatencyHistogramParams): Promise<LatencyHistogramResult> {
    const counts = Array.from({ length: LATENCY_HISTOGRAM_BOUNDS_MS.length + 1 }, () => 0);
    const spans = this.entrySpans(params).filter((s) => params.operation === undefined || s.operationName === params.operation);
    for (const span of spans) counts[latencyBucketIndex(span.durationMs)] += span.sampleWeight ?? 1;
    const { estimated } = weighSpans(spans);
    return { bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS], counts, ...(estimated ? { estimated } : {}) };
  }
}

/** A Reservoir over a fresh, empty reference engine, initialized. */
export async function createReferenceReservoir(): Promise<Reservoir> {
  const reservoir = Reservoir.fromEngine(new ReferenceEngine() as unknown as StorageEngine);
  await reservoir.initialize();
  return reservoir;
}

/** A stored span as the engines read it back: durationUs folded into durationMs. */
function readSpan(span: SpanRecord): SpanRecord {
  const { durationUs, ...rest } = structuredClone(span);
  return { ...rest, durationMs: readSpanDurationMs(span.durationMs, durationUs) };
}
