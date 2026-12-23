// Core types
export { GLOBAL_SCOPE } from './core/types.js';
export type { GlobalScope } from './core/types.js';
export type {
  LogLevel,
  SpanKind,
  SpanStatusCode,
  EngineType,
  StorageTier,
  SearchMode,
  FilterOperator,
  AggregationInterval,
  LogRecord,
  StoredLogRecord,
  Filter,
  QueryParams,
  QueryResult,
  AggregateParams,
  AggregateResult,
  TimeBucket,
  IngestResult,
  IngestReturningResult,
  UnstoredRow,
  HealthStatus,
  EngineCapabilities,
  StorageSegment,
  StorageConfig,
  GetByIdParams,
  GetByIdsParams,
  CountParams,
  CountResult,
  TotalAccuracy,
  DistinctParams,
  DistinctResult,
  TopValuesParams,
  TopValuesResult,
  DeleteByTimeRangeParams,
  DeleteResult,
  SpanRecord,
  TraceRecord,
  SpanQueryParams,
  SpanQueryResult,
  TraceQueryParams,
  TraceQueryResult,
  TraceQueryResultWithoutTotal,
  TraceFacetParams,
  TraceFacetValue,
  TraceFacets,
  TraceVolumeParams,
  TraceVolumeBucket,
  IngestSpansResult,
  UpsertTracesResult,
  ServiceDependency,
  ServiceDependencyResult,
  ServiceHealthStat,
  SpanTimeseriesParams,
  SpanTimeseriesBucket,
  SpanFilterParams,
  SpanGroupField,
  SpanGroupDimension,
  SpanAggregateOrderBy,
  SpanAggregateParams,
  SpanConversationSortBy,
  SpanConversationsParams,
  SpanConversationsResult,
  SpanConversation,
  SpanConversationTurnsParams,
  SpanModel,
  SpanModelsParams,
  SpanTokenUsage,
  SpanTokenUsageParams,
  SpanConversationOpening,
  SpanConversationOpeningsParams,
  SpanConversationTurnsResult,
  SpanConversationSummary,
  SpanConversationTurn,
  SpanAggregateGroup,
  SpanAggregateSeriesPoint,
  SpanHeatmapParams,
  SpanHeatmapCell,
  SpanHeatmap,
  SpanDurationRankParams,
  SpanDurationRank,
  SpanAttributeKeysParams,
  SpanAttributeKey,
  TraceStatsParams,
  TraceStatsResult,
  SpanAggregateResult,
  DeleteSpansByTimeRangeParams,
  MetricType,
  HistogramData,
  MetricExemplar,
  MetricRecord,
  StoredMetricRecord,
  MetricQueryParams,
  MetricQueryResult,
  MetricAggregationFn,
  MetricAggregateParams,
  MetricTimeBucket,
  MetricAggregateResult,
  MetricNamesParams,
  MetricNamesResult,
  MetricLabelParams,
  MetricLabelResult,
  IngestMetricsResult,
  DeleteMetricsByTimeRangeParams,
  MetricOverviewItem,
  MetricsOverviewParams,
  MetricsOverviewResult,
  // 1.8 metrics contract
  MetricAttrScope,
  MetricAttrRef,
  MetricAttrFilterOp,
  MetricAttrFilter,
  MetricSourcesParams,
  MetricSourceSeries,
  MetricSourceSeriesParams,
  MetricSourceSeriesResult,
  MetricSource,
  MetricSourcesResult,
  MetricHistogramValue,
} from './core/types.js';
export { metricAttrLabel } from './core/types.js';
// 1.6 contract types
export type {
  TextQuery,
  LogExclude,
  CompiledNode,
  LogFilterParams,
  LogHistogramParams,
  LogHistogramBucket,
  LogHistogramResult,
  LogFacetField,
  LogFacetsParams,
  LogFacet,
  LogFacetsResult,
  LogSampleParams,
  LogSampleResult,
  LogSampleWindows,
  SampledLog,
  DiscoverMetadataKeysParams,
  ServiceActivityParams,
  ServiceActivity,
  ServiceActivityResult,
  MetadataKeyOccurrence,
  OperationStatsParams,
  OperationStat,
  LatencyHistogramParams,
  LatencyHistogramResult,
  SpanSortBy,
  TraceSortBy,
  ListSessionsParams,
  SessionSummary,
  ListSessionsResult,
  HasSessionsParams,
} from './core/types.js';

