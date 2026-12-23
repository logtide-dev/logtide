import type { LogRegex } from '@logtide/shared';
import type {
  EngineType,
  LogRecord,
  StoredLogRecord,
  QueryParams,
  QueryResult,
  AggregateParams,
  AggregateResult,
  IngestResult,
  IngestReturningResult,
  HealthStatus,
  EngineCapabilities,
  GetByIdParams,
  GetByIdsParams,
  CountParams,
  CountResult,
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
  TraceFacetParams,
  TraceFacets,
  TraceVolumeParams,
  TraceVolumeBucket,
  SpanConversationsParams,
  SpanConversationsResult,
  SpanConversationTurnsParams,
  SpanModel,
  SpanModelsParams,
  SpanTokenUsage,
  SpanTokenUsageParams,
  SpanConversationOpening,
  SpanConversationOpeningsParams,
  SpanConversationTurnsResult,
  SpanAggregateParams,
  SpanAggregateResult,
  SpanHeatmapParams,
  SpanHeatmap,
  SpanDurationRankParams,
  SpanDurationRank,
  SpanAttributeKeysParams,
  SpanAttributeKey,
  TraceStatsParams,
  TraceStatsResult,
  TraceQueryParams,
  TraceQueryResult,
  TraceQueryResultWithoutTotal,
  IngestSpansResult,
  UpsertTracesResult,
  ServiceDependencyResult,
  ServiceHealthStat,
  SpanTimeseriesParams,
  SpanTimeseriesBucket,
  DeleteSpansByTimeRangeParams,
  MetricRecord,
  MetricQueryParams,
  MetricQueryResult,
  MetricAggregateParams,
  MetricAggregateResult,
  MetricNamesParams,
  MetricNamesResult,
  MetricLabelParams,
  MetricLabelResult,
  IngestMetricsResult,
  DeleteMetricsByTimeRangeParams,
  MetricsOverviewParams,
  MetricsOverviewResult,
  MetricSourcesParams,
  MetricSourceSeriesParams,
  MetricSourceSeriesResult,
  MetricSourcesResult,
  LogHistogramParams,
  LogHistogramResult,
  LogFacetsParams,
  LogFacetsResult,
  LogSampleParams,
  LogSampleResult,
  DiscoverMetadataKeysParams,
  ServiceActivityParams,
  ServiceActivityResult,
  MetadataKeyOccurrence,
  OperationStatsParams,
  OperationStat,
  LatencyHistogramParams,
  LatencyHistogramResult,
  ListSessionsParams,
  ListSessionsResult,
  HasSessionsParams,
} from './types.js';

/**
 * Shared public surface for Reservoir and ReservoirBuffered.
 *
 * Both the core client and the async buffer decorator implement this interface
 * so downstream code can depend on the shared contract without widening to a
 * union type. Buffer-specific methods (start/stop/metrics) are intentionally
 * not part of this interface.
 */
export interface IReservoir {
  initialize(): Promise<void>;

  ingest(logs: LogRecord[]): Promise<IngestResult>;
  ingestReturning(logs: LogRecord[]): Promise<IngestReturningResult>;
  query(params: QueryParams): Promise<QueryResult<StoredLogRecord>>;
  aggregate(params: AggregateParams): Promise<AggregateResult>;

  healthCheck(): Promise<HealthStatus>;
  getCapabilities(): EngineCapabilities;

  /**
   * Asks the server, before something is saved, whether it will run these
   * regexes: what engineRegexProblem cannot know. The message for the user, or
   * null. Rejects when the server cannot be asked.
   */
  regexProblem(regexes: readonly LogRegex[]): Promise<string | null>;

