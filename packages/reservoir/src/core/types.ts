/**
 * Core type definitions for @logtide/reservoir
 *
 * These types define the storage abstraction layer for log management.
 * They align with @logtide/shared types but are designed to be storage-agnostic.
 */

import type {
  LogLevel,
  SpanKind,
  SpanStatusCode,
  MetadataFilter,
  NumericComparison,
  LogSearchQuery,
  BuiltinField,
  FieldRef,
  LogRegex,
  TextTerm,
} from '@logtide/shared';
export type { LogLevel, SpanKind, SpanStatusCode, MetadataFilter, NumericComparison };

/** Sentinel for log queries that intentionally span all projects (admin / platform). */
export const GLOBAL_SCOPE = '__ALL_PROJECTS__' as const;
export type GlobalScope = typeof GLOBAL_SCOPE;

export type EngineType = 'timescale' | 'clickhouse' | 'mongodb';

export type StorageTier = 'hot' | 'warm' | 'cold' | 'archive';

export type SearchMode = 'fulltext' | 'substring';

export type FilterOperator =
  | '='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'in'
  | 'not in'
  | 'like'
  | 'not like';

export type AggregationInterval = '1m' | '5m' | '15m' | '1h' | '6h' | '1d' | '1w';

/** A log record for storage */
export interface LogRecord {
  id?: string;
  time: Date;
  organizationId?: string;
  projectId: string;
  service: string;
  level: LogLevel;
  message: string;
  metadata?: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
  sessionId?: string;
  hostname?: string;
}

/** A log record returned from the database (includes id) */
export interface StoredLogRecord extends LogRecord {
  id: string;
}

/** A filter condition for querying logs */
export interface Filter {
  field: string;
  operator: FilterOperator;
  value: string | number | boolean | Date | (string | number | boolean)[];
}

/**
 * Free-text part of a parsed log query (spec 6.4). Words match whole tokens
 * of `message` case-insensitively, phrases are case-insensitive substrings:
 * every term of `all`, at least one term of each `anyOf` group, no term of
 * `none`.
 */
export type TextQuery = LogSearchQuery['text'];

/**
 * The boolean part of a parsed log query (groups, OR across fields, regex).
 * Every leaf is true or false, never unknown: a log without the value does not
 * match a leaf, so `not` of it does.
 */
export type CompiledNode =
  | { kind: 'and' | 'or'; nodes: CompiledNode[] }
  | { kind: 'not'; node: CompiledNode }
  | { kind: 'text'; term: TextTerm }
  | { kind: 'builtin'; field: BuiltinField; values: string[] }
  | { kind: 'metadata'; filter: MetadataFilter }
  | { kind: 'regex'; field: FieldRef | 'message'; regex: LogRegex };

/**
 * Exclusions on typed fields. A log is dropped when its value is in the list;
 * `hostname` exclusions keep logs that have no hostname.
 */
export interface LogExclude {
  service?: string[];
  level?: LogLevel[];
  hostname?: string[];
}

/**
 * The filter part shared by `query`, `count`, `countEstimate`, `histogram`
 * and `facets`. Every filter ANDs with the others.
 */
export interface LogFilterParams {
  projectId: string | string[] | GlobalScope;
  service?: string | string[];
  level?: LogLevel | LogLevel[];
  hostname?: string | string[];
  traceId?: string;
  sessionId?: string;
  spanId?: string;
  from: Date;
  to: Date;
  fromExclusive?: boolean; // time > from (instead of >=)
  toExclusive?: boolean;   // time < to (instead of <=)
  /** @deprecated converted to `textQuery` by the client; engines read `textQuery` */
  search?: string;
  /** @deprecated converted to `textQuery` by the client */
  searchMode?: SearchMode;
  textQuery?: TextQuery;
  exclude?: LogExclude;
  metadataFilters?: MetadataFilter[];
  /** ANDed with every other filter. Engines refuse a regex they cannot bound (RegexNotSupportedError). */
  expression?: CompiledNode;
  /**
   * Set by `mergeCompiledSearch` when the filters cannot match any log (empty
   * intersection). Answered by the client, never sent to engines.
   */
  matchNothing?: boolean;
}

