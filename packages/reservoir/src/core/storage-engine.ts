import type { LogRegex } from '@logtide/shared';
import type {
  StorageConfig,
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
  StorageSegment,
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
import { NotImplementedError } from './errors.js';

/**
 * Abstract base class for storage engines.
 *
 * All storage engine implementations (TimescaleDB, ClickHouse, etc.)
 * must extend this class and implement all abstract methods.
 *
 * The 1.6 contract methods (histogram, facets, discoverMetadataKeys,
 * listSessions, hasSessions, getOperationStats, getLatencyHistogram) have
 * default bodies that reject with NotImplementedError until an engine
 * overrides them. The Reservoir client normalizes params before calling them.
 */
export abstract class StorageEngine {
  protected config: StorageConfig;

  constructor(config: StorageConfig) {
    this.config = config;
  }

  /** Connect to the storage backend */
  abstract connect(): Promise<void>;

  /** Disconnect and clean up resources */
  abstract disconnect(): Promise<void>;

  /** Check storage health and connectivity */
  abstract healthCheck(): Promise<HealthStatus>;

  /** Initialize schema (idempotent - safe to call multiple times) */
  abstract initialize(): Promise<void>;

  /** Migrate schema to a target version */
  abstract migrate(version: string): Promise<void>;

  /** Ingest a batch of log records */
  abstract ingest(logs: LogRecord[]): Promise<IngestResult>;

  /** Ingest a batch and return inserted records with IDs */
  abstract ingestReturning(logs: LogRecord[]): Promise<IngestReturningResult>;

  /** Query logs with filters and pagination */
  abstract query(params: QueryParams): Promise<QueryResult<StoredLogRecord>>;

  /** Time-series aggregation */
  abstract aggregate(params: AggregateParams): Promise<AggregateResult>;

  /** Get engine capabilities */
  abstract getCapabilities(): EngineCapabilities;

  /** See IReservoir.regexProblem. An engine that knows all of it beforehand has nothing to ask. */
  async regexProblem(_regexes: readonly LogRegex[]): Promise<string | null> {
    return null;
  }

  /** Get storage segments in a time range (for tiering) */
  abstract getSegments(startTime: Date, endTime: Date): Promise<StorageSegment[]>;

  /** Get a single log by ID */
  abstract getById(params: GetByIdParams): Promise<StoredLogRecord | null>;

  /** Get multiple logs by IDs */
  abstract getByIds(params: GetByIdsParams): Promise<StoredLogRecord[]>;

  /** Count logs matching filters */
  abstract count(params: CountParams): Promise<CountResult>;

  /** Estimate count using query planner (fast, approximate) */
  abstract countEstimate(params: CountParams): Promise<CountResult>;

  /** Get distinct values for a field */
  abstract distinct(params: DistinctParams): Promise<DistinctResult>;

  /** Get top values for a field (GROUP BY + COUNT) */
  abstract topValues(params: TopValuesParams): Promise<TopValuesResult>;

  /** Delete logs by time range */
  abstract deleteByTimeRange(params: DeleteByTimeRangeParams): Promise<DeleteResult>;

  /**
   * Delete every log, span, trace summary, metric (with its rollups) and
   * exemplar of a project, whatever their time: ingestion accepts any
   * timestamp (year 1 from a zero time, year 2150 from a broken clock), so a
   * purge bounded in time leaves rows behind.
   */
  abstract purgeProject(projectId: string): Promise<DeleteResult>;

  /**
   * Drop all logs, spans, traces and metrics older than `cutoff`, for every
   * project: the max-retention pass of the retention job. Engines drop whole
   * storage units where they can (TimescaleDB chunks, ClickHouse partitions),
   * so data may survive up to one unit past the cutoff; shorter per-project
   * retentions use the time-range deletes.
   */
  abstract dropOlderThan(cutoff: Date): Promise<DeleteResult>;

  /**
   * Brings a hand-kept log volume aggregate up to date (MongoDB); a no-op for
   * engines whose database maintains it (ClickHouse projection, TimescaleDB
   * continuous aggregate). Safe to call from several processes; call it about
   * once a minute.
   */
  async refreshLogVolume(): Promise<void> {}

  /**
   * Brings the hourly span totals up to date: builds hours that are missing,
   * newest first, and those that changed since. One call does a bounded piece
   * of the work and resolves true when nothing is left. Safe to call from
   * several processes; call it about once a minute. Reads never wait for it:
   * an hour that is not built is read from the spans.
   */
  async refreshSpanTotals(): Promise<boolean> {
    return true;
  }

  /** Zero-filled, epoch-aligned log volume per level (1.6) */
  async histogram(_params: LogHistogramParams): Promise<LogHistogramResult> {
    throw new NotImplementedError('histogram', this.constructor.name);
  }

  /** Top values per field over the matching logs (1.6) */
  async facets(_params: LogFacetsParams): Promise<LogFacetsResult> {
    throw new NotImplementedError('facets', this.constructor.name);
  }

  /** A random sample of the matching logs, spread over the range (1.10) */
  async sampleLogs(_params: LogSampleParams): Promise<LogSampleResult> {
    throw new NotImplementedError('sampleLogs', this.constructor.name);
  }

  /** Distinct metric sources: values of one resource attribute (1.8) */
  async getMetricSources(_params: MetricSourcesParams): Promise<MetricSourcesResult> {
    throw new NotImplementedError('getMetricSources', this.constructor.name);
  }

  async getMetricSourceSeries(_params: MetricSourceSeriesParams): Promise<MetricSourceSeriesResult> {
    throw new NotImplementedError('getMetricSourceSeries', this.constructor.name);
  }

  /** Metadata keys of the most recent logs, one nested level (1.6) */
  async discoverMetadataKeys(_params: DiscoverMetadataKeysParams): Promise<MetadataKeyOccurrence[]> {
    throw new NotImplementedError('discoverMetadataKeys', this.constructor.name);
  }

  /** When each service last wrote (see ServiceActivityResult). */
  async getServiceActivity(_params: ServiceActivityParams): Promise<ServiceActivityResult> {
    throw new NotImplementedError('getServiceActivity', this.constructor.name);
  }

  /** Sessions grouped from logs, cursor paginated (1.6) */
  async listSessions(_params: ListSessionsParams): Promise<ListSessionsResult> {
    throw new NotImplementedError('listSessions', this.constructor.name);
  }

  /** Whether any log in range carries a session id (1.6) */
  async hasSessions(_params: HasSessionsParams): Promise<boolean> {
    throw new NotImplementedError('hasSessions', this.constructor.name);
  }

  // =========================================================================
  // Span & Trace Operations
  // =========================================================================

  /** Ingest a batch of span records */
  abstract ingestSpans(spans: SpanRecord[]): Promise<IngestSpansResult>;

  /** Upsert a trace record (merge start/end times, sum span counts) */
  async upsertTrace(trace: TraceRecord): Promise<void> {
    await this.upsertTraces([trace]);
  }

  /**
   * Merge partial trace summaries, one per trace touched by an ingest request,
   * in a single write. For each (projectId, traceId): span counts add up,
   * start/end widen to the min/max (duration = end - start), error is sticky,
   * and root service/operation names are set once known and never cleared by
   * a summary without them. The merge must not depend on the spans table, so
   * it is correct whatever order spans and summaries are written in. The same
   * trace may appear more than once in `traces`. Rejects when it has to be done
   * again; a summary that cannot be stored for what it contains is counted.
   */
  abstract upsertTraces(traces: TraceRecord[]): Promise<UpsertTracesResult>;

  /** Query spans with filters and pagination */
  abstract querySpans(params: SpanQueryParams): Promise<SpanQueryResult>;

  /**
   * The spans of one trace in the given project or projects, one per span id
   * (the last one stored wins), by start time then span id.
   */
  abstract getSpansByTraceId(traceId: string, projectId: string | string[], opts?: { limit?: number }): Promise<SpanRecord[]>;

  /** Query traces with filters and pagination */
  abstract queryTraces(params: TraceQueryParams): Promise<TraceQueryResult | TraceQueryResultWithoutTotal>;

  /**
   * The summary of one trace. With several projects the per-project summaries
   * are merged (mergeTraceSummaries) into one.
   */
  abstract getTraceById(traceId: string, projectId: string | string[]): Promise<TraceRecord | null>;

  /**
   * Get service dependency graph from span parent-child relationships. With
   * several projects a parent and its child may be in different projects of
   * the list, and a service name is one node whatever its project.
   */
  abstract getServiceDependencies(
    projectId: string | string[],
    from?: Date,
    to?: Date,
  ): Promise<ServiceDependencyResult>;

  /** Distinct service names appearing in traces within the time range (one project or several) */
  abstract getTraceServices(projectId: string | string[], from?: Date, to?: Date): Promise<string[]>;

  /** Per-service health stats (calls, errors, avg + true window p95) from raw spans; a service of several projects is one row */
  abstract getServiceHealthStats(
    projectId: string | string[],
    from?: Date,
    to?: Date,
  ): Promise<ServiceHealthStat[]>;

  /** Time-bucketed span volume + latency percentiles from raw spans (all engines) */
  abstract getSpanTimeseries(
    params: SpanTimeseriesParams,
  ): Promise<SpanTimeseriesBucket[]>;

  /** Delete spans by time range */
  abstract deleteSpansByTimeRange(params: DeleteSpansByTimeRangeParams): Promise<DeleteResult>;

  /** Per-operation count, errors and latency percentiles over entry spans (1.6) */
  async getOperationStats(_params: OperationStatsParams): Promise<OperationStat[]> {
    throw new NotImplementedError('getOperationStats', this.constructor.name);
  }

  /** Latency distribution of entry spans over LATENCY_HISTOGRAM_BOUNDS_MS (1.6) */
  async getLatencyHistogram(_params: LatencyHistogramParams): Promise<LatencyHistogramResult> {
    throw new NotImplementedError('getLatencyHistogram', this.constructor.name);
  }

  /** Status, root service and root operation counts of the matching traces (1.9) */
  async getTraceFacets(_params: TraceFacetParams): Promise<TraceFacets> {
    throw new NotImplementedError('getTraceFacets', this.constructor.name);
  }

  /** Traces per epoch-aligned time bucket with the number of errors (1.9) */
  async getTraceVolume(_params: TraceVolumeParams): Promise<TraceVolumeBucket[]> {
    throw new NotImplementedError('getTraceVolume', this.constructor.name);
  }

  /** Span counts, errors and latency per group of zero, one or two dimensions (1.9 span analytics) */
  async aggregateSpans(_params: SpanAggregateParams): Promise<SpanAggregateResult> {
    throw new NotImplementedError('aggregateSpans', this.constructor.name);
  }
  /** Conversations of the spans sharing a `gen_ai.conversation.id` (1.9 conversations) */
  async getSpanConversations(_params: SpanConversationsParams): Promise<SpanConversationsResult> {
    throw new NotImplementedError('getSpanConversations', this.constructor.name);
  }

  /** Tokens of the billed calls of the named conversations, grouped as they are priced. */
  async getSpanConversationOpenings(_params: SpanConversationOpeningsParams): Promise<SpanConversationOpening[]> {
    throw new NotImplementedError('getSpanConversationOpenings', this.constructor.name);
  }

  async getSpanTokenUsage(_params: SpanTokenUsageParams): Promise<SpanTokenUsage[]> {
    throw new NotImplementedError('getSpanTokenUsage', this.constructor.name);
  }

  /** The models called in the range. */
  async getSpanModels(_params: SpanModelsParams): Promise<SpanModel[]> {
    throw new NotImplementedError('getSpanModels', this.constructor.name);
  }

  /** The turns of one conversation (1.9 conversations) */
  async getSpanConversationTurns(_params: SpanConversationTurnsParams): Promise<SpanConversationTurnsResult> {
    throw new NotImplementedError('getSpanConversationTurns', this.constructor.name);
  }


  /** Span counts per (time bucket, latency bucket), non-empty cells only (1.9 span analytics) */
  async getSpanHeatmap(_params: SpanHeatmapParams): Promise<SpanHeatmap> {
    throw new NotImplementedError('getSpanHeatmap', this.constructor.name);
  }

  /** Exact counts of the spans of one operation below and at a duration (1.9 span analytics) */
  async getSpanDurationRank(_params: SpanDurationRankParams): Promise<SpanDurationRank> {
    throw new NotImplementedError('getSpanDurationRank', this.constructor.name);
  }

  /** Attribute and resource keys of the newest matching spans (1.9 span analytics) */
  async getSpanAttributeKeys(_params: SpanAttributeKeysParams): Promise<SpanAttributeKey[]> {
    throw new NotImplementedError('getSpanAttributeKeys', this.constructor.name);
  }

  /** Totals over every trace matching the trace filters (1.9 span analytics) */
  async getTraceStats(_params: TraceStatsParams): Promise<TraceStatsResult> {
    throw new NotImplementedError('getTraceStats', this.constructor.name);
  }

  // =========================================================================
  // Metric Operations
  // =========================================================================

  /** Ingest a batch of metric data points */
  abstract ingestMetrics(metrics: MetricRecord[]): Promise<IngestMetricsResult>;

  /** Query raw metric data points */
  abstract queryMetrics(params: MetricQueryParams): Promise<MetricQueryResult>;

  /** Aggregate metrics into time buckets */
  abstract aggregateMetrics(params: MetricAggregateParams): Promise<MetricAggregateResult>;

  /** List distinct metric names for a project */
  abstract getMetricNames(params: MetricNamesParams): Promise<MetricNamesResult>;

  /** Get distinct label keys for a specific metric */
  abstract getMetricLabelKeys(params: MetricLabelParams): Promise<MetricLabelResult>;

  /** Get distinct label values for a specific metric + label key */
  abstract getMetricLabelValues(params: MetricLabelParams, labelKey: string): Promise<MetricLabelResult>;

  /** Delete metrics by time range */
  abstract deleteMetricsByTimeRange(params: DeleteMetricsByTimeRangeParams): Promise<DeleteResult>;

  /** Get overview of all metrics grouped by service */
  abstract getMetricsOverview(params: MetricsOverviewParams): Promise<MetricsOverviewResult>;
}