  getById(params: GetByIdParams): Promise<StoredLogRecord | null>;
  getByIds(params: GetByIdsParams): Promise<StoredLogRecord[]>;
  count(params: CountParams): Promise<CountResult>;
  countEstimate(params: CountParams): Promise<CountResult>;
  distinct(params: DistinctParams): Promise<DistinctResult>;
  topValues(params: TopValuesParams): Promise<TopValuesResult>;
  deleteByTimeRange(params: DeleteByTimeRangeParams): Promise<DeleteResult>;
  /** Drop all telemetry older than `cutoff` for every project (max retention). */
  dropOlderThan(cutoff: Date): Promise<DeleteResult>;
  /** Zero-filled, epoch-aligned log volume per level. */
  histogram(params: LogHistogramParams): Promise<LogHistogramResult>;
  /** Top values per field over the matching logs. */
  facets(params: LogFacetsParams): Promise<LogFacetsResult>;
  /** A random sample of the matching logs, spread over the range; every one when there are fewer than `size`. */
  sampleLogs(params: LogSampleParams): Promise<LogSampleResult>;
  /** Metadata keys of the most recent logs (top level and one nested level). */
  discoverMetadataKeys(params: DiscoverMetadataKeysParams): Promise<MetadataKeyOccurrence[]>;
  /** When each service last wrote, from what the engine keeps for it, without reading the logs of the range. */
  getServiceActivity(params: ServiceActivityParams): Promise<ServiceActivityResult>;
  /** Sessions grouped from logs, cursor paginated. */
  listSessions(params: ListSessionsParams): Promise<ListSessionsResult>;
  /** Whether any log in range carries a session id. */
  hasSessions(params: HasSessionsParams): Promise<boolean>;

  // Spans & traces
  ingestSpans(spans: SpanRecord[]): Promise<IngestSpansResult>;
  upsertTrace(trace: TraceRecord): Promise<void>;
  /** Merge partial trace summaries in one write (see StorageEngine.upsertTraces). */
  upsertTraces(traces: TraceRecord[]): Promise<UpsertTracesResult>;
  /** See StorageEngine.refreshLogVolume. */
  refreshLogVolume(): Promise<void>;
  /** See StorageEngine.refreshSpanTotals. */
  refreshSpanTotals(): Promise<boolean>;
  querySpans(params: SpanQueryParams): Promise<SpanQueryResult>;
  /** One span per span id (the last stored wins) over one project or several. */
  getSpansByTraceId(traceId: string, projectId: string | string[], opts?: { limit?: number }): Promise<SpanRecord[]>;
  /** With `skipTotal: true` the count is not run and the result has no `total`. */
  queryTraces(params: TraceQueryParams & { skipTotal: true }): Promise<TraceQueryResultWithoutTotal>;
  queryTraces(params: TraceQueryParams & { skipTotal?: false }): Promise<TraceQueryResult>;
  queryTraces(params: TraceQueryParams): Promise<TraceQueryResult | TraceQueryResultWithoutTotal>;
  /** Status, root service and root operation counts, each over the traces matching every filter except its own. */
  getTraceFacets(params: TraceFacetParams): Promise<TraceFacets>;
  /** Traces per epoch-aligned time bucket with the number of errors; non-empty buckets only, ascending. */
  getTraceVolume(params: TraceVolumeParams): Promise<TraceVolumeBucket[]>;
  /** With several projects, their summaries of the trace merged into one. */
  getTraceById(traceId: string, projectId: string | string[]): Promise<TraceRecord | null>;
  /** Calls between services; with several projects, calls across them too (a service name is one node). */
  getServiceDependencies(
    projectId: string | string[],
    from?: Date,
    to?: Date,
  ): Promise<ServiceDependencyResult>;
  /** Distinct service names that appear in traces within the time range. */
  getTraceServices(projectId: string | string[], from?: Date, to?: Date): Promise<string[]>;
  /** Per-service health stats (calls, errors, avg + true window p95) from raw spans; one row per service name. */
  getServiceHealthStats(projectId: string | string[], from?: Date, to?: Date): Promise<ServiceHealthStat[]>;
  /** Time-bucketed span volume + latency percentiles from raw spans (all engines). */
  getSpanTimeseries(params: SpanTimeseriesParams): Promise<SpanTimeseriesBucket[]>;
  deleteSpansByTimeRange(params: DeleteSpansByTimeRangeParams): Promise<DeleteResult>;
  /** Per-operation count, errors and latency percentiles over entry spans. */
  getOperationStats(params: OperationStatsParams): Promise<OperationStat[]>;
  /** Latency distribution of entry spans over LATENCY_HISTOGRAM_BOUNDS_MS. */
  getLatencyHistogram(params: LatencyHistogramParams): Promise<LatencyHistogramResult>;
  /** Span counts, errors and latency per group (zero, one or two dimensions), top groups by `orderBy`. */
  aggregateSpans(params: SpanAggregateParams): Promise<SpanAggregateResult>;
  /** Conversations (spans sharing a `gen_ai.conversation.id`) with turns, model calls, tokens and errors, sorted and paged. */
  getSpanConversations(params: SpanConversationsParams): Promise<SpanConversationsResult>;
  /** Tokens of the model calls and embeddings of the named conversations, grouped by project, model, provider, day and context band. */
  getSpanTokenUsage(params: SpanTokenUsageParams): Promise<SpanTokenUsage[]>;
  /** The first SPAN_CONVERSATION_OPENING_CALLS model calls of each named conversation in the named traces, by time then span id. */
  getSpanConversationOpenings(params: SpanConversationOpeningsParams): Promise<SpanConversationOpening[]>;
  /** The models called in the range, with their provider and how many calls. */
  getSpanModels(params: SpanModelsParams): Promise<SpanModel[]>;
  /** The turns (traces) of one conversation, ascending; the last `limit` when there are more. */
  getSpanConversationTurns(params: SpanConversationTurnsParams): Promise<SpanConversationTurnsResult>;