/** Parameters for querying logs */
export interface QueryParams extends LogFilterParams {
  filters?: Filter[];
  limit?: number;
  offset?: number;
  cursor?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

/** Result of a log query */
export interface QueryResult<T = LogRecord> {
  logs: T[];
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
  nextCursor?: string;
  executionTimeMs?: number;
  tiers?: StorageTier[];
}

/** Parameters for aggregation queries */
export interface AggregateParams {
  projectId: string | string[] | GlobalScope;
  service?: string | string[];
  from: Date;
  to: Date;
  interval: AggregationInterval;
  groupBy?: string[];
  filters?: Filter[];
}

/** Time bucket in an aggregation result */
export interface TimeBucket {
  bucket: Date;
  total: number;
  byLevel?: Record<LogLevel, number>;
  byField?: Record<string, number>;
}

/** Result of an aggregation query */
export interface AggregateResult {
  timeseries: TimeBucket[];
  total: number;
  executionTimeMs?: number;
}

/** Result of a batch ingestion */
export interface IngestResult {
  ingested: number;
  /** Rows not stored. Read it with isWriteFailed, which tells a failed write from a row nobody can store. */
  failed: number;
  durationMs: number;
  /** What the database said. The text can quote a row: do not log it or answer with it. */
  errors?: Array<{
    index: number;
    error: string;
    /** The error code of the engine, when there is one. */
    code?: string;
  }>;
  /**
   * The rows that are not stored, by position, when every other row is known
   * to be. Without it a write with `failed` rows confirms nothing.
   */
  unstored?: UnstoredRow[];
}

export interface UnstoredRow {
  /** Position in the batch. */
  index: number;
  /** The database refuses the row for what it contains: sending it again cannot help. */
  refused: boolean;
  /**
   * id_taken: a span with the same time and id belongs to another project.
   * unsearched: the batch had too many refused rows to look at them all; this
   * one may be fine, and sent without them it is stored.
   */
  reason?: 'id_taken' | 'unsearched';
}

/** Result of a batch ingestion with returned records */
export interface IngestReturningResult extends IngestResult {
  rows: StoredLogRecord[];
}

/** Health check status */
export interface HealthStatus {
  status: 'healthy' | 'degraded' | 'unhealthy';
  engine: EngineType;
  connected: boolean;
  responseTimeMs: number;
  details?: Record<string, unknown>;
  error?: string;
}

/** Capabilities of a storage engine */
export interface EngineCapabilities {
  engine: EngineType;
  supportsFullTextSearch: boolean;
  supportsAggregations: boolean;
  supportsStreaming: boolean;
  supportsTransactions: boolean;
  maxBatchSize: number;
  nativeCompression: boolean;
  nativeTiering: boolean;
  supportedOperators: FilterOperator[];
  supportedIntervals: AggregationInterval[];
}

/** Metadata about a storage segment (for tiering) */
export interface StorageSegment {
  id: string;
  organizationId: string;
  startTime: Date;
  endTime: Date;
  tier: StorageTier;
  engine: EngineType;
  recordCount: number;
  compressedSizeBytes: number;
  uncompressedSizeBytes: number;
  s3Path?: string;
  createdAt: Date;
  lastAccessedAt?: Date;
  metadata?: Record<string, unknown>;
}

/** Parameters for single log lookup by ID */
export interface GetByIdParams {
  id: string;
  projectId: string;
}

/** Parameters for batch log lookup by IDs */
export interface GetByIdsParams {
  ids: string[];
  projectId: string;
  /** When the caller knows when the logs are: only that stretch of the storage is read. Inclusive. */
  from?: Date;
  to?: Date;
}

/** Parameters for counting logs */
export interface CountParams extends LogFilterParams {
  filters?: Filter[];
}

/**
 * How far a total is from the truth, when it is not exact:
 * - `estimate`: a guess that may be above or below (the planner's).
 * - `lowerBound`: there are at least this many, the count stopped early. 0 is
 *   a valid one: it says nothing was counted.
 * An exact total carries no mark.
 */
export type TotalAccuracy = 'estimate' | 'lowerBound';

/** Result of a count query */
export interface CountResult {
  count: number;
  /**
   * Absent: `count` is exact. Only countEstimate may set it; count() is whole or
   * it fails, so nothing that decides on a number ever gets a part of it.
   */
  accuracy?: TotalAccuracy;
  executionTimeMs?: number;
}

/** Parameters for distinct value queries */
export interface DistinctParams {
  field: string;
  projectId: string | string[] | GlobalScope;
  service?: string | string[];
  level?: LogLevel | LogLevel[];
  hostname?: string | string[];
  from: Date;
  to: Date;
  fromExclusive?: boolean;
  toExclusive?: boolean;
  filters?: Filter[];
  limit?: number;
}

/** Result of a distinct query */
export interface DistinctResult {
  values: string[];
  executionTimeMs?: number;
}

/** Parameters for top values (GROUP BY field + COUNT) */
export interface TopValuesParams {
  field: string;
  projectId: string | string[] | GlobalScope;
  service?: string | string[];
  level?: LogLevel | LogLevel[];
  hostname?: string | string[];
  from: Date;
  to: Date;
  fromExclusive?: boolean;
  toExclusive?: boolean;
  limit?: number;
  /** When true, each value carries the max event time seen in the window */
  includeLastSeen?: boolean;
}

/** Result of a top values query */
export interface TopValuesResult {
  /** lastSeen is an ISO 8601 UTC string, present only when includeLastSeen was requested */
  values: Array<{ value: string; count: number; lastSeen?: string }>;
  executionTimeMs?: number;
}

/** Parameters for deleting logs by time range */
export interface DeleteByTimeRangeParams {
  projectId: string | string[];
  /** Absent: no lower bound, every row up to `to` whatever its time (year 1 from a zero time, 1960). */
  from?: Date;
  to: Date;
  service?: string | string[];
  level?: LogLevel | LogLevel[];
}

/** Result of a delete operation */
export interface DeleteResult {
  deleted: number;
  executionTimeMs?: number;
}

/** Configuration for a storage engine */
export interface StorageConfig {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  schema?: string;
  poolSize?: number;
  connectionTimeoutMs?: number;
  ssl?: boolean;
  options?: Record<string, unknown>;
}

// ============================================================================
// Span & Trace Types
// ============================================================================

/** A span record for storage */
export interface SpanRecord {
  time: Date;
  spanId: string;
  traceId: string;
  parentSpanId?: string;
  organizationId?: string;
  projectId: string;
  serviceName: string;
  operationName: string;
  startTime: Date;
  endTime: Date;
  /**
   * Whole milliseconds on write (the stored, indexed duration). On read it
   * carries the fraction too when the span was stored with `durationUs`.
   */
  durationMs: number;
  /**
   * Exact duration in whole microseconds, when the source had it (OTLP
   * nanosecond timestamps). Write-only: reads fold it into `durationMs`.
   */
  durationUs?: number;
  kind?: SpanKind;
  statusCode?: SpanStatusCode;
  statusMessage?: string;
  attributes?: Record<string, unknown>;
  events?: Array<Record<string, unknown>>;
  links?: Array<Record<string, unknown>>;
  resourceAttributes?: Record<string, unknown>;
  /** Name of the instrumentation scope that recorded the span (OTLP `scope.name`). */
  scopeName?: string;
  /** Version of that instrumentation scope (OTLP `scope.version`). */
  scopeVersion?: string;
  /**
   * How many spans this one stands for, 1 / the probability it was sampled
   * with: a positive finite number, absent means 1. Always set on spans read
   * back (1 when stored without one).
   */
  sampleWeight?: number;
}

/** A trace record (aggregated from spans) */
export interface TraceRecord {
  traceId: string;
  organizationId?: string;
  projectId: string;
  serviceName: string;
  rootServiceName?: string;
  rootOperationName?: string;
  startTime: Date;
  endTime: Date;
  durationMs: number;
  spanCount: number;
  error: boolean;
  /**
   * Some spans of this summary were stored before this batch (see
   * IngestSpansResult.repeated): an engine that can tells how many the trace
   * has from the stored spans instead of adding `spanCount`.
   */
  recount?: boolean;
}

/** What became of a batch of trace summaries. */
export interface UpsertTracesResult {
  /** Summaries the database cannot hold for what they contain, left out. */
  refused: number;
}

/**
 * Span sort keys. `'duration'` is the 1.6 alias the client maps to
 * `'duration_ms'`; engines receive the column names.
 */
export type SpanSortBy = 'start_time' | 'duration' | 'end_time' | 'duration_ms' | 'service_name' | 'operation_name';

/** Parameters for querying spans */
export interface SpanQueryParams {
  organizationId?: string | string[];
  projectId?: string | string[];
  traceId?: string | string[];
  serviceName?: string | string[];
  operationName?: string | string[];
  /** Single-value alias of `operationName`; the client maps it (both set and different is an error). */
  operation?: string;
  kind?: SpanKind | SpanKind[];
  /** Exactly these statuses; a span stored without a status is `UNSET`. */
  statusCode?: SpanStatusCode | SpanStatusCode[];
  /**
   * Filters over span `attributes`, with the metadata filter semantics of
   * logs; a key starting with `resource.` reads `resourceAttributes` with the
   * rest of the key instead.
   */
  attributeFilters?: MetadataFilter[];
  /** Inclusive lower bound of `durationMs`, in milliseconds. */
  minDurationMs?: number;
  /** Inclusive upper bound of `durationMs`, in milliseconds. */
  maxDurationMs?: number;
  /** Comparisons on the span duration in milliseconds (fractions allowed, microsecond precision); all must hold. */
  durationComparisons?: NumericComparison[];
  from: Date;
  to: Date;
  fromExclusive?: boolean;
  toExclusive?: boolean;
  limit?: number;
  offset?: number;
  /** Default `start_time` ascending. */
  sortBy?: SpanSortBy;
  sortOrder?: 'asc' | 'desc';
  /**
   * Leaves `events` and `links` out of the returned spans (they stay
   * undefined) and does not read them from storage. For callers that list
   * spans without their bodies: those two columns are the big ones. Default
   * false (every field is returned).
   */
  omitEventsAndLinks?: boolean;
}

/**
 * The span filters shared by the span analytics methods (aggregate, heatmap
 * and the like): spans of the projects whose `time` lies in `[from, to]`
 * (both inclusive). No `organizationId` on purpose: span analytics are
 * scoped by project only.
 */
export type SpanFilterParams = Pick<
  SpanQueryParams,
  'serviceName' | 'operationName' | 'kind' | 'statusCode' | 'attributeFilters' | 'minDurationMs' | 'maxDurationMs' | 'durationComparisons'
> & { projectId: string | string[]; from: Date; to: Date };

/**
 * Built-in span fields aggregateSpans can group by (`service_name`,
 * `operation_name`, `kind`, `status_code`). A span stored without a status is
 * in the group `UNSET`, as in the `statusCode` filter.
 */
export type SpanGroupField = 'service' | 'operation' | 'kind' | 'status';

/**
 * One group-by dimension of aggregateSpans: a built-in field, or a span
 * attribute (a key starting with `resource.` reads the resource attributes
 * with the rest of the key, like the attribute filters). An attribute groups
 * by its scalar text; a span without the key, or with a null, object or array
 * value, falls in the group `null`.
 */
export type SpanGroupDimension = { field: SpanGroupField } | { attribute: string };

/**
 * Order keys of aggregateSpans; `errorRate` (errorCount /
 * count) is an order key only. All but the percentiles use the sample weights.
 */
export type SpanAggregateOrderBy = 'count' | 'errorCount' | 'errorRate' | 'avgMs' | 'p50Ms' | 'p95Ms' | 'p99Ms' | 'sumMs';

/** Parameters of aggregateSpans. */
export interface SpanAggregateParams extends SpanFilterParams {
  /** Zero, one or two dimensions (default none: one group over every matching span). */
  groupBy?: SpanGroupDimension[];
  /** Default `count`. Ties break by group values ascending in byte order, `null` last. */
  orderBy?: SpanAggregateOrderBy;
  /** Default `desc`. Ties break the same way in both directions. */
  orderDirection?: 'asc' | 'desc';
  /**
   * Leaves out the groups with fewer stored spans (an integer from 1 to
   * SPAN_AGGREGATE_MAX_MIN_STORED) before order, limit and `totalGroups`.
   */
  minStored?: number;
  /**
   * Only these groups, 1 to SPAN_AGGREGATE_MAX_ONLY_GROUPS of them, each the
   * values of a group aligned with `groupBy` (required); `totalGroups` counts
   * the ones that exist.
   */
  onlyGroups?: Array<Array<string | null>>;
  /** 1 to SPAN_AGGREGATE_MAX_LIMIT groups, default SPAN_AGGREGATE_DEFAULT_LIMIT. */
  limit?: number;
  /**
   * When set, every returned group carries a `series`: an integer from 60 to
   * 86,400; buckets start at multiples of it since the Unix epoch, at most
   * SPAN_ANALYTICS_MAX_BUCKETS of them over the range.
   */
  bucketSeconds?: number;
}

/** One non-empty time bucket of a group's series; `time` is the bucket start (UTC). */
export interface SpanAggregateSeriesPoint {
  time: Date;
  /** Weighted like the group's; the points add up to the group. */
  count: number;
  errorCount: number;
  /** Spans stored in the bucket. */
  stored: number;
  /** Average duration weighted by the sample weight. */
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

/** One group of aggregateSpans; `values` is aligned with `groupBy`. */
export interface SpanAggregateGroup {
  values: Array<string | null>;
  /** Sum of the sample weights: the spans there were before sampling, so it may be fractional. */
  count: number;
  /** Sum of the sample weights of the spans with status ERROR. */
  errorCount: number;
  /** Spans stored, whatever their weight; the percentiles are computed on these. */
  stored: number;
  /** A span of the group has a sample weight above 1: count, errors, average and sum are estimates. */
  estimated: boolean;
  /** Average duration weighted by the sample weight, `sumMs / count`. */
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  /** Sum of duration times sample weight. */
  sumMs: number;
  /** With `bucketSeconds` only: the group's non-empty buckets, ascending. */
  series?: SpanAggregateSeriesPoint[];
}

/** Result of aggregateSpans. */
export interface SpanAggregateResult {
  /** The top groups by `orderBy`, at most `limit`. */
  groups: SpanAggregateGroup[];
  /** Distinct groups before the limit, capped at SPAN_AGGREGATE_TOTAL_GROUPS_CAP (the cap means "at least"). */
  totalGroups: number;
  /** Whether the percentiles are exact or approximate on this engine for this answer. */
  percentiles: 'exact' | 'approximate';
  /** Whether a returned group is `estimated`. */
  estimated: boolean;
}

/** Sort keys of getSpanConversations; `tokens` is input plus output. */
export type SpanConversationSortBy = 'lastAt' | 'turns' | 'calls' | 'tokens' | 'errors';

/**
 * Parameters of getSpanConversations. A conversation is the spans of the
 * projects read that carry the same non-empty string `gen_ai.conversation.id`
 * attribute (one conversation per id across the projects); `from` and `to`
 * bound the span `time`, as in aggregateSpans.
 */
export interface SpanConversationsParams {
  /** One project, or a list (deduplicated; a list of one is the single case). */
  projectId: string | string[];
  from: Date;
  to: Date;
  /** Only the spans of these services are read, so every number counts those spans alone. */
  service?: string | string[];
  /** Case-insensitive substring of the conversation id; `%`, `_` and the backslash are plain characters. */
  search?: string;
  /** Only conversations with a span of one of these services. Unlike `service`, the numbers stay whole. */
  hasService?: string | string[];
  /** Only conversations with a billed call of this model (the name getSpanModels returns). */
  model?: string;
  /** Only conversations with a span of status ERROR. */
  hasErrors?: boolean;
  /** Default `lastAt`. */
  sortBy?: SpanConversationSortBy;
  /** Default `desc`. Ties break by id ascending in byte order, whatever the direction. */
  sortOrder?: 'asc' | 'desc';
  /** 1 to SPAN_CONVERSATIONS_MAX_CANDIDATES, default SPAN_CONVERSATIONS_DEFAULT_LIMIT. */
  limit?: number;
  /** 0 to SPAN_CONVERSATIONS_MAX_OFFSET. */
  offset?: number;
}

/**
 * One conversation. Nothing is scaled by the sample weight: a turn the
 * sampler dropped is missing, which no factor brings back.
 */
export interface SpanConversation {
  id: string;
  /** Traces holding a span of the conversation. */
  turns: number;
  /** Model calls: spans whose `gen_ai.operation.name` is one of SPAN_CONVERSATION_CALL_OPERATIONS. */
  calls: number;
  /** Tokens of the model calls only (see SPAN_CONVERSATION_TOKEN_KEYS); anything unreadable counts 0. */
  inputTokens: number;
  outputTokens: number;
  /** Spans of the conversation with status ERROR. */
  errors: number;
  /** Earliest and latest span `time` of the conversation. */
  firstAt: Date;
  lastAt: Date;
  /** The trace of the first turn: the one with the earliest span, then the smaller trace id, then the smaller project id. */
  firstTraceId: string;
  /** The project of that first turn. */
  firstProjectId: string;
  /** The projects holding a span of the conversation, in byte order. */
  projectIds: string[];
  /** A span of the conversation has a sample weight above 1. */
  sampled: boolean;
}

/** Result of getSpanConversations. */
export interface SpanConversationsResult {
  conversations: SpanConversation[];
  /** Conversations before limit and offset, capped at SPAN_AGGREGATE_TOTAL_GROUPS_CAP. */
  total: number;
}

/**
 * Parameters of getSpanConversationOpenings: the model calls of the named
 * conversations inside the named traces, `from` and `to` bounding the span
 * `time`. At most SPAN_CONVERSATIONS_MAX_LIMIT ids and as many traces; none
 * of either reads nothing.
 */
export interface SpanConversationOpeningsParams {
  projectId: string | string[];
  from: Date;
  to: Date;
  conversationIds: string[];
  traceIds: string[];
}

/** One of those calls, with what its messages are read from and nothing else. */
export interface SpanConversationOpening {
  conversationId: string;
  projectId: string;
  traceId: string;
  attributes: Record<string, unknown> | undefined;
  events: Array<Record<string, unknown>> | undefined;
}

/**
 * Parameters of getSpanTokenUsage: the billed spans (SPAN_TOKEN_USAGE_OPERATIONS)
 * of the named conversations, over the projects, range and services of the
 * conversation reads.
 */
export interface SpanTokenUsageParams {
  projectId: string | string[];
  from: Date;
  to: Date;
  service?: string | string[];
  /** At most SPAN_CONVERSATIONS_MAX_LIMIT ids, each matched exactly; none reads nothing. */
  conversationIds: string[];
  /** One row per trace too. */
  groupByTrace: boolean;
  /** Input sizes above which a call is priced differently: non-negative integers, in any order. */
  contextThresholds: number[];
}

/** The tokens of the calls of one conversation that are priced alike. */
export interface SpanTokenUsage {
  conversationId: string;
  projectId: string;
  /** Null unless `groupByTrace`. */
  traceId: string | null;
  model: string | null;
  provider: string | null;
  /** UTC day of the span `time`, `YYYY-MM-DD`. */
  day: string;
  /** How many of the thresholds the input tokens of each call exceed; 0 is below the first. */
  contextBand: number;
  calls: number;
  /**
   * Input tokens at full price, call by call: the reported input less the cached
   * read and write it includes, or all of it when they exceed it (the emitter
   * did not include them).
   */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** A call reported reasoning or audio tokens, whose own price is not applied. */
  hasUnpricedTokens: boolean;
  /** Calls with no usable input tokens, or (embeddings aside) no usable output tokens. */
  callsWithoutUsage: number;
  /** A call reported more cached tokens than input tokens. */
  cacheOutsideInput: boolean;
}

/** Parameters of getSpanModels: the range is at most SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS. */
export interface SpanModelsParams {
  projectId: string | string[];
  from: Date;
  to: Date;
}

/** A model called in the range, with its provider when the spans name one. */
export interface SpanModel {
  provider: string | null;
  model: string;
  calls: number;
}

/** Parameters of getSpanConversationTurns: the turns of one conversation over one or more projects. */
export interface SpanConversationTurnsParams {
  /** One project, or a list (deduplicated; a list of one is the single case). */
  projectId: string | string[];
  conversationId: string;
  from: Date;
  to: Date;
  /** 1 to SPAN_CONVERSATION_TURNS_MAX_LIMIT, default the maximum. */
  limit?: number;
}

/** One turn: the spans of the conversation inside one trace of one project. */
export interface SpanConversationTurn {
  /** The project of the trace. */
  projectId: string;
  traceId: string;
  /** Earliest span `time` of the conversation in the trace. */
  startedAt: Date;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  sampled: boolean;
}

/** The whole conversation in the range, whatever the limit of the turns read. */
export interface SpanConversationSummary {
  turns: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  errors: number;
  /** Earliest and latest span `time` of the conversation. */
  firstAt: Date;
  lastAt: Date;
  sampled: boolean;
}

/** Result of getSpanConversationTurns: ascending by start, then trace id; the last `limit` turns when there are more. */
export interface SpanConversationTurnsResult {
  turns: SpanConversationTurn[];
  /** Turns of the conversation in the range, before the limit. */
  total: number;
  /** Sums over every turn, not only the ones returned; null when the conversation has no span in the range. */
  summary: SpanConversationSummary | null;
}

/** Parameters of getSpanHeatmap: the span filters and a required bucket size (as aggregateSpans `bucketSeconds`). */
export interface SpanHeatmapParams extends SpanFilterParams {
  /** Integer from 60 to 86,400; buckets start at multiples of it since the Unix epoch, at most SPAN_ANALYTICS_MAX_BUCKETS of them. */
  bucketSeconds: number;
}

/**
 * One non-empty heatmap cell: `time` is the bucket start of the span `time`,
 * `bucket` the upper-inclusive latency bucket index over
 * LATENCY_HISTOGRAM_BOUNDS_MS (the number of bounds below the duration, the
 * last index is the overflow).
 */
export interface SpanHeatmapCell {
  time: Date;
  bucket: number;
  /** Sums of sample weights. */
  count: number;
  errorCount: number;
}

/** Result of getSpanHeatmap: the latency bounds and the non-empty cells by time, then bucket. */
export interface SpanHeatmap {
  bounds: number[];
  cells: SpanHeatmapCell[];
  /** A counted span has a sample weight above 1: the counts are estimates. */
  estimated: boolean;
}

/**
 * Parameters of getSpanDurationRank: the spans of one project, service and
 * operation (exact names) whose `time` is in `[from, to]`, every kind and
 * status.
 */
export interface SpanDurationRankParams {
  projectId: string | string[];
  serviceName: string;
  operationName: string;
  from: Date;
  to: Date;
  durationMs: number;
}

/**
 * Span counts with a duration below, equal to and at any value, exact on
 * every engine. The percentile rank is `(below + equal / 2) / total`.
 */
export interface SpanDurationRank {
  below: number;
  equal: number;
  total: number;
}

/** Parameters of getSpanAttributeKeys. */
export interface SpanAttributeKeysParams {
  projectId: string | string[];
  from: Date;
  to: Date;
  serviceName?: string;
  /** 1 to SPAN_ATTRIBUTE_KEYS_MAX keys (also the default). */
  limit?: number;
}

/**
 * One attribute key seen in the newest SPAN_ATTRIBUTE_KEYS_SAMPLE matching
 * spans by `time` (spans that share the time of the last sampled one are
 * picked in no particular order). A top-level key is listed as itself, or as
 * `parent.child` per child when its value is an object. `key` is raw: a
 * resource key has no `resource.` prefix. `count` is the number of sampled
 * spans with the key.
 */
export interface SpanAttributeKey {
  key: string;
  source: 'span' | 'resource';
  count: number;
}

/** Result of a span query */
export interface SpanQueryResult {
  spans: SpanRecord[];
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
  executionTimeMs?: number;
}

export type TraceSortBy = 'start_time' | 'duration';

/** Parameters for querying traces */
export interface TraceQueryParams {
  organizationId?: string | string[];
  projectId?: string | string[];
  /** Trace-level service (the trace's `serviceName`), also when `operation` or `attributeFilters` is set. */
  serviceName?: string | string[];
  error?: boolean;
  from: Date;
  to: Date;
  minDurationMs?: number;
  maxDurationMs?: number;
  /** Comparisons on the trace duration in milliseconds; all must hold. */
  durationComparisons?: NumericComparison[];
  /** Comparisons on the number of spans of the trace; all must hold. */
  spanCountComparisons?: NumericComparison[];
  /**
   * `operation` and `attributeFilters` keep traces with at least one span,
   * starting inside [from, to], matching the operation and all attribute
   * filters together. A `resource.` key prefix reads `resourceAttributes`.
   */
  operation?: string;
  attributeFilters?: MetadataFilter[];
  /**
   * Traces that touch any of these services: one span of theirs, starting
   * inside [from, to]; the same span as `operation` and `attributeFilters`
   * when those are set.
   */
  spanServiceName?: string | string[];
  /** Root service of the trace summary; the trace's own `serviceName` when the root span was not seen yet. Any of a list. */
  rootServiceName?: string | string[];
  /** Root operation of the trace summary equals this (1 to OPERATION_EXACT_MAX_LENGTH chars). Looks at the summary only, never at spans. */
  operationExact?: string;
  /** Default `start_time` descending. */
  sortBy?: TraceSortBy;
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
  /**
   * Do not count the matching traces: the result has no `total` (see
   * TraceQueryResultWithoutTotal) and `hasMore` is still exact. For callers
   * that read only the rows (the live tail polls every second). Default false.
   */
  skipTotal?: boolean;
}

/**
 * Parameters of getTraceFacets: the trace filters without paging and sort,
 * plus the most values returned per list (default TRACE_FACETS_DEFAULT_LIMIT,
 * clamped to 1..TRACE_FACETS_MAX_LIMIT). Each facet is computed over the
 * traces matching every filter except its own: status ignores `error`,
 * services ignore `rootServiceName` and `serviceName`, operations ignore
 * `operationExact`.
 */
export type TraceFacetParams = Omit<TraceQueryParams, 'sortBy' | 'sortOrder' | 'limit' | 'offset' | 'skipTotal'> & { limit?: number };

/** Parameters of getTraceStats: the trace filters without paging and sort. */
export type TraceStatsParams = Omit<TraceQueryParams, 'sortBy' | 'sortOrder' | 'limit' | 'offset' | 'skipTotal'>;

/** Totals over every trace matching the filters; zeros when none does. */
export interface TraceStatsResult {
  total: number;
  errorCount: number;
  /** Sum of the traces' span counts. */
  spanCount: number;
  avgDurationMs: number;
  maxDurationMs: number;
}

export interface TraceFacetValue {
  value: string;
  count: number;
}

export interface TraceFacets {
  status: { error: number; ok: number };
  /** Root service (own service when the root is unknown), count desc then byte order, empty names left out. */
  services: TraceFacetValue[];
  /** Root operation, same ordering, null and empty left out. */
  operations: TraceFacetValue[];
}

/**
 * Parameters of getTraceVolume: the trace filters without paging and sort.
 * Traces are selected on `start_time` inside `[from, to]` (both ends
 * inclusive) and every filter applies together.
 */
export type TraceVolumeParams = Omit<TraceQueryParams, 'sortBy' | 'sortOrder' | 'limit' | 'offset' | 'skipTotal'> & {
  /** Integer from SPAN_TIMESERIES_MIN_BUCKET_SECONDS (60) to SPAN_TIMESERIES_MAX_BUCKET_SECONDS (86,400); buckets start at multiples of it since the Unix epoch. */
  bucketSeconds: number;
};

/** One non-empty bucket of getTraceVolume: `time` is the bucket start (UTC, half-open interval). */
export interface TraceVolumeBucket {
  time: Date;
  total: number;
  /** Traces of the bucket with `error` true. */
  errors: number;
}

/** Result of a trace query */
export interface TraceQueryResult {
  traces: TraceRecord[];
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
  executionTimeMs?: number;
}

/**
 * Result of a trace query with `skipTotal`: the same page with `total`
 * absent (not computed, not zero). `hasMore` is exact.
 */
export type TraceQueryResultWithoutTotal = Omit<TraceQueryResult, 'total'> & { total?: undefined };

/** Result of a batch span ingestion */
export interface IngestSpansResult extends IngestResult {
  /**
   * Positions of the spans counted in `ingested` that were there already, for
   * an engine that keeps one of each (TimescaleDB): empty when all are new.
   * Left out by the others, which store the span again and read it once.
   */
  repeated?: number[];
}

/** A service dependency edge */
export interface ServiceDependency {
  source: string;
  target: string;
  /** Sum of the sample weights of the called spans. */
  callCount: number;
  /** Set when a called span has a sample weight above 1. */
  estimated?: true;
}

/** Result of a service dependency query */
export interface ServiceDependencyResult {
  nodes: Array<{ id: string; name: string; callCount: number }>;
  edges: ServiceDependency[];
}

/**
 * Per-service health stats computed over a time window directly from raw spans.
 * p95LatencyMs is a true window percentile (approximate on engines whose native
 * quantile is approximate, e.g. MongoDB/ClickHouse t-digest), not a max of
 * per-bucket percentiles. Calls, errors and average are weighted by the sample
 * weight, the percentile is over the stored spans.
 */
export interface ServiceHealthStat {
  serviceName: string;
  totalCalls: number;
  totalErrors: number;
  avgLatencyMs: number;
  p95LatencyMs: number | null;
  /** Set when a span has a sample weight above 1. */
  estimated?: true;
}

/**
 * Parameters for a time-bucketed span aggregation (volume + latency). Spans
 * are selected on their start time inside `[from, to]`; only non-empty
 * buckets are returned, ascending.
 */
export interface SpanTimeseriesParams {
  projectIds: string[];
  from: Date;
  to: Date;
  /** Calendar bucket (start of hour or day). Required unless `bucketSeconds` is set. */
  bucket?: 'hour' | 'day';
  /**
   * Fixed bucket width in seconds, an integer from 60 to 86,400. Buckets start
   * at multiples of it since the Unix epoch. Overrides `bucket` when set.
   */
  bucketSeconds?: number;
  /** One service or a list (any of them). An empty string means no filter. */
  serviceName?: string | string[];
  /** Keep only spans of these kinds (non-empty), e.g. `['SERVER', 'CONSUMER']` for entry spans. */
  kinds?: SpanKind[];
  /**
   * Filters with the semantics of `SpanQueryParams.attributeFilters`: a key
   * starting with `resource.` reads `resourceAttributes` with the rest of the
   * key, any other key reads `attributes`; every filter must hold.
   */
  attributeFilters?: MetadataFilter[];
  /**
   * One row per (bucket, service) instead of per bucket, each carrying its
   * `serviceName`; counts and percentiles are per service. Rows are ordered
   * by bucket time, then service name (byte order), both ascending.
   */
  groupByService?: boolean;
}

/** One time bucket of span volume + latency percentiles. */
export interface SpanTimeseriesBucket {
  time: Date;
  /** The service of the row; set only when `groupByService` is true. */
  serviceName?: string;
  /** Sums of sample weights; the percentiles are over the stored spans. */
  spanCount: number;
  errorCount: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  /** Set when a span has a sample weight above 1. */
  estimated?: true;
}

/** Parameters for deleting spans by time range */
export interface DeleteSpansByTimeRangeParams {
  projectId: string | string[];
  /** Absent: no lower bound, every row up to `to` whatever its time (year 1 from a zero time, 1960). */
  from?: Date;
  to: Date;
  serviceName?: string | string[];
}

// ============================================================================
// Metric Types
// ============================================================================

/** OTLP metric types */
export type MetricType = 'gauge' | 'sum' | 'histogram' | 'exp_histogram' | 'summary';

/** Histogram/summary bucket data stored in JSONB */
export interface HistogramData {
  sum?: number;
  count?: number;
  min?: number;
  max?: number;
  /** Histogram: bucket counts per explicit bound */
  bucket_counts?: number[];
  explicit_bounds?: number[];
  /**
   * 1.8: id of a canonical bucket grid (e.g. "exp2-s2-v1", exponential
   * histograms re-bucketed at ingest). When set, bucket_counts are the counts
   * on that grid and explicit_bounds is omitted: the engines treat the id as
   * opaque (merge class key, returned as MetricHistogramValue.grid) and the
   * backend expands it to explicit bounds. Takes precedence over
   * explicit_bounds when both are present.
   */
  grid?: string;
  /** ExponentialHistogram fields */
  scale?: number;
  zero_count?: number;
  positive?: { offset: number; bucket_counts: number[] };
  negative?: { offset: number; bucket_counts: number[] };
  /** Summary: quantile values */
  quantile_values?: Array<{ quantile: number; value: number }>;
}

/** A single metric exemplar with trace correlation */
export interface MetricExemplar {
  exemplarValue: number;
  exemplarTime?: Date;
  traceId?: string;
  spanId?: string;
  attributes?: Record<string, unknown>;
}

/** A metric data point record for ingestion */
export interface MetricRecord {
  time: Date;
  organizationId: string;
  projectId: string;
  metricName: string;
  metricType: MetricType;
  value: number;
  isMonotonic?: boolean;
  serviceName: string;
  attributes?: Record<string, unknown>;
  resourceAttributes?: Record<string, unknown>;
  /** 1.8: OTLP unit (e.g. "By", "%", "s"). Engines do not store it; the backend metric catalog does. */
  unit?: string;
  /** 1.8: OTLP description. Engines do not store it; the backend metric catalog does. */
  description?: string;
  /** 1.8: OTLP aggregation temporality of sums and histograms. Engines do not store it; the catalog does. */
  temporality?: 'cumulative' | 'delta';
  histogramData?: HistogramData;
  exemplars?: MetricExemplar[];
}

/** A stored metric record (includes DB-generated id) */
export interface StoredMetricRecord extends MetricRecord {
  id: string;
  hasExemplars: boolean;
}

/** Parameters for querying raw metric data points */
export interface MetricQueryParams {
  organizationId?: string | string[];
  projectId: string | string[];
  metricName?: string | string[];
  metricType?: MetricType | MetricType[];
  serviceName?: string | string[];
  from: Date;
  to: Date;
  fromExclusive?: boolean;
  toExclusive?: boolean;
  /** Filter by label key-value pairs */
  attributes?: Record<string, string>;
  limit?: number;
  offset?: number;
  sortOrder?: 'asc' | 'desc';
  includeExemplars?: boolean;
}

/** Result of a raw metric query */
export interface MetricQueryResult {
  metrics: StoredMetricRecord[];
  total: number;
  hasMore: boolean;
  limit: number;
  offset: number;
  executionTimeMs?: number;
}

/** Aggregation function for metric time-series */
/**
 * hist_last / hist_sum (1.8) work on histogram_data with explicit buckets
 * (explicit_bounds + bucket_counts; exponential histograms are converted to
 * explicit buckets at ingest) and fill MetricTimeBucket.histogram:
 * - hist_last: the histogram of the latest point in the bucket (per group).
 *   For cumulative temporality, where each point is a running total.
 * - hist_sum: element-wise sum of bucket_counts, sum of sum and count, over
 *   every point in the bucket (per group). For delta temporality.
 * Merge classes: only points with IDENTICAL explicit_bounds (same length and
 * same values in order) are added together. A point with a `grid` id
 * (HistogramData.grid) is valid when bucket_counts is a non-empty array; its
 * merge class key is the grid id plus the bucket_counts length (never its
 * bounds), so grid points and explicit-bounds points are separate classes.
 * The pick is the class of the latest point of the bucket (per group); its
 * bounds (or grid id, with bounds []) are returned and points of other classes
 * are skipped (ties on time: engine-defined). Points without histogram_data or
 * buckets are ignored. MetricTimeBucket.value = count.
 */
export type MetricAggregationFn =
  | 'avg'
  | 'sum'
  | 'min'
  | 'max'
  | 'count'
  | 'last'
  | 'p50'
  | 'p95'
  | 'p99'
  | 'hist_last'
  | 'hist_sum';

/** 1.8: a histogram value returned by hist_last / hist_sum. */
export interface MetricHistogramValue {
  /**
   * Explicit upper bounds (length n); counts has n + 1 entries (last is +Inf).
   * Empty when `grid` is set.
   */
  bounds: number[];
  /**
   * 1.8: the canonical grid id of the merge class (HistogramData.grid), set
   * for points stored with a grid instead of explicit bounds. The engines do
   * not know the grid's bounds: `bounds` is then [] and the caller expands
   * the id (counts are the counts on that grid).
   */
  grid?: string;
  counts: number[];
  sum: number;
  count: number;
}

/** Parameters for time-series aggregation of metrics */
export interface MetricAggregateParams {
  organizationId?: string | string[];
  projectId: string | string[];
  metricName: string;
  metricType?: MetricType;
  serviceName?: string | string[];
  from: Date;
  to: Date;
  interval: AggregationInterval;
  aggregation: MetricAggregationFn;
  /** Group results by these label keys */
  groupBy?: string[];
  attributes?: Record<string, string>;
  /**
   * 1.8: group by metric or resource attributes, after groupBy. Each ref adds
   * a label keyed by metricAttrLabel(ref) ("resource." prefix for resource keys).
   */
  groupByAttrs?: MetricAttrRef[];
  /** 1.8: filters on metric or resource attributes, all ANDed. */
  filters?: MetricAttrFilter[];
}

/** Which attribute map a key lives in: data point attributes or resource attributes. */
export type MetricAttrScope = 'metric' | 'resource';

/** A reference to one attribute of a metric data point or of its resource. */
export interface MetricAttrRef {
  scope: MetricAttrScope;
  /** Literal key, dots included ("host.name" is one key, never a path). */
  key: string;
}

/**
 * Attribute filter (1.8). Values compare as text, except gte/lt which compare
 * numerically (a missing or non-numeric value never matches). exists and
 * notExists ignore values. eq/neq take exactly one value, in/nin one or more.
 * neq/nin match data points that lack the key.
 */
export type MetricAttrFilterOp = 'eq' | 'neq' | 'in' | 'nin' | 'exists' | 'notExists' | 'gte' | 'lt';

export interface MetricAttrFilter extends MetricAttrRef {
  op: MetricAttrFilterOp;
  values?: string[];
}

/** Label key of a grouped attribute in MetricTimeBucket.labels. */
export function metricAttrLabel(ref: MetricAttrRef): string {
  return ref.scope === 'resource' ? `resource.${ref.key}` : ref.key;
}

/** A single time bucket in a metric aggregation result */
export interface MetricTimeBucket {
  bucket: Date;
  value: number;
  labels?: Record<string, string>;
  /** 1.8: set for hist_last / hist_sum. */
  histogram?: MetricHistogramValue;
}

/** Result of a metric aggregation query */
export interface MetricAggregateResult {
  metricName: string;
  metricType: MetricType;
  timeseries: MetricTimeBucket[];
  executionTimeMs?: number;
}

/** Parameters for listing distinct metric names */
export interface MetricNamesParams {
  organizationId?: string | string[];
  projectId: string | string[];
  metricType?: MetricType | MetricType[];
  from?: Date;
  to?: Date;
  limit?: number;
  /** 1.8: only names with at least one data point matching every filter (e.g. resource host.name = X). */
  filters?: MetricAttrFilter[];
}

/** Result of metric name listing */
export interface MetricNamesResult {
  names: Array<{ name: string; type: MetricType }>;
  executionTimeMs?: number;
}

/** Parameters for label key/value discovery */
export interface MetricLabelParams {
  organizationId?: string | string[];
  projectId: string | string[];
  /** Required for metric scope. With resource scope, an empty string means every metric. */
  metricName: string;
  from?: Date;
  to?: Date;
  limit?: number;
  /** 1.8: which attribute map keys/values come from. Default 'metric'. */
  scope?: MetricAttrScope;
}

/**
 * 1.8: who sends metrics. One row per distinct value of a resource attribute
 * (for example host.name or service.name) across the projects and window.
 */
export interface MetricSourcesParams {
  organizationId?: string | string[];
  projectId: string | string[];
  from: Date;
  to: Date;
  /** Resource attribute that identifies a source, e.g. "host.name". */
  key: string;
  /** Only count data points whose metric name starts with one of these prefixes. */
  includeMetricPrefixes?: string[];
  /** Ignore data points whose metric name starts with one of these prefixes. */
  excludeMetricPrefixes?: string[];
  /** Other resource attributes collected per source (distinct values, at most 20 each, sorted). */
  coKeys?: string[];
  /** Max sources, ordered by value ascending. Default 500. */
  limit?: number;
}

export interface MetricSource {
  /** Value of the identifying resource attribute (non-empty). */
  value: string;
  /** Projects where the source was seen, sorted. */
  projectIds: string[];
  lastSeen: Date;
  /** Distinct metric names sent by the source in the window. */
  metricCount: number;
  /** Data points in the window. */
  pointCount: number;
  /** Distinct non-empty values per requested co-key, at most 20 (which 20 is engine-defined when there are more), sorted; every requested key present, possibly empty. */
  co: Record<string, string[]>;
}

export interface MetricSourcesResult {
  sources: MetricSource[];
  executionTimeMs?: number;
}

/**
 * 1.9: the same question without the answers folded together: one row per
 * project, metric name and combination of values of some resource attributes,
 * so one read serves every way of listing the sources.
 */
export interface MetricSourceSeriesParams {
  organizationId?: string | string[];
  projectId: string | string[];
  from: Date;
  to: Date;
  /** Resource attributes to split by, e.g. ["host.name", "service.name"]. At least one. */
  keys: string[];
}

export interface MetricSourceSeries {
  projectId: string;
  metricName: string;
  /** Text value per requested key, '' when the points have none. Never all empty. */
  values: Record<string, string>;
  firstSeen: Date;
  lastSeen: Date;
}

export interface MetricSourceSeriesResult {
  /** In no particular order. */
  series: MetricSourceSeries[];
  executionTimeMs?: number;
}

/** Result of metric label query */
export interface MetricLabelResult {
  keys?: string[];
  values?: string[];
  executionTimeMs?: number;
}

/** Result of batch metric ingestion */
export type IngestMetricsResult = IngestResult;

/** Parameters for deleting metrics by time range */
export interface DeleteMetricsByTimeRangeParams {
  projectId: string | string[];
  /** Absent: no lower bound, every row up to `to` whatever its time (year 1 from a zero time, 1960). */
  from?: Date;
  to: Date;
  metricName?: string | string[];
  serviceName?: string | string[];
}

/** A metric summary for dashboard overview */
export interface MetricOverviewItem {
  metricName: string;
  metricType: MetricType;
  serviceName: string;
  latestValue: number;
  avgValue: number;
  minValue: number;
  maxValue: number;
  pointCount: number;
}

/** Parameters for metrics overview */
export interface MetricsOverviewParams {
  projectId: string | string[];
  from: Date;
  to: Date;
  serviceName?: string;
}

/** Result of metrics overview query */
export interface MetricsOverviewResult {
  services: Array<{
    serviceName: string;
    metrics: MetricOverviewItem[];
  }>;
  executionTimeMs?: number;
}

// ============================================================================
// 1.6 contract: log histogram, facets, metadata keys (spec 6.4)
// ============================================================================

/**
 * Log volume over time. Buckets are aligned to multiples of `bucketSeconds`
 * since the Unix epoch (UTC) and zero-filled across the filter's range.
 */
export interface LogHistogramParams extends LogFilterParams {
  /** Positive integer; at most MAX_HISTOGRAM_BUCKETS buckets in the range. */
  bucketSeconds: number;
}

export interface LogHistogramBucket {
  /** Bucket start. */
  time: Date;
  total: number;
  /** Levels with a zero count are omitted. */
  byLevel: Partial<Record<LogLevel, number>>;
}

export interface LogHistogramResult {
  buckets: LogHistogramBucket[];
  bucketSeconds: number;
}

export type LogFacetField = { builtin: 'level' | 'service' | 'hostname' } | { metadata: string };

/** Top values per field over the logs matching every filter (including one on the faceted field). */
export interface LogFacetsParams extends LogFilterParams {
  /** 1 to FACETS_MAX_FIELDS fields, no duplicates. */
  fields: LogFacetField[];
  /** Values per field, default FACETS_DEFAULT_LIMIT, clamped to 1..FACETS_MAX_LIMIT. */
  limit?: number;
  /**
   * Most matching logs counted, the newest first (time, then id, descending);
   * default and maximum FACETS_SAMPLE_SIZE.
   */
  sampleSize?: number;
  /**
   * Only the newest `scanLimit` logs of each project in the window (before
   * the filters) are considered; default and maximum FACETS_SCAN_LIMIT.
   */
  scanLimit?: number;
}

export interface LogFacet {
  /** `'level' | 'service' | 'hostname'` or `'metadata.<key>'`. */
  field: string;
  /** Count desc, then value byte order; values are text forms, empty strings skipped. */
  values: { value: string; count: number }[];
  /** Matching logs with a present value that is not in `values`. */
  otherCount: number;
}

export interface LogFacetsResult {
  /** One entry per requested field, in request order. */
  facets: LogFacet[];
  /**
   * Logs the facets were counted over: the newest matching logs among the
   * newest `scanLimit` logs of each project, at most `sampleSize`. Every
   * matching log of the window when it has fewer logs than both limits.
   */
  sampleSize: number;
}

/** A random sample of the logs matching the filters, spread over the whole range (log-sample.ts). */
export interface LogSampleParams extends LogFilterParams {
  /** Logs to return, default and maximum LOG_SAMPLE_SIZE. */
  size: number;
  /** A non-negative integer: the same seed over the same logs gives the same sample. */
  seed: number;
  /** Logs to read from, about; default and maximum LOG_SAMPLE_SCAN_LIMIT. */
  scanLimit?: number;
  /** Time for all the reads of the sample together; never more than the limit of one log read. */
  timeoutMs?: number;
}

export interface SampledLog {
  id: string;
  time: Date;
  service: string;
  level: LogLevel;
  /** The first LOG_SAMPLE_MESSAGE_CHARS characters. */
  message: string;
}

export interface LogSampleResult {
  /** In no particular order. */
  logs: SampledLog[];
  /** Logs matching the filters. */
  total: number;
  /** True when `logs` are all of them. */
  exact: boolean;
  /** True when `total` was worked out from a part of the range instead of counted. */
  totalEstimated: boolean;
  /**
   * Present when the logs come from random time windows and not from the whole
   * range: they are not independent of each other (a burst is in a window or
   * it is not), and something short may be missed altogether.
   */
  windows?: LogSampleWindows;
}

export interface LogSampleWindows {
  /** Equal parts of the range, each with one window: `floor((time - from) * strata / span)`. */
  strata: number;
  /** Part of the range the windows cover. */
  coverage: number;
  /** Matching logs in the windows, of which `logs` are a sample. */
  matched: number;
}

/** Metadata keys seen in the most recent `sampleSize` logs of the range (at most DISCOVER_MAX_KEYS keys). */
export interface DiscoverMetadataKeysParams {
  projectId: string | string[];
  from: Date;
  to: Date;
  /** Default DISCOVER_DEFAULT_SAMPLE_SIZE, clamped to 1..DISCOVER_MAX_SAMPLE_SIZE. */
  sampleSize?: number;
  /**
   * Only logs of these services. Applied before the sample is taken, so a
   * quiet service is not lost next to a busy one.
   */
  service?: string | string[];
  /** Levels of nested objects spelled out in a key. Default 2, clamped to 1..DISCOVER_MAX_DEPTH. */
  depth?: number;
  /**
   * Only logs of these minutes (any instant of each), at most
   * DISCOVER_MAX_MINUTES: what getServiceActivity says about a service. The
   * read is then bound by those minutes, not by the range.
   */
  minutes?: Date[];
}

export interface ServiceActivityParams {
  projectId: string | string[];
  /** Whole minutes: the range grows to the minutes `from` and `to` are in. */
  from: Date;
  to: Date;
  /** Newest minutes given per service, default SERVICE_ACTIVITY_DEFAULT_MINUTES, 1..DISCOVER_MAX_MINUTES. */
  minutes?: number;
  /** Most services, the most recently active first. Default SERVICE_ACTIVITY_DEFAULT_LIMIT. */
  limit?: number;
}

export interface ServiceActivity {
  service: string;
  /** Starts of the newest minutes with a log of the service, newest first. */
  minutes: Date[];
}

export interface ServiceActivityResult {
  /** Most recently active first, then by name. */
  services: ServiceActivity[];
  /**
   * False when part of the range could not be answered without reading its
   * logs: a service that is not listed may still have some there.
   */
  complete: boolean;
}

export interface MetadataKeyOccurrence {
  /** Top-level key, or a dotted path through nested objects up to `depth` (names may contain dots). */
  key: string;
  /** Number of sampled logs that have the key. */
  occurrences: number;
}

// ============================================================================
// 1.6 contract: operation stats and latency histogram (spec 6.4)
// ============================================================================

/**
 * Per-operation stats over entry spans: spans whose kind is in `kinds`
 * (default DEFAULT_OPERATION_KINDS). With `kinds` omitted and no such span in
 * scope, the root spans of the same scope are used instead.
 */
export interface OperationStatsParams {
  /** One project or several: a service and operation of several projects is one row. */
  projectId: string | string[];
  service?: string;
  from: Date;
  to: Date;
  /**
   * Entry spans of these kinds (default SERVER and CONSUMER, falling back to
   * the root spans when the scope has none). `'all'` selects every span of
   * the scope, spans stored without a kind included, with no fallback.
   */
  kinds?: SpanKind[] | 'all';
  /** Exact operation name (1 to OPERATION_EXACT_MAX_LENGTH chars), applied after the entry selection. */
  operationExact?: string;
  /** Default OPERATION_STATS_DEFAULT_LIMIT, clamped to 1..OPERATION_STATS_MAX_LIMIT. */
  limit?: number;
}

export interface OperationStat {
  service: string;
  operation: string;
  /** Sum of the sample weights. */
  count: number;
  /** Sum of the sample weights of the spans with status code ERROR. */
  errorCount: number;
  /** Weighted by the sample weight; the percentiles are over the stored spans. */
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  /** Set when a span has a sample weight above 1. */
  estimated?: true;
}

/** Latency distribution of the same entry spans as getOperationStats. */
export interface LatencyHistogramParams {
  projectId: string | string[];
  service?: string;
  operation?: string;
  from: Date;
  to: Date;
}

export interface LatencyHistogramResult {
  /** LATENCY_HISTOGRAM_BOUNDS_MS. */
  bounds: number[];
  /**
   * `bounds.length + 1` counts (sums of sample weights), upper-inclusive: `counts[i]` holds spans with
   * `bounds[i - 1] < duration <= bounds[i]`, the last one `> 60000` ms.
   */
  counts: number[];
  /** Set when a counted span has a sample weight above 1. */
  estimated?: true;
}

// ============================================================================
// 1.6 contract: sessions (orchestrator addition)
// ============================================================================

/**
 * Sessions of one or more projects: logs in range with a non-empty session
 * id, grouped by (project, session id), ordered by last event desc, then
 * session id byte order, then project id byte order.
 */
export interface ListSessionsParams {
  /** One project, or a list (deduplicated; a list of one is the single case). */
  projectId: string | string[];
  from: Date;
  to: Date;
  /** Positive integer, clamped to SESSIONS_MAX_LIMIT. */
  limit: number;
  /** `nextCursor` of the previous page. */
  cursor?: string;
  /** Applied to events before grouping. */
  service?: string;
}

export interface SessionSummary {
  /** The project the session belongs to. */
  projectId: string;
  sessionId: string;
  /** Byte-order smallest service among the grouped events. */
  service: string;
  firstEvent: Date;
  lastEvent: Date;
  eventCount: number;
  /** Events with level error or critical. */
  errorCount: number;
}

export interface ListSessionsResult {
  sessions: SessionSummary[];
  /** Present only when more rows exist. */
  nextCursor?: string;
}

export interface HasSessionsParams {
  projectId: string;
  from: Date;
  to: Date;
}