// Core abstractions
export { StorageEngine } from './core/storage-engine.js';
export { QueryTranslator } from './core/query-translator.js';
export type { NativeQuery } from './core/query-translator.js';
export { isWriteFailed } from './core/ingest-outcome.js';
export { MAX_JSON_DEPTH, cleanJson, inspectJson, storableText, type JsonState } from './core/storable.js';
export { NotImplementedError, QueryTimeoutError, RegexNotSupportedError, asQueryTimeout } from './core/errors.js';
export {
  MAX_HISTOGRAM_BUCKETS,
  FACETS_DEFAULT_LIMIT,
  FACETS_MAX_LIMIT,
  FACETS_MAX_FIELDS,
  FACETS_SAMPLE_SIZE,
  FACETS_SCAN_LIMIT,
  DISCOVER_DEFAULT_SAMPLE_SIZE,
  DISCOVER_MAX_SAMPLE_SIZE,
  DISCOVER_MAX_KEYS,
  OPERATION_STATS_DEFAULT_LIMIT,
  OPERATION_STATS_MAX_LIMIT,
  TRACE_FACETS_DEFAULT_LIMIT,
  TRACE_FACETS_MAX_LIMIT,
  OPERATION_EXACT_MAX_LENGTH,
  DEFAULT_OPERATION_KINDS,
  LATENCY_HISTOGRAM_BOUNDS_MS,
  SESSIONS_MAX_LIMIT,
  ANALYTICS_TIMEOUT_MS,
  SPAN_ANALYTICS_MAX_RANGE_MS,
  SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS,
  SPAN_ANALYTICS_MAX_BUCKETS,
  SPAN_AGGREGATE_DEFAULT_LIMIT,
  SPAN_AGGREGATE_MAX_LIMIT,
  SPAN_AGGREGATE_MAX_ONLY_GROUPS,
  SPAN_AGGREGATE_MAX_MIN_STORED,
  SPAN_AGGREGATE_TOTAL_GROUPS_CAP,
  SPAN_CONVERSATION_ATTRIBUTE,
  SPAN_CONVERSATION_CALL_OPERATIONS,
  SPAN_CONVERSATION_TOKEN_KEYS,
  SPAN_CONVERSATION_MAX_TOKEN_VALUE,
  SPAN_CONVERSATIONS_DEFAULT_LIMIT,
  SPAN_CONVERSATIONS_MAX_LIMIT,
  SPAN_CONVERSATIONS_MAX_CANDIDATES,
  SPAN_CONVERSATION_OPENING_CALLS,
  SPAN_CONVERSATIONS_MAX_OFFSET,
  SPAN_CONVERSATION_ID_MAX_LENGTH,
  SPAN_CONVERSATION_TURNS_MAX_LIMIT,
  SPAN_TOKEN_USAGE_OPERATIONS,
  SPAN_CACHE_TOKEN_KEYS,
  SPAN_UNPRICED_TOKEN_KEYS,
  SPAN_GROUP_ATTRIBUTE_MAX_LENGTH,
  SPAN_ATTRIBUTE_KEYS_SAMPLE,
  SPAN_ATTRIBUTE_KEYS_MAX,
  LOG_SAMPLE_SIZE,
  LOG_SAMPLE_SCAN_LIMIT,
  LOG_SAMPLE_MESSAGE_CHARS,
} from './core/constants.js';
export { conversationIdOf, isModelCall, isBilledCall, billedTokens, modelOf, providerOf } from './core/conversation.js';
export {
  normalizeSpanRecord,
  normalizeSpanFilterParams,
  normalizeSpanAggregateParams,
  normalizeSpanConversationsParams,
  normalizeSpanConversationTurnsParams,
  normalizeSpanModelsParams,
  normalizeSpanTokenUsageParams,

  normalizeSpanHeatmapParams,
  normalizeSpanDurationRankParams,
  normalizeSpanAttributeKeysParams,
} from './core/normalize.js';
export {
  histogramBucketStarts,
  zeroFillHistogram,
  facetFieldName,
  buildFacet,
  countMetadataKeys,
  latencyBucketIndex,
  encodeSessionCursor,
  decodeSessionCursor,
  compareByteOrder,
} from './core/aggregation-helpers.js';
export { legacySearchToTextQuery, isEmptyTextQuery } from './core/text-query.js';
export { compileLogSearch, mergeCompiledSearch } from './core/log-search.js';
export { engineRegexProblem, toJs, toPcre, toPostgres, toRe2 } from './core/regex-dialect.js';
export { expressionRegexes } from './core/log-expression.js';
export type { CompiledLogSearch } from './core/log-search.js';

// Factory and client
export { StorageEngineFactory } from './factory.js';
export type { EngineOptions } from './factory.js';
export { Reservoir } from './client.js';
export type { IReservoir } from './core/reservoir-interface.js';

// Engines - TimescaleDB
export { TimescaleEngine, TimescaleQueryTranslator } from './engines/timescale/index.js';
export type { TimescaleEngineOptions } from './engines/timescale/index.js';

// Engines - ClickHouse
export { ClickHouseEngine, ClickHouseQueryTranslator } from './engines/clickhouse/index.js';
export type { ClickHouseEngineOptions } from './engines/clickhouse/index.js';

// Engines - MongoDB
export { MongoDBEngine, MongoDBQueryTranslator } from './engines/mongodb/index.js';
export type { MongoDBEngineOptions } from './engines/mongodb/index.js';

// Buffered (async buffer layer)
export * from './buffered/index.js';
export { isVolumeOnlyFilter, splitWholeMinutes, splitByStaleMinutes } from './core/log-volume.js';
export type { VolumeRange, StaleSpan } from './core/log-volume.js';