  /** Span counts per (epoch-aligned time bucket, latency bucket over LATENCY_HISTOGRAM_BOUNDS_MS), non-empty cells only. */
  getSpanHeatmap(params: SpanHeatmapParams): Promise<SpanHeatmap>;
  /** Exact counts of the spans of one service and operation below and at a duration. */
  getSpanDurationRank(params: SpanDurationRankParams): Promise<SpanDurationRank>;
  /** Attribute and resource keys of the newest SPAN_ATTRIBUTE_KEYS_SAMPLE matching spans, most frequent first. */
  getSpanAttributeKeys(params: SpanAttributeKeysParams): Promise<SpanAttributeKey[]>;
  /** Totals (traces, errors, spans, average and largest duration) over every trace matching the filters. */
  getTraceStats(params: TraceStatsParams): Promise<TraceStatsResult>;

  // Metrics
  ingestMetrics(metrics: MetricRecord[]): Promise<IngestMetricsResult>;
  queryMetrics(params: MetricQueryParams): Promise<MetricQueryResult>;
  aggregateMetrics(params: MetricAggregateParams): Promise<MetricAggregateResult>;
  getMetricNames(params: MetricNamesParams): Promise<MetricNamesResult>;
  getMetricLabelKeys(params: MetricLabelParams): Promise<MetricLabelResult>;
  getMetricLabelValues(params: MetricLabelParams, labelKey: string): Promise<MetricLabelResult>;
  deleteMetricsByTimeRange(params: DeleteMetricsByTimeRangeParams): Promise<DeleteResult>;
  getMetricsOverview(params: MetricsOverviewParams): Promise<MetricsOverviewResult>;
  /** 1.8: distinct metric sources (values of a resource attribute) */
  getMetricSources(params: MetricSourcesParams): Promise<MetricSourcesResult>;
  getMetricSourceSeries(params: MetricSourceSeriesParams): Promise<MetricSourceSeriesResult>;

  /**
   * Hard-purge all logs, spans, and metrics for a project across every
   * storage engine. Called by the background hard-delete worker after the
   * soft-delete grace window expires, before the projects row is removed from
   * Postgres.
   */
  purgeProject(projectId: string): Promise<DeleteResult>;

  // Lifecycle & introspection
  getEngineType(): EngineType;
  close(): Promise<void>;
}
