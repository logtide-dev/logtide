import { MongoClient, type BulkWriteOptions, type Db, type Collection, type Document, BSON, MongoBulkWriteError, MongoInvalidArgumentError, MongoServerError, type WriteError } from 'mongodb';
import { randomUUID } from 'crypto';
import { currentOrNull } from '@logtide/shared/context';
import { StorageEngine } from '../../core/storage-engine.js';
import { MAX_ROW_CHECKS, notStored, storedExcept } from '../../core/ingest-outcome.js';
import { cleanJson, inspectJson } from '../../core/storable.js';
import type {
  LogRecord,
  LogLevel,
  StoredLogRecord,
  QueryParams,
  QueryResult,
  AggregateParams,
  AggregateResult,
  IngestResult,
  IngestReturningResult,
  UnstoredRow,
  HealthStatus,
  EngineCapabilities,
  StorageSegment,
  TimeBucket,
  StorageConfig,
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
  TraceQueryParams,
  TraceQueryResult,
  TraceQueryResultWithoutTotal,
  TraceFacetParams,
  TraceFacets,
  TraceVolumeParams,
  TraceVolumeBucket,
  SpanConversationsParams,
  SpanConversationsResult,
  SpanConversationTurnsParams,
SpanConversationTurnsResult,
  SpanModel,
  SpanModelsParams,
  SpanTokenUsage,
  SpanTokenUsageParams,
  SpanConversationOpening,
  SpanConversationOpeningsParams,
  SpanAggregateParams,
  SpanAggregateResult,
  SpanFilterParams,
  SpanHeatmapParams,
  SpanHeatmap,
  SpanDurationRankParams,
  SpanDurationRank,
  SpanAttributeKeysParams,
  SpanAttributeKey,
  TraceStatsParams,
  TraceStatsResult,
  IngestSpansResult,
  UpsertTracesResult,
  ServiceDependencyResult,
  ServiceHealthStat,
  SpanTimeseriesParams,
  SpanTimeseriesBucket,
  DeleteSpansByTimeRangeParams,
  SpanKind,
  SpanStatusCode,
  AggregationInterval,
  MetricRecord,
  StoredMetricRecord,
  MetricType,
  MetricQueryParams,
  MetricQueryResult,
  MetricAggregateParams,
  MetricAggregateResult,
  MetricHistogramValue,
  MetricTimeBucket,
  MetricNamesParams,
  MetricNamesResult,
  MetricLabelParams,
  MetricLabelResult,
  IngestMetricsResult,
  DeleteMetricsByTimeRangeParams,
  MetricExemplar,
  MetricAggregationFn,
  MetricOverviewItem,
  MetricsOverviewParams,
  MetricsOverviewResult,
  MetricSourcesParams,
  MetricSourceSeriesParams,
  MetricSourceSeriesResult,
  MetricSourcesResult,
  MetricAttrRef,
  MetricAttrFilter,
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
} from '../../core/types.js';
import { GLOBAL_SCOPE, metricAttrLabel, type LogFilterParams } from '../../core/types.js';
import { assembleServiceActivity, isVolumeOnlyFilter, minuteRanges, splitByStaleMinutes } from '../../core/log-volume.js';
import { compareByteOrder, zeroFillHistogram } from '../../core/aggregation-helpers.js';
import { MongoLogVolume, type WriteToken } from './log-volume.js';
import { collapseTraceSummaries, mergeTraceSummaries } from '../../core/trace-merge.js';
import { readSpanDurationMs, spanDurationUs } from '../../core/span-duration.js';
import { BEGINNING, MongoSpanTotals, SPAN_TOTALS_MAX_RAW_SHARE, SPAN_TOTALS_MIN_SPANS, type Announced } from './span-totals.js';
import {
  leftStartsExpr,
  MongoTraceTotals,
  splitCountPipeline,
  splitFacetPipeline,
  splitStatsPipeline,
  splitVolumePipeline,
  type TraceSplit,
} from './trace-totals.js';
import { fitsQuanta, QuantaSums, TooManyQuantaError } from './quanta.js';
import { PERCENTILES, RAW_SPANS, SPAN_TIME_INDEX, totalsSource, type SpanSource, type TotalsSource } from './span-source.js';
import { SPAN_TOTALS_MIN_RANGE_MS } from '../../core/duration-quantum.js';
import { scalarTextExpr } from './json-path.js';
import { escapeRegex } from './text-query.js';
import { toNumber } from './bson-number.js';
import {
  assertTimeRange,
  normalizeDiscoverParams,
  normalizeServiceActivity,
  normalizeFacetsParams,
  normalizeHistogramParams,
  normalizeListSessionsParams,
  normalizeOperationStatsParams,
  normalizeSpanTimeseriesParams,
  traceFacetScopes,
  normalizeTraceVolumeParams,
  normalizeSpanConversationsParams,
  normalizeSpanConversationTurnsParams,
  normalizeSpanModelsParams,
  normalizeSpanTokenUsageParams,
  normalizeSpanAggregateParams,
  normalizeSpanHeatmapParams,
  normalizeSpanDurationRankParams,
  normalizeSpanAttributeKeysParams,
  normalizeTraceStatsParams,
} from '../../core/normalize.js';
import { attachSpanSeries, buildServiceDependencies, decodeSessionCursor, isPercentileOrder, parentRange } from '../../core/aggregation-helpers.js';
import {
  ANALYTICS_TIMEOUT_MS,
  SERVICE_ACTIVITY_RAW_MS,
  DEFAULT_OPERATION_KINDS,
  DISCOVER_DEFAULT_SAMPLE_SIZE,
  FACETS_DEFAULT_LIMIT,
  FACETS_SAMPLE_SIZE,
  FACETS_SCAN_LIMIT,
  LATENCY_HISTOGRAM_BOUNDS_MS,
  OPERATION_STATS_DEFAULT_LIMIT,
  TRACE_FACETS_DEFAULT_LIMIT,
} from '../../core/constants.js';
import { asQueryTimeout, QueryTimeoutError } from '../../core/errors.js';
import { guardRegexRead, readLimitMs } from '../../core/log-expression.js';
import { runLogSample, sampleScope, sampleTimeLimit } from '../../core/log-sample.js';
import { MongoDBQueryTranslator, INTERVAL_MS } from './query-translator.js';
import {
  assembleFacets,
  assembleHistogram,
  assembleMetadataKeys,
  assembleSessions,
  countLogKeys,
  discoverKeysPipeline,
  minuteKeysPipeline,
  facetsPipeline,
  histogramPipeline,
  listSessionsPipeline,
  sessionMatch,
  type FacetRow,
  type HistogramRow,
  sampleMatch,
  samplePipeline,
} from './log-analytics.js';
import { ATTRIBUTE_TOKENS_FIELD, ATTRIBUTE_TOKENS_INDEX, ATTRIBUTE_TOKENS_INDEX_NAME, ATTRIBUTE_TOKENS_RARE, attributeTokens } from './attribute-tokens.js';
import {
  assembleLatencyHistogram,
  assembleOperationStats,
  buildSpanFilter,
  spanTokenProbe,
  buildTraceFilter,
  entrySpanMatch,
  projectMatch,
  isTraceSpanMatchActive,
  latencyHistogramPipeline,
  operationQuanta,
  operationStatsPipeline,
  serviceHealthQuanta,
  serviceHealthPipeline,
  spanSort,
  spanTimeseriesPipeline,
  timeseriesQuanta,
  topByPercentile,
  type QuantaRead,
  withPercentiles,
  spanAggregateQuanta,
  spanAggregatePipeline,
  spanAggregateSeriesPipeline,
  spanSeriesPoints,
  spanHeatmapPipeline,
  spanDurationRankPipeline,
  spanAttributeKeysPipeline,
  traceStatsPipeline,
  assembleSpanAggregate,
  assembleSpanBucketAggregate,
  spanAggregateBucketsPipeline,
  withBucketPercentiles,
  traceBaseCollection,
  traceFacetPipeline,
  traceVolumePipeline,
  traceMatchPipeline,
  traceSort,
  type EntryMode,
  type TraceFacetKind,
  type PercentileStrategy,
} from './apm-queries.js';
import {
  spanConversationsPipeline,
  spanTokenUsagePipeline,
  spanConversationOpeningsPipeline,
  toSpanConversationOpening,
  spanModelsPipeline,
  toSpanTokenUsage,
  toSpanModel,
  spanConversationTurnsPipeline,
  toSpanConversation,
  toSpanConversationSummary,
  toSpanConversationTurn,
} from './conversation-queries.js';

/** How long each of the two reads of countEstimate may take. */
const ESTIMATE_TIMEOUT_MS = 2_000;

export interface MongoDBEngineOptions {
  /** Use an existing MongoClient instead of creating a new one */
  client?: MongoClient;
  /** Database name override (defaults to config.database) */
  dbName?: string;
  /** Logs collection name (default: 'logs') */
  tableName?: string;
  /** Skip schema initialization */
  skipInitialize?: boolean;
  /** Force time-series collections on/off; undefined = auto-detect */
  useTimeSeries?: boolean;
  /** Use an existing Db instance (test/injection) */
  db?: Db;
  /**
   * Percentiles of getOperationStats: `'native'` uses `$percentile`
   * (MongoDB 7.0+), `'buckets'` derives them from latency buckets (any
   * version, error within one bucket), `'auto'` (default) picks native on
   * 7.0 and later.
   */
  percentileStrategy?: 'auto' | 'native' | 'buckets';
  /**
   * Server-side time limit (`maxTimeMS`) of the log analytics reads (count,
   * histogram, facets, metadata key discovery), so an unbounded range stops
   * with MaxTimeMSExpired instead of running to completion. Default
   * ANALYTICS_TIMEOUT_MS; 0 disables it.
   */
  analyticsTimeoutMs?: number;
  /** Reads over long ranges use the hourly span totals. Default true; false reads the spans. */
  spanTotals?: boolean;
  /** Spans a range must have before a read uses the totals. Default SPAN_TOTALS_MIN_SPANS; 0 uses them wherever they are (tests). */
  spanTotalsMinSpans?: number;
  /** Traces a range must have before a trace read uses the totals. Default TRACE_TOTALS_MIN_TRACES; 0 uses them wherever they are (tests). */
  traceTotalsMinTraces?: number;
}

/** How long a decision of worthReading is kept, and how many (as on TimescaleDB). */
const TOTALS_WORTH_TTL_MS = 60_000;
const TOTALS_WORTH_ENTRIES = 1_000;

/** A write without marks on the span totals. */
const NOTHING_ANNOUNCED: Announced = { token: null, ranges: [] };

interface GroupPercentiles {
  _id: unknown;
  stored: number;
  p: number[];
}

/** The filters of a span analytics read that decide whether the hourly totals can answer it. */
type TotalsScope = Pick<SpanFilterParams, 'from' | 'to' | 'minDurationMs' | 'maxDurationMs' | 'durationComparisons' | 'attributeFilters'> & {
  projectId?: string | string[];
  bucketSeconds?: number;
};

/** Interval to $dateTrunc unit/binSize for MongoDB 5.0+ */
const INTERVAL_DATETRUNC: Record<AggregationInterval, { unit: string; binSize: number }> = {
  '1m': { unit: 'minute', binSize: 1 },
  '5m': { unit: 'minute', binSize: 5 },
  '15m': { unit: 'minute', binSize: 15 },
  '1h': { unit: 'hour', binSize: 1 },
  '6h': { unit: 'hour', binSize: 6 },
  '1d': { unit: 'day', binSize: 1 },
  '1w': { unit: 'week', binSize: 1 },
};

// hist_last / hist_sum run their own pipeline (aggregateMetricHistograms).
const AGG_ACCUMULATORS: Record<Exclude<MetricAggregationFn, 'hist_last' | 'hist_sum'>, Document> = {
  avg: { $avg: '$value' },
  sum: { $sum: '$value' },
  min: { $min: '$value' },
  max: { $max: '$value' },
  count: { $sum: 1 },
  last: { $last: '$value' },
  p50: { $push: '$value' },
  p95: { $push: '$value' },
  p99: { $push: '$value' },
};

const PERCENTILE_FRACTIONS: Record<string, number> = {
  p50: 0.5,
  p95: 0.95,
  p99: 0.99,
};

// =============================================================================
// Context comment helpers
// =============================================================================

const MONGO_SAFE_RE = /[^a-zA-Z0-9_:-]/g;
function mongoSafe(v: string | null | undefined): string {
  if (!v) return '-';
  const c = v.replace(MONGO_SAFE_RE, '');
  return c.length > 0 ? c : '-';
}
function mongoCommentValue(): string | undefined {
  if (process.env.LOGTIDE_CONTEXT_SQL_COMMENT === 'false') return undefined;
  const ctx = currentOrNull();
  if (!ctx) return undefined;
  return `req=${mongoSafe(ctx.requestId)} origin=${mongoSafe(ctx.origin)} org=${mongoSafe(
    ctx.organizationId
  )} actor=${mongoSafe(ctx.actor.type)}:${mongoSafe(ctx.actor.id)}`;
}

/** Spread into options to inject the $comment field if a context is active. */
function ctxOpts(): { comment?: string } {
  const c = mongoCommentValue();
  return c ? { comment: c } : {};
}

/** Time condition of a delete: without `from` no lower bound (rows of year 1 or 1960 included). */
function inRange(from: Date | undefined, to: Date): Document {
  return from ? { $gte: from, $lte: to } : { $lte: to };
}

/** See MongoDBEngine.durable. */
export type DurableOptions = Pick<BulkWriteOptions, 'writeConcern'>;

export class MongoDBEngine extends StorageEngine {
  private mongoClient: MongoClient | null = null;
  private ownsClient: boolean;
  private translator: MongoDBQueryTranslator;
  private options: MongoDBEngineOptions;
  private useTimeSeries = false;
  private useDateTrunc = false;
  /** Server major version: undefined until known, -1 when it cannot be read. */
  private serverMajor: number | undefined;

  private get tableName(): string {
    return this.options.tableName ?? 'logs';
  }

  constructor(config: StorageConfig, options: MongoDBEngineOptions = {}) {
    super(config);
    this.options = options;
    this.ownsClient = !options.client;
    if (options.client) {
      this.mongoClient = options.client;
    }
    this.translator = new MongoDBQueryTranslator();
  }

  /** Build a time-bucketing expression, using $dateTrunc when available */
  private buildBucketExpr(interval: AggregationInterval, intervalMs: number): Document {
    if (this.useDateTrunc) {
      return {
        $dateTrunc: {
          date: '$time',
          unit: INTERVAL_DATETRUNC[interval].unit,
          binSize: INTERVAL_DATETRUNC[interval].binSize,
        },
      };
    }
    return {
      $toDate: {
        $subtract: [{ $toLong: '$time' }, { $mod: [{ $toLong: '$time' }, intervalMs] }],
      },
    };
  }

  // =========================================================================
  // Lifecycle
  // =========================================================================

  async connect(): Promise<void> {
    if (this.mongoClient) return;

    const auth = this.config.username
      ? `${encodeURIComponent(this.config.username)}:${encodeURIComponent(this.config.password)}@`
      : '';
    const queryParams = this.config.options
      ? '?' + Object.entries(this.config.options).map(([k, v]) => `${k}=${v}`).join('&')
      : '';
    const url = `mongodb://${auth}${this.config.host}:${this.config.port}/${this.config.database}${queryParams}`;

    this.mongoClient = new MongoClient(url, {
      maxPoolSize: this.config.poolSize ?? 100,
      minPoolSize: 5,
      maxIdleTimeMS: 60_000,
      connectTimeoutMS: this.config.connectionTimeoutMs ?? 5_000,
      socketTimeoutMS: 30_000,
      serverSelectionTimeoutMS: this.config.connectionTimeoutMs ?? 5_000,
      tls: this.config.ssl ?? false,
    });

    await this.mongoClient.connect();
  }

  /**
   * For the writes a sender is told are stored: they wait for the journal. By
   * default a standalone server answers before it, and loses up to 100 ms of
   * confirmed writes when it is killed. Nothing is said about `w`: the server
   * keeps its own default then (majority on a replica set, 1 on a standalone),
   * where `w: 1` would lower it. What the connection string sets is kept, a
   * `journal=false` or `w=0` included.
   */
  private get durable(): DurableOptions {
    const own = this.mongoClient?.writeConcern;
    if (own?.w === 0 || own?.journal === false) return {};
    return {
      writeConcern: {
        ...(own?.w !== undefined ? { w: own.w } : {}),
        ...(own?.wtimeoutMS !== undefined ? { wtimeoutMS: own.wtimeoutMS } : {}),
        journal: true,
      },
    };
  }

  async disconnect(): Promise<void> {
    if (this.mongoClient && this.ownsClient) {
      await this.mongoClient.close();
      this.mongoClient = null;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    const start = Date.now();
    try {
      await this.getDb().command({ ping: 1 });
      const responseTimeMs = Date.now() - start;
      let status: HealthStatus['status'] = 'healthy';
      if (responseTimeMs >= 200) status = 'unhealthy';
      else if (responseTimeMs >= 50) status = 'degraded';
      return { status, engine: 'mongodb', connected: true, responseTimeMs };
    } catch (err) {
      return {
        status: 'unhealthy',
        engine: 'mongodb',
        connected: false,
        responseTimeMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async initialize(): Promise<void> {
    if (this.options.skipInitialize) return;

    const db = this.getDb();

    // Detect MongoDB version for time-series and $dateTrunc support
    try {
      const info = await db.admin().serverInfo();
      const [major] = info.version.split('.').map(Number);
      this.serverMajor = Number.isFinite(major) ? major : -1;
      this.useDateTrunc = major >= 5;

      if (this.options.useTimeSeries !== undefined) {
        this.useTimeSeries = this.options.useTimeSeries;
      } else {
        this.useTimeSeries = major >= 5;
      }
    } catch {
      this.useTimeSeries = false;
      this.useDateTrunc = false;
    }

    // Create collections
    await this.ensureLogsCollection(db);
    await this.ensureCollection(db, 'spans');
    await this.ensureCollection(db, 'traces');
    await this.ensureCollection(db, 'metrics');
    await this.ensureCollection(db, 'metric_exemplars');

    // Create indexes
    await this.createLogsIndexes(db);
    await this.logVolume().ensureIndexes();
    await this.distrustOldTotals();
    await this.spanTotals().ensureIndexes();
    await this.traceTotals().ensureIndexes();
    await this.createSpansIndexes(db);
    await this.createTracesIndexes(db);
    await this.createMetricsIndexes(db);
  }

  async migrate(_version: string): Promise<void> {
    // placeholder
  }

  getCapabilities(): EngineCapabilities {
    return {
      engine: 'mongodb',
      supportsFullTextSearch: true,
      supportsAggregations: true,
      supportsStreaming: true,
      supportsTransactions: true,
      maxBatchSize: 100_000,
      nativeCompression: true,
      nativeTiering: false,
      supportedOperators: ['=', '!=', '>', '>=', '<', '<=', 'in', 'not in', 'like', 'not like'],
      supportedIntervals: ['1m', '5m', '15m', '1h', '6h', '1d', '1w'],
    };
  }

  async getSegments(_startTime: Date, _endTime: Date): Promise<StorageSegment[]> {
    return [];
  }

  // =========================================================================
  // Log Operations
  // =========================================================================

  async ingest(logs: LogRecord[]): Promise<IngestResult> {
    if (logs.length === 0) return { ingested: 0, failed: 0, durationMs: 0 };

    const start = Date.now();
    const col = this.logsCol();
    // Logs below the volume watermark are marked before the insert and
    // re-checked after it (log-volume.ts); real-time batches skip both.
    const token = await this.beforeVolumeInsert(logs);
    if (token instanceof Error) {
      return notStored(logs.length, token, start);
    }

    try {
      const unstored = await insertLogDocs(col, logs.map((log) => toMongoLogDoc(log, log.id ?? randomUUID())), this.durable);
      await this.afterVolumeInsert(logs, token);
      return storedExcept(logs.length, unstored, start);
    } catch (err) {
      await this.afterVolumeInsert(logs, token);
      return notStored(logs.length, err, start);
    }
  }

  async ingestReturning(logs: LogRecord[]): Promise<IngestReturningResult> {
    if (logs.length === 0) return { ingested: 0, failed: 0, durationMs: 0, rows: [] };

    const start = Date.now();
    const col = this.logsCol();
    const logsWithIds = logs.map((log) => ({ ...log, id: log.id ?? randomUUID() }));

    const toRow = (log: (typeof logsWithIds)[number]): StoredLogRecord => ({
      id: log.id,
      time: log.time,
      projectId: log.projectId,
      organizationId: log.organizationId,
      service: log.service,
      level: log.level,
      message: log.message,
      metadata: log.metadata,
      traceId: log.traceId,
      spanId: log.spanId,
      hostname: log.hostname,
    });

    const token = await this.beforeVolumeInsert(logsWithIds);
    if (token instanceof Error) {
      return { ...notStored(logs.length, token, start), rows: [] };
    }
    try {
      const unstored = await insertLogDocs(col, logsWithIds.map((log) => toMongoLogDoc(log, log.id)), this.durable);
      await this.afterVolumeInsert(logsWithIds, token);

      // Only the rows that landed, so that what comes after the storage runs for these.
      const missing = new Set(unstored.map((row) => row.index));
      const rows = logsWithIds.filter((_, i) => !missing.has(i)).map(toRow);
      return { ...storedExcept(logs.length, unstored, start), rows };
    } catch (err) {
      await this.afterVolumeInsert(logsWithIds, token);
      return { ...notStored(logs.length, err, start), rows: [] };
    }
  }

  async query(params: QueryParams): Promise<QueryResult<StoredLogRecord>> {
    return this.regexRead(params, async (hasRegex) => {
      const start = Date.now();
      const col = this.logsCol();
      const native = this.translator.translateQuery(params);
      const { limit, offset, base, keyset } = native.metadata as {
        limit: number;
        offset: number;
        base: Document;
        keyset: { time: Date; id: string } | null;
      };
      const dir: 1 | -1 = params.sortOrder === 'asc' ? 1 : -1;

      const limits = hasRegex ? this.analyticsOpts(params) : {};
      const docs = await this.pageByTime(col, base, keyset, dir, offset + limit + 1, limits);
      const page = docs.slice(offset, offset + limit + 1);
      const hasMore = page.length > limit;
      const trimmed = hasMore ? page.slice(0, limit) : page;

      let nextCursor: string | undefined;
      if (hasMore && trimmed.length > 0) {
        const last = trimmed[trimmed.length - 1];
        const lastTime = last.time instanceof Date ? last.time : new Date(last.time);
        nextCursor = Buffer.from(`${lastTime.toISOString()},${last.id}`).toString('base64');
      }

      return {
        logs: trimmed.map(mapDocToStoredLogRecord),
        total: trimmed.length,
        hasMore,
        limit,
        offset,
        nextCursor,
        executionTimeMs: Date.now() - start,
      };
    });
  }

  /**
   * The first `n` logs of `base` after `keyset`, ordered by (time, id) in
   * `dir`, without asking MongoDB to sort by id. On the time-series logs
   * collection only a time-only sort runs as a bounded sort (one bucket at a
   * time); `{ time, id }`, or the `$or` a keyset needs, sorts the whole
   * window (10.7 s instead of 0.8 s for a first page over 5 million logs).
   * So: the logs sharing the keyset's time are read on their own, the rest
   * comes from a plain time range sorted on time, the group of logs sharing
   * the last time of that read is completed, and the id order is applied
   * in memory. Same rows, same order as sorting by (time, id).
   */
  private async pageByTime(
    col: Collection,
    base: Document,
    keyset: { time: Date; id: string } | null,
    dir: 1 | -1,
    n: number,
    limits: { maxTimeMS?: number } = {},
  ): Promise<Document[]> {
    const opts = { ...ctxOpts(), ...limits, projection: { _id: 0 } };
    const after = dir === 1 ? '$gt' : '$lt';
    const and = (extra: Document): Document => ({ $and: [base, extra] });
    const byKey = (a: Document, b: Document): number => {
      const ta = (a.time instanceof Date ? a.time : new Date(a.time)).getTime();
      const tb = (b.time instanceof Date ? b.time : new Date(b.time)).getTime();
      if (ta !== tb) return (ta - tb) * dir;
      const ia = String(a.id);
      const ib = String(b.id);
      return (ia < ib ? -1 : ia > ib ? 1 : 0) * dir;
    };

    const ties = keyset ? await col.find(and({ time: keyset.time, id: { [after]: keyset.id } }), opts).toArray() : [];
    const need = n - ties.length;
    let rest: Document[] = [];
    if (need > 0) {
      const range = keyset ? and({ time: { [after]: keyset.time } }) : base;
      rest = await col.find(range, opts).sort({ time: dir }).limit(need).toArray();
      if (rest.length === need) {
        // The read may have cut a group of logs sharing its last time: take
        // the whole group so the id order inside it is complete.
        const edge = rest[rest.length - 1].time;
        const group = await col.find(keyset ? and({ $and: [{ time: edge }, { time: { [after]: keyset.time } }] }) : and({ time: edge }), opts).toArray();
        const edgeMs = (edge instanceof Date ? edge : new Date(edge)).getTime();
        rest = rest.filter((d) => (d.time instanceof Date ? d.time : new Date(d.time)).getTime() !== edgeMs).concat(group);
      }
    }
    return [...ties.sort(byKey), ...rest.sort(byKey)].slice(0, n);
  }

  async aggregate(params: AggregateParams): Promise<AggregateResult> {
    const start = Date.now();
    const col = this.logsCol();
    const native = this.translator.translateAggregate(params);
    const filter = native.query as Document;
    const intervalMs = native.metadata!.intervalMs as number;

    const bucketExpr = this.buildBucketExpr(params.interval, intervalMs);

    const pipeline: Document[] = [
      { $match: filter },
      {
        $group: {
          _id: { bucket: bucketExpr, level: '$level' },
          total: { $sum: 1 },
        },
      },
      { $sort: { '_id.bucket': 1 } },
    ];

    const rows = await col.aggregate(pipeline, { ...ctxOpts(), allowDiskUse: true }).toArray();

    const bucketMap = new Map<string, TimeBucket>();
    for (const row of rows) {
      const bucketTime = row._id.bucket instanceof Date ? row._id.bucket : new Date(row._id.bucket);
      const key = bucketTime.toISOString();
      let bucket = bucketMap.get(key);
      if (!bucket) {
        bucket = { bucket: bucketTime, total: 0, byLevel: {} as Record<LogLevel, number> };
        bucketMap.set(key, bucket);
      }
      const count = Number(row.total);
      bucket.total += count;
      if (row._id.level && bucket.byLevel) {
        bucket.byLevel[row._id.level as LogLevel] = count;
      }
    }

    const timeseries = Array.from(bucketMap.values());
    const total = timeseries.reduce((sum, b) => sum + b.total, 0);

    return { timeseries, total, executionTimeMs: Date.now() - start };
  }

  async getById(params: GetByIdParams): Promise<StoredLogRecord | null> {
    const col = this.logsCol();
    const doc = await col.findOne(
      { id: params.id, project_id: params.projectId },
      { ...ctxOpts(), projection: { _id: 0 } },
    );
    return doc ? mapDocToStoredLogRecord(doc) : null;
  }

  async getByIds(params: GetByIdsParams): Promise<StoredLogRecord[]> {
    if (params.ids.length === 0) return [];
    const col = this.logsCol();
    const docs = await col
      .find(
        {
          id: { $in: params.ids },
          project_id: params.projectId,
          ...((params.from || params.to) && {
            time: { ...(params.from && { $gte: params.from }), ...(params.to && { $lte: params.to }) },
          }),
        },
        { ...ctxOpts(), projection: { _id: 0 } },
      )
      .sort({ time: -1 })
      .toArray();
    return docs.map(mapDocToStoredLogRecord);
  }

  async count(params: CountParams): Promise<CountResult> {
    return this.regexRead(params, async () => {
      const start = Date.now();
      const col = this.logsCol();
      const projects = this.volumeProjects(params);
      const stale = projects ? await this.logVolume().staleSpans(projects, params.from, params.to).catch(() => null) : null;
      if (projects && stale) {
        const split = splitByStaleMinutes(params, stale);
        if (split.aggregate.length > 0) {
          const parts = await Promise.all([
            this.logVolume().count(params, projects, split.aggregate),
            ...split.raw.map((r) =>
              col.countDocuments(this.translator.translateCount({ ...params, ...r }).query as Document, { ...ctxOpts(), ...this.analyticsOpts(params) })),
          ]);
          return { count: parts.reduce((sum, n) => sum + n, 0), executionTimeMs: Date.now() - start };
        }
      }
      const native = this.translator.translateCount(params);
      const filter = native.query as Document;
      const count = await col.countDocuments(filter, { ...ctxOpts(), ...this.analyticsOpts(params) });
      return { count, executionTimeMs: Date.now() - start };
    });
  }

  /**
   * A log read that may carry user regexes. maxTimeMS is checked between
   * documents only: the forms that could stay long inside one value are
   * refused, see engineRegexProblem.
   */
  private regexRead<T>(params: LogFilterParams, run: (hasRegex: boolean) => Promise<T>): Promise<T> {
    return guardRegexRead('mongodb', params.expression, readLimitMs(this.options.analyticsTimeoutMs, params.expression), run);
  }

  /** `maxTimeMS` of the log analytics reads (see MongoDBEngineOptions.analyticsTimeoutMs). */
  private analyticsOpts(params?: LogFilterParams): { maxTimeMS?: number } {
    const ms = readLimitMs(this.options.analyticsTimeoutMs, params?.expression);
    return ms > 0 ? { maxTimeMS: ms } : {};
  }

  /** `maxTimeMS` of the span analytics reads: the same limit as analyticsOpts. */
  private timedOpts(): { maxTimeMS?: number } {
    return this.analyticsOpts();
  }

  /** Runs a span analytics read (built with timedOpts); a server time limit rejects with QueryTimeoutError. */
  private async runTimed<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      throw asQueryTimeout(err, this.options.analyticsTimeoutMs ?? ANALYTICS_TIMEOUT_MS, 'mongodb') ?? err;
    }
  }

  async countEstimate(params: CountParams): Promise<CountResult> {
    return this.regexRead(params, async (hasRegex) => {
      const start = Date.now();
      const col = this.logsCol();
      const native = this.translator.translateCount(params);
      const filter = native.query as Document;

      // For simple filters, countDocuments is fast, but if it's entirely unfiltered or
      // only filtering on time (which might cover the whole collection), estimated is faster.
      // Given our use case (always filtering by project_id and time), countDocuments
      // is usually the only way because estimatedDocumentCount doesn't take a filter.
      // However, we can add a timeout to prevent it from hanging on massive datasets.
      try {
        const count = await col.countDocuments(filter, { ...ctxOpts(), maxTimeMS: ESTIMATE_TIMEOUT_MS });
        return { count, executionTimeMs: Date.now() - start };
      } catch (err) {
        // No stand-in for the number: what arrives in time is what is known.
        if (!asQueryTimeout(err, ESTIMATE_TIMEOUT_MS, 'mongodb')) {
          // A regex read says why it failed. Any other keeps the page: nothing was counted.
          if (hasRegex) throw err;
          return { count: 0, accuracy: 'lowerBound', executionTimeMs: Date.now() - start };
        }
        const found = await this.countAsFound(col, filter);
        return { ...found, executionTimeMs: Date.now() - start };
      }
    });
  }

  /**
   * Counts the matches as they arrive, for as long as countDocuments gets:
   * what was received when the time ends is a floor. countDocuments gives
   * nothing then.
   */
  private async countAsFound(col: Collection, filter: Document): Promise<Pick<CountResult, 'count' | 'accuracy'>> {
    const stopAt = Date.now() + ESTIMATE_TIMEOUT_MS;
    // maxTimeMS covers the server's time over all batches, not the time spent here.
    const cursor = col.aggregate([{ $match: filter }, { $project: { _id: 0, n: { $literal: 1 } } }], {
      ...ctxOpts(), maxTimeMS: ESTIMATE_TIMEOUT_MS, batchSize: 1_000,
    });
    let count = 0;
    try {
      for await (const _ of cursor) {
        count++;
        if (count % 1_000 === 0 && Date.now() > stopAt) return { count, accuracy: 'lowerBound' };
      }
      return { count };
    } catch (err) {
      if (!asQueryTimeout(err, ESTIMATE_TIMEOUT_MS, 'mongodb')) throw err;
      return { count, accuracy: 'lowerBound' };
    } finally {
      await cursor.close().catch(() => undefined);
    }
  }

  async distinct(params: DistinctParams): Promise<DistinctResult> {
    const start = Date.now();
    const col = this.logsCol();
    const native = this.translator.translateDistinct(params);
    const filter = native.query as Document;
    const mongoField = native.metadata!.mongoField as string | undefined;
    const valueExpr = native.metadata!.valueExpr as Document | string;
    const limit = native.metadata!.limit as number;

    const pipeline: Document[] = [
      { $match: filter },
      // Built-in columns: pre-filter before $group to reduce the number of docs
      // aggregated. Exclude only null and empty string. NOTE: `$gt: ''` would
      // wrongly drop all numeric/boolean values too, since in BSON sort order
      // those types compare below strings.
      ...(mongoField ? [{ $match: { [mongoField]: { $exists: true, $nin: [null, ''] } } }] : []),
      // Metadata fields group by the S5 text of the resolved key: null for
      // missing, null, objects and arrays, dropped after the group.
      { $group: { _id: valueExpr } },
      { $match: { _id: { $nin: [null, ''] } } },
      { $sort: { _id: 1 } },
      { $limit: limit },
      { $project: { value: '$_id', _id: 0 } },
    ];

    const rows = await col.aggregate(pipeline, { ...ctxOpts() }).toArray();
    return {
      values: rows.map((r) => String(r.value)).filter((v) => v !== '' && v !== 'null'),
      executionTimeMs: Date.now() - start,
    };
  }

  async topValues(params: TopValuesParams): Promise<TopValuesResult> {
    const start = Date.now();
    const col = this.logsCol();
    const native = this.translator.translateTopValues(params);
    const filter = native.query as Document;
    const valueExpr = native.metadata!.valueExpr as Document | string;
    const limit = native.metadata!.limit as number;

    const pipeline: Document[] = [
      { $match: filter },
      {
        $group: {
          // A built-in column path, or the S5 text of a resolved metadata key.
          _id: valueExpr,
          count: { $sum: 1 },
          ...(params.includeLastSeen ? { lastSeen: { $max: '$time' } } : {}),
        },
      },
      { $match: { _id: { $nin: [null, ''] } } },
      { $sort: { count: -1 } },
      { $limit: limit },
      {
        $project: {
          value: '$_id',
          count: 1,
          _id: 0,
          ...(params.includeLastSeen ? { lastSeen: 1 } : {}),
        },
      },
    ];

    const rows = await col.aggregate(pipeline, { ...ctxOpts() }).toArray();
    return {
      values: rows
        .filter((r) => r.value != null && String(r.value) !== '')
        .map((r) => ({
          value: String(r.value),
          count: Number(r.count),
          // Spread so callers that did not ask for it get objects without the key.
          ...(r.lastSeen instanceof Date ? { lastSeen: r.lastSeen.toISOString() } : {}),
        })),
      executionTimeMs: Date.now() - start,
    };
  }

  async histogram(params: LogHistogramParams): Promise<LogHistogramResult> {
    return this.regexRead(params, async () => {
      // Same validation as the client (bucket size, bucket cap, range), so a
      // direct engine call cannot build an unbounded zero-filled result.
      const normalized = normalizeHistogramParams(params);
      const projects = normalized.bucketSeconds % 60 === 0 ? this.volumeProjects(normalized) : null;
      // The volume collections unreadable (a transient error, permissions): the logs answer alone.
      const stale = projects ? await this.logVolume().staleSpans(projects, normalized.from, normalized.to).catch(() => null) : null;
      if (projects && stale) {
        const split = splitByStaleMinutes(normalized, stale);
        if (split.aggregate.length > 0) {
          const bucketMs = normalized.bucketSeconds * 1000;
          const [fromCounts, ...rawParts] = await Promise.all([
            this.logVolume().histogramRows(normalized, projects, split.aggregate, bucketMs),
            ...split.raw.map((r) =>
              this.logsCol()
                .aggregate(histogramPipeline(this.translator.buildLogFilter({ ...normalized, ...r }), bucketMs), { ...ctxOpts(), ...this.analyticsOpts(normalized), allowDiskUse: true })
                .toArray()),
          ]);
          const rows = [...fromCounts];
          for (const part of rawParts) {
            for (const r of part as HistogramRow[]) rows.push({ time: new Date(Number(r._id.b)), level: String(r._id.level) as LogLevel, count: Number(r.n) });
          }
          return zeroFillHistogram(normalized, rows);
        }
      }
      const filter = this.translator.buildLogFilter(normalized);
      const rows = await this.logsCol()
        .aggregate(histogramPipeline(filter, normalized.bucketSeconds * 1000), { ...ctxOpts(), ...this.analyticsOpts(normalized), allowDiskUse: true })
        .toArray();
      return assembleHistogram(normalized, rows as HistogramRow[]);
    });
  }

  async facets(params: LogFacetsParams): Promise<LogFacetsResult> {
    return this.regexRead(params, async () => {
      // Same validation as the client (field list, keys, limit clamp).
      const normalized = normalizeFacetsParams(params);
      const limit = normalized.limit ?? FACETS_DEFAULT_LIMIT;
      const filter = this.translator.buildLogFilter(normalized);
      const window = {
        from: normalized.from,
        to: normalized.to,
        ...(normalized.fromExclusive !== undefined ? { fromExclusive: normalized.fromExclusive } : {}),
        ...(normalized.toExclusive !== undefined ? { toExclusive: normalized.toExclusive } : {}),
      };
      const projects = normalized.projectId === GLOBAL_SCOPE
        ? [GLOBAL_SCOPE]
        : [...new Set(Array.isArray(normalized.projectId) ? normalized.projectId : [normalized.projectId])];
      const scopes = projects.map((projectId) => this.translator.buildLogFilter({ ...window, projectId }));
      const pipeline = facetsPipeline(
        this.logsCol().collectionName,
        scopes,
        filter,
        normalized.fields,
        limit,
        normalized.scanLimit ?? FACETS_SCAN_LIMIT,
        normalized.sampleSize ?? FACETS_SAMPLE_SIZE,
      );
      const rows = await this.logsCol()
        .aggregate(pipeline, { ...ctxOpts(), ...this.analyticsOpts(normalized), allowDiskUse: true })
        .toArray();
      return assembleFacets(normalized.fields, rows as FacetRow[], limit);
    });
  }

  async sampleLogs(params: LogSampleParams): Promise<LogSampleResult> {
    const scope = sampleScope(params);
    const ms = readLimitMs(this.options.analyticsTimeoutMs, params.expression);
    const timed = async <T>(limitMs: number | undefined, run: (opts: { maxTimeMS?: number }) => Promise<T>): Promise<T> => {
      try {
        return await run(limitMs ? { maxTimeMS: Math.ceil(limitMs) } : {});
      } catch (err) {
        throw asQueryTimeout(err, limitMs ?? ms, 'mongodb') ?? err;
      }
    };
    return this.regexRead(params, () => {
      const col = this.logsCol();
      const filter = this.translator.buildLogFilter(params);
      return runLogSample(
        { ...params, timeoutMs: sampleTimeLimit(params.timeoutMs, ms) },
        {
          volume: () => timed(undefined, async () => ({ rows: (await this.count(scope)).count, exact: true })),
          count: (windows, limitMs) =>
            timed(limitMs, (opts) => col.countDocuments(sampleMatch(filter, windows), { ...ctxOpts(), ...opts })),
          rows: async (windows, size, seed, limitMs) => {
            const docs = await timed(limitMs, (opts) =>
              col
                .aggregate(samplePipeline(sampleMatch(filter, windows), size, seed), {
                  ...ctxOpts(),
                  ...opts,
                  allowDiskUse: true,
                })
                .toArray(),
            );
            return docs.map((doc) => ({
              id: doc.id as string,
              time: doc.time as Date,
              service: doc.service as string,
              level: doc.level as LogLevel,
              message: doc.message as string,
            }));
          },
        },
      );
    });
  }

  async discoverMetadataKeys(params: DiscoverMetadataKeysParams): Promise<MetadataKeyOccurrence[]> {
    const normalized = normalizeDiscoverParams(params);
    const sampleSize = normalized.sampleSize ?? DISCOVER_DEFAULT_SAMPLE_SIZE;
    if (normalized.minutes) return this.keysOfMinutes(normalized, normalized.minutes, sampleSize);
    const rows = await this.logsCol()
      .aggregate(discoverKeysPipeline({ ...normalized, sampleSize }, this.logsCol().collectionName), { ...ctxOpts(), ...this.analyticsOpts(), allowDiskUse: true })
      .toArray();
    return assembleMetadataKeys(rows as { _id: unknown; occurrences: unknown }[]);
  }

  /** Newest minutes first, until the sample is full. */
  private async keysOfMinutes(params: DiscoverMetadataKeysParams, minutes: Date[], sampleSize: number): Promise<MetadataKeyOccurrence[]> {
    const projects = [...new Set([params.projectId].flat())];
    const sample: { time: Date; keys: string[] }[] = [];
    for (const range of minuteRanges(minutes)) {
      const missing = sampleSize - sample.length;
      if (missing <= 0) break;
      const found: { time: Date; keys: string[] }[] = [];
      for (let i = 0; i < projects.length; i += 4) {
        const reads = projects.slice(i, i + 4).map((projectId) =>
          this.logsCol()
            .aggregate<{ time: Date; keys: string[] }>(minuteKeysPipeline(params, projectId, range, missing), { ...ctxOpts(), ...this.analyticsOpts() })
            .toArray());
        found.push(...(await Promise.all(reads)).flat());
      }
      sample.push(...found.sort((a, b) => b.time.getTime() - a.time.getTime()).slice(0, missing));
    }
    return countLogKeys(sample);
  }

  /**
   * From the minute counts the worker keeps; the minutes they do not answer
   * for come from the logs, the newest first and SERVICE_ACTIVITY_RAW_MS of
   * them at most: until the counts exist that would be the whole range.
   */
  async getServiceActivity(params: ServiceActivityParams): Promise<ServiceActivityResult> {
    const normalized = normalizeServiceActivity(params);
    const { projects, from, to, minutes } = normalized;
    const stale = await this.logVolume().staleSpans(projects, from, to).catch(() => null);
    const split = splitByStaleMinutes({ from, to, toExclusive: true }, stale ?? [[-Infinity, Infinity]]);

    const raw: Document[] = [];
    let budget = SERVICE_ACTIVITY_RAW_MS;
    for (const range of [...split.raw].sort((a, b) => b.to.getTime() - a.to.getTime())) {
      const length = Math.min(budget, range.to.getTime() - range.from.getTime());
      budget -= range.to.getTime() - range.from.getTime();
      if (length <= 0 && budget < 0) break;
      const cut = length < range.to.getTime() - range.from.getTime();
      raw.push({
        [cut || !range.fromExclusive ? '$gte' : '$gt']: cut ? new Date(range.to.getTime() - length) : range.from,
        [range.toExclusive ? '$lt' : '$lte']: range.to,
      });
      if (budget < 0) break;
    }
    const minute = { $dateTrunc: { date: '$time', unit: 'minute' } };
    const [counted, ...read] = await Promise.all([
      split.aggregate.length > 0 ? this.logVolume().serviceMinutes(projects, split.aggregate, minutes) : [],
      ...raw.map((time) =>
        this.logsCol()
          .aggregate([
            { $match: { project_id: { $in: projects }, time } },
            { $group: { _id: { s: '$service', m: minute } } },
          ], { ...ctxOpts(), ...this.analyticsOpts(), allowDiskUse: true })
          .toArray()),
    ]);
    const fromLogs = read.flat().map((r) => ({ service: String(r._id.s ?? ''), minute: (r._id.m as Date).getTime() }));
    return { services: assembleServiceActivity([...counted, ...fromLogs], normalized), complete: budget >= 0 };
  }

  async listSessions(params: ListSessionsParams): Promise<ListSessionsResult> {
    // Same validation as the client (range, limit clamp, cursor format).
    const normalized = normalizeListSessionsParams(params);
    const cursor = normalized.cursor !== undefined ? decodeSessionCursor(normalized.cursor) : null;
    const rows = await this.logsCol()
      .aggregate(listSessionsPipeline(normalized, normalized.limit, cursor), { ...ctxOpts(), allowDiskUse: true })
      .toArray();
    return assembleSessions(rows, normalized.limit, normalized.projectId);
  }

  async hasSessions(params: HasSessionsParams): Promise<boolean> {
    assertTimeRange(params.from, params.to);
    const doc = await this.logsCol().findOne(sessionMatch(params), { ...ctxOpts(), projection: { _id: 1 } });
    return doc !== null;
  }

  async deleteByTimeRange(params: DeleteByTimeRangeParams): Promise<DeleteResult> {
    const start = Date.now();
    const col = this.logsCol();
    const native = this.translator.translateDelete(params);
    const filter = native.query as Document;
    const projects = [...new Set(Array.isArray(params.projectId) ? params.projectId : [params.projectId])];
    // Without a lower bound the log volume marks start at the first log there
    // is (a log of year 1 or 1960 included), not at some fixed date.
    let from = params.from;
    if (!from) {
      const [first] = await col
        .aggregate([{ $match: filter }, { $group: { _id: null, first: { $min: '$time' } } }], { ...ctxOpts() })
        .toArray();
      if (!first?.first) return { deleted: 0, executionTimeMs: Date.now() - start };
      from = new Date(first.first);
    }
    const token = await this.logVolume().beforeDelete(projects, from, params.to);
    try {
      const result = await col.deleteMany(filter, { ...ctxOpts() });
      return { deleted: result.deletedCount, executionTimeMs: Date.now() - start };
    } finally {
      await this.logVolume().afterDelete(projects, from, params.to, token).catch((err) => {
        console.warn('[MongoDB] log volume after-delete check failed; the pending mark expires and is rebuilt:', err);
      });
    }
  }

  async purgeProject(projectId: string): Promise<DeleteResult> {
    const start = Date.now();
    const db = this.getDb();
    let deleted = 0;
    // Logs through deleteByTimeRange, between the first and the last time the
    // project has, so the log volume counts follow; the rest whatever the time.
    const [extent] = await this.logsCol()
      .aggregate([{ $match: { project_id: projectId } }, { $group: { _id: null, first: { $min: '$time' }, last: { $max: '$time' } } }], { ...ctxOpts() })
      .toArray();
    if (extent?.first) {
      const to = new Date(new Date(extent.last).getTime() + 1); // `to` is exclusive there
      deleted += (await this.deleteByTimeRange({ projectId, from: new Date(extent.first), to })).deleted;
    }
    // Spans and trace summaries through deleteSpansByTimeRange, from the first
    // time there is (BEGINNING) to the last one, so the span and trace totals
    // of their hours go with them.
    const latest = async (col: Collection<Document>, field: string): Promise<number> => {
      const [row] = await col
        .aggregate([{ $match: { project_id: projectId } }, { $group: { _id: null, last: { $max: `$${field}` } } }], { ...ctxOpts() })
        .toArray();
      return row?.last ? new Date(row.last).getTime() : Number.NEGATIVE_INFINITY;
    };
    const last = Math.max(await latest(this.spansCol(), 'time'), await latest(this.tracesCol(), 'end_time'));
    // Up to the end of the hour of the last one, so that every hour is deleted
    // whole and its totals go at once (a partial hour is only marked for a rebuild).
    const HOUR_MS = 3_600_000;
    if (Number.isFinite(last)) {
      const to = new Date(Math.floor(last / HOUR_MS) * HOUR_MS + HOUR_MS - 1);
      deleted += (await this.deleteSpansByTimeRange({ projectId, to })).deleted;
    }
    for (const name of ['metric_exemplars', 'metrics']) {
      const n = (await db.collection(name).deleteMany({ project_id: projectId }, { ...ctxOpts() })).deletedCount;
      if (name !== 'metric_exemplars') deleted += n;
    }
    // Summaries left without spans (a trace whose spans were deleted apart).
    await this.tracesCol().deleteMany({ project_id: projectId }, { ...ctxOpts() });
    return { deleted, executionTimeMs: Date.now() - start };
  }

  async dropOlderThan(cutoff: Date): Promise<DeleteResult> {
    const start = Date.now();
    const db = this.getDb();
    let deleted = 0;
    // Logs go through deleteByTimeRange so the log volume rollup stays exact.
    const projects = (await this.logsCol().distinct('project_id', { time: { $lt: cutoff } }, { ...ctxOpts() })) as string[];
    if (projects.length > 0) {
      // No lower bound: logs before 1970 (a zero time) expire too.
      deleted += (await this.deleteByTimeRange({ projectId: projects, to: cutoff })).deleted;
    }
    deleted += await this.deleteSpans(null, BEGINNING, new Date(cutoff.getTime() - 1));
    for (const name of ['metrics', 'metric_exemplars']) {
      deleted += (await db.collection(name).deleteMany({ time: { $lt: cutoff } }, { ...ctxOpts() })).deletedCount;
    }
    deleted += await this.traceTotals().deleteTraces(null, BEGINNING, new Date(cutoff.getTime() - 1), this.usesTotals, ctxOpts());
    return { deleted, executionTimeMs: Date.now() - start };
  }

  // =========================================================================
  // Span & Trace Operations
  // =========================================================================

  async ingestSpans(spans: SpanRecord[]): Promise<IngestSpansResult> {
    if (spans.length === 0) return { ingested: 0, failed: 0, durationMs: 0 };

    const start = Date.now();
    const col = this.spansCol();

    // Before the insert, so no hour with older spans is read from its totals
    // while they land.
    const totals = this.usesTotals ? this.spanTotals() : null;
    const write = (await totals?.beforeInsert(spans)) ?? NOTHING_ANNOUNCED;
    let unstored: UnstoredRow[];
    try {
      unstored = await insertDocs(col, spans.map(toMongoSpanDoc), this.durable);
    } catch (err) {
      await totals?.uncertain(write);
      return notStored(spans.length, err, start);
    }
    try {
      await totals?.landed(write);
    } catch (err) {
      // The spans are stored: reported as failed they would be sent again. The mark stays, and expires.
      console.warn('[MongoDB] span totals after-insert note failed; the pending marks expire and are rebuilt:', err);
    }
    return storedExcept(spans.length, unstored, start);
  }

  async upsertTraces(traces: TraceRecord[]): Promise<UpsertTracesResult> {
    if (traces.length === 0) return { refused: 0 };
    const rows = collapseTraceSummaries(traces);
    // One bulkWrite, one pipeline upsert per trace: the merge reads only the
    // stored summary (never the spans), so concurrent batches serialize on the
    // document. Literal values go through $literal so a name starting with `$`
    // is never read as a field path. Root names are only written when the
    // batch carried the root span, and service_name is kept from the first.
    const lit = (v: unknown) => ({ $literal: v });
    const totals = this.usesTotals && (await this.canBuildTotals()) ? this.traceTotals() : null;
    const op = (trace: TraceRecord, trail: boolean) => ({
      updateOne: {
        filter: { trace_id: trace.traceId, project_id: trace.projectId },
        update: [
          {
            $set: {
              organization_id: { $ifNull: ['$organization_id', lit(trace.organizationId ?? null)] },
              service_name: { $ifNull: ['$service_name', lit(trace.serviceName)] },
              root_service_name: trace.rootServiceName != null ? lit(trace.rootServiceName) : { $ifNull: ['$root_service_name', null] },
              root_operation_name: trace.rootOperationName != null ? lit(trace.rootOperationName) : { $ifNull: ['$root_operation_name', null] },
              start_time: { $min: ['$start_time', trace.startTime] },
              end_time: { $max: ['$end_time', trace.endTime] },
              span_count: { $add: [{ $ifNull: ['$span_count', 0] }, trace.spanCount] },
              error: { $or: [{ $ifNull: ['$error', false] }, trace.error] },
              updated_at: '$$NOW',
              ...(trail ? { left_starts: leftStartsExpr(trace.startTime) } : {}),
            },
          },
          { $set: { duration_ms: { $subtract: [{ $toLong: '$end_time' }, { $toLong: '$start_time' }] } } },
        ],
        upsert: true,
      },
    });
    try {
      if (totals) await totals.upsert(rows, op, this.durable);
      else await this.tracesCol().bulkWrite(rows.map((trace) => op(trace, false)), { ...this.durable, ordered: false });
      return { refused: 0 };
    } catch (err) {
      if (!(err instanceof MongoBulkWriteError)) throw err;
      const left = unstoredDocs(err, rows.length);
      if (left.some((row) => !row.refused)) throw err;
      return { refused: left.length };
    }
  }

  /** Page and count in parallel, both under the analytics time limit (maxTimeMS). */
  async querySpans(params: SpanQueryParams): Promise<SpanQueryResult> {
    const start = Date.now();
    const col = this.spansCol();
    const limit = params.limit ?? 50;
    const offset = params.offset ?? 0;

    const rare = await this.rareAttributeValues(params);
    const filter = buildSpanFilter(params, { attributeTokens: rare });
    const opts = { ...ctxOpts(), ...this.timedOpts(), ...(rare ? { hint: ATTRIBUTE_TOKENS_INDEX_NAME } : {}), projection: params.omitEventsAndLinks ? { _id: 0, [ATTRIBUTE_TOKENS_FIELD]: 0, events: 0, links: 0 } : { _id: 0, [ATTRIBUTE_TOKENS_FIELD]: 0 } };
    const sort = spanSort(params);
    const readPage = async (): Promise<Document[]> => {
      const page = await col.find(filter, opts).sort(sort).skip(offset).limit(limit).toArray();
      return sort.time === 1 ? this.oldestFirstTies(page, filter, opts) : page;
    };

    const [docs, total] = await this.runTimed(() => Promise.all([
      // limit(0) is no limit for MongoDB.
      limit > 0 ? readPage() : [],
      col.countDocuments(filter, { ...ctxOpts(), ...this.timedOpts(), ...(rare ? { hint: ATTRIBUTE_TOKENS_INDEX_NAME } : {}) }),
    ]));

    return {
      spans: docs.map(mapDocToSpanRecord),
      total,
      hasMore: offset + docs.length < total,
      limit,
      offset,
      executionTimeMs: Date.now() - start,
    };
  }

  /**
   * A page sorted by time through idx_span_time_id backwards has the spans of
   * one millisecond by span id descending; the contract has them ascending in
   * both directions. Inside the page that is a matter of sorting. The page may
   * cut the first and the last millisecond: there it holds the spans at the
   * same places of the other order, which are read again.
   */
  private async oldestFirstTies(page: Document[], filter: Document, opts: Document): Promise<Document[]> {
    const col = this.spansCol();
    const groups: Document[][] = [];
    for (const doc of page) {
      const last = groups[groups.length - 1];
      if (last && Number(last[0].time) === Number(doc.time)) last.push(doc);
      else groups.push([doc]);
    }
    const ordered = await Promise.all(groups.map(async (group, i) => {
      if (i > 0 && i < groups.length - 1) return group.reverse();
      const tie = { $and: [filter, { time: group[0].time }] };
      const { projection: _all, ...countOpts } = opts;
      const before = i === 0 ? await col.countDocuments({ $and: [tie, { span_id: { $gt: group[0].span_id } }] }, countOpts) : 0;
      return col.find(tie, opts).sort({ span_id: 1 }).skip(before).limit(group.length).toArray();
    }));
    return ordered.flat();
  }

  /**
   * Whether the attribute equality of a span list is rare enough to read through
   * idx_span_attributes: a count of its candidates, stopped at
   * ATTRIBUTE_TOKENS_RARE, answered from the index keys. The page sorts in
   * memory, so MongoDB races every plan of such a read and keeps none: the
   * choice is made here instead. A common value reads as before the tokens; so
   * does every read while the index is not built yet (the hint fails).
   */
  private async rareAttributeValues(params: SpanQueryParams): Promise<boolean> {
    const probe = spanTokenProbe(params);
    if (!probe) return false;
    try {
      const n = await this.spansCol().countDocuments(probe, {
        ...ctxOpts(), ...this.timedOpts(), hint: ATTRIBUTE_TOKENS_INDEX_NAME, limit: ATTRIBUTE_TOKENS_RARE + 1,
      });
      return n <= ATTRIBUTE_TOKENS_RARE;
    } catch {
      return false;
    }
  }

  async getSpansByTraceId(traceId: string, projectId: string | string[], opts?: { limit?: number }): Promise<SpanRecord[]> {
    const col = this.spansCol();
    const projectIds = Array.isArray(projectId) ? projectId : [projectId];
    // A span id stored more than once (a retried export, a client that reuses
    // ids) reads once: the copy stored last (the ObjectId grows with the
    // insert), then the one that ends last.
    const pipeline: Document[] = [
      { $match: { trace_id: traceId, project_id: projectIds.length === 1 ? projectIds[0] : { $in: projectIds } } },
      { $sort: { _id: -1, end_time: -1 } },
      { $group: { _id: '$span_id', doc: { $first: '$$ROOT' } } },
      { $replaceRoot: { newRoot: '$doc' } },
      { $sort: { start_time: 1, span_id: 1 } },
      ...(opts?.limit !== undefined ? [{ $limit: opts.limit }] : []),
      { $project: { _id: 0, [ATTRIBUTE_TOKENS_FIELD]: 0 } },
    ];
    const docs = await col.aggregate(pipeline, { ...ctxOpts(), allowDiskUse: true }).toArray();
    return docs.map(mapDocToSpanRecord);
  }

  /**
   * Page and count, each under the analytics time limit (maxTimeMS). With
   * skipTotal only the page is read, one row over the limit to know whether
   * another page exists.
   */
  async queryTraces(params: TraceQueryParams): Promise<TraceQueryResult | TraceQueryResultWithoutTotal> {
    const start = Date.now();
    const col = this.tracesCol();
    const limit = params.limit ?? 50;
    const offset = params.offset ?? 0;
    const sort = traceSort(params);
    const skipTotal = params.skipTotal === true;
    const fetchLimit = skipTotal ? limit + 1 : limit;

    if (isTraceSpanMatchActive(params)) {
      // At least one span of the trace must match the operation and every
      // attribute filter together: start on spans, join the traces.
      const [result] = await this.runTimed(() => this.spansCol()
        .aggregate(traceMatchPipeline(params, sort, offset, fetchLimit, skipTotal), { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true })
        .toArray());
      if (skipTotal) {
        const rows = (result?.page ?? []) as Document[];
        return {
          traces: rows.slice(0, limit).map(mapDocToTraceRecord),
          hasMore: rows.length > limit,
          limit,
          offset,
          executionTimeMs: Date.now() - start,
        };
      }
      const total = Number(result?.total?.[0]?.n ?? 0);
      const page = ((result?.page ?? []) as Document[]).slice(0, limit);
      return {
        traces: page.map(mapDocToTraceRecord),
        total,
        hasMore: offset + page.length < total,
        limit,
        offset,
        executionTimeMs: Date.now() - start,
      };
    }

    const filter = buildTraceFilter(params);

    const [docs, total] = await this.readTraces(skipTotal ? null : params, (split) => this.runTimed(() => Promise.all([
      // limit(0) is no limit for MongoDB.
      fetchLimit > 0
        ? this.tracePage(filter, sort, offset, fetchLimit)
        : [],
      skipTotal
        ? Promise.resolve(undefined)
        : split
          ? this.runSplit(splitCountPipeline(params, split)).then(([row]) => toNumber(row?.n ?? 0))
          : col.countDocuments(filter, { ...ctxOpts(), ...this.timedOpts() }),
    ])));

    if (total === undefined) {
      return {
        traces: docs.slice(0, limit).map(mapDocToTraceRecord),
        hasMore: docs.length > limit,
        limit,
        offset,
        executionTimeMs: Date.now() - start,
      };
    }
    return {
      traces: docs.map(mapDocToTraceRecord),
      total,
      hasMore: offset + docs.length < total,
      limit,
      offset,
      executionTimeMs: Date.now() - start,
    };
  }

  /**
   * A page of traces in the order of `sort`. No index has the trace id that
   * breaks its ties, so with the plain query the server sorts the whole range.
   * The key of the last row is found first, in the order of an index alone; then
   * only the rows up to it and those that share it are sorted.
   */
  private async tracePage(filter: Document, sort: Document, offset: number, limit: number): Promise<Document[]> {
    const col = this.tracesCol();
    const opts = { ...ctxOpts(), ...this.timedOpts() };
    const [key, direction] = Object.entries(sort)[0] as [string, 1 | -1];
    const last = await col.find(filter, { ...opts, projection: { _id: 0, [key]: 1 } }).sort({ [key]: direction }).skip(offset + limit - 1).limit(1).toArray().then(([row]) => row);
    const page = (bounded: Document) => col.find(bounded, { ...opts, projection: { _id: 0, left_starts: 0 } }).sort(sort).skip(offset).limit(limit).toArray();
    if (!last) return page(filter);
    const rows = await page({ $and: [filter, { [key]: { [direction === 1 ? '$lte' : '$gte']: last[key] } }] });
    // A summary above the edge moved past it between the two reads: the page is short of what is there.
    return rows.length < limit ? page(filter) : rows;
  }

  /** The three facet reads in parallel, each under the analytics time limit (maxTimeMS). */
  async getTraceFacets(params: TraceFacetParams): Promise<TraceFacets> {
    const limit = params.limit ?? TRACE_FACETS_DEFAULT_LIMIT;
    const scopes = traceFacetScopes(params);
    const run = (facet: TraceFacetKind, split: TraceSplit | null) => {
      const scope = scopes[facet];
      if (split) return this.runSplit(splitFacetPipeline(scope, split, facet, limit));
      const col = traceBaseCollection(scope) === 'spans' ? this.spansCol() : this.tracesCol();
      return col.aggregate(traceFacetPipeline(scope, facet, limit), { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true }).toArray();
    };
    const { limit: _limit, ...all } = params;
    const [status, services, operations] = await this.readTraces(all, (split) =>
      this.runTimed(() => Promise.all([run('status', split), run('services', split), run('operations', split)])));
    const values = (rows: Document[]) => rows.map((r) => ({ value: String(r._id), count: toNumber(r.n) }));
    return {
      status: {
        error: status.filter((r) => r._id === true).reduce((sum, r) => sum + toNumber(r.n), 0),
        ok: status.filter((r) => r._id !== true).reduce((sum, r) => sum + toNumber(r.n), 0),
      },
      services: values(services),
      operations: values(operations),
    };
  }

  /**
   * Top groups and the group count in parallel under the analytics time
   * limit (maxTimeMS), then the series of those groups. Without
   * `$percentile` (bucket strategy) the percentiles come from latency
   * buckets: of the top groups alone, or of every group (capped, RangeError
   * above) when the order is a percentile.
   */
  async aggregateSpans(params: SpanAggregateParams): Promise<SpanAggregateResult> {
    const normalized = normalizeSpanAggregateParams(params);
    const { groupBy, orderBy, orderDirection, limit, bucketSeconds } = normalized;
    const valuesOf = (r: SpanAggregateResult) => r.groups.map((g) => g.values);
    const onlyFields = groupBy.every((d) => 'field' in d);
    return this.readSpans(onlyFields ? normalized : null, async (src, strategy, percentilesOf) => {
      const run = (pipeline: Document[]) => this.runSpans(src, pipeline);
      let result: SpanAggregateResult;
      if (strategy === 'buckets' && isPercentileOrder(orderBy)) {
        result = assembleSpanBucketAggregate(await run(spanAggregateBucketsPipeline(normalized, null)), groupBy.length, orderBy, limit, orderDirection);
      } else if (strategy === 'quanta' && isPercentileOrder(orderBy)) {
        // The order comes from the percentiles: those first, then the numbers of the groups they put on top.
        const { total } = spanAggregatePipeline(normalized, strategy, src);
        const totalRows = total ? await run(total) : null;
        const percentiles = await percentilesOf(spanAggregateQuanta(normalized, null), totalRows ? toNumber(totalRows[0]?.n ?? 0) : 1);
        const order = topByPercentile(normalized, percentiles);
        const { top } = spanAggregatePipeline({ ...normalized, orderBy: 'count', onlyGroups: order }, strategy, src);
        const rows = order.length > 0 ? await run(top) : [];
        result = assembleSpanAggregate(withPercentiles(rows, percentiles), totalRows, groupBy.length);
        const place = new Map(order.map((values, i) => [JSON.stringify(values), i]));
        result.groups.sort((a, b) => place.get(JSON.stringify(a.values))! - place.get(JSON.stringify(b.values))!);
      } else {
        const { top, total } = spanAggregatePipeline(normalized, strategy, src);
        const [rows, totalRows] = await Promise.all([run(top), total ? run(total) : null]);
        result = assembleSpanAggregate(rows, totalRows, groupBy.length);
        if (strategy === 'buckets' && result.groups.length > 0) {
          const bucketRows = await run(spanAggregateBucketsPipeline(normalized, valuesOf(result)));
          result = { ...result, groups: withBucketPercentiles(result.groups, bucketRows, groupBy.length) };
        } else if (strategy === 'quanta' && result.groups.length > 0) {
          const percentiles = await percentilesOf(spanAggregateQuanta(normalized, valuesOf(result)), result.groups.length);
          result = assembleSpanAggregate(withPercentiles(rows, percentiles), totalRows, groupBy.length);
        }
      }
      if (bucketSeconds === undefined || result.groups.length === 0) return result;
      // Only the top groups get a series: one pipeline restricted to their values.
      const top = valuesOf(result);
      const seriesRows = await run(spanAggregateSeriesPipeline({ ...normalized, bucketSeconds }, top, strategy, src));
      const percentiles = strategy === 'quanta' ? await percentilesOf(spanAggregateQuanta(normalized, top, bucketSeconds), seriesRows.length) : null;
      const points = spanSeriesPoints(percentiles ? withPercentiles(seriesRows, percentiles) : seriesRows, groupBy.length, strategy);
      return { ...result, groups: attachSpanSeries(result.groups, points) };
    });
  }

  /** The page and the group count in parallel under the analytics time limit (maxTimeMS); filters on `time`. */
  async getSpanConversations(params: SpanConversationsParams): Promise<SpanConversationsResult> {
    const scope = normalizeSpanConversationsParams(params);
    const { list, total } = spanConversationsPipeline(scope);
    const opts = { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true };
    const run = (pipeline: Document[]) => this.runTimed(() => this.spansCol().aggregate(pipeline, opts).toArray());
    const [rows, [count]] = await Promise.all([run(list), run(total)]);
    return { conversations: rows.map((row) => toSpanConversation(row, scope.projectId)), total: toNumber(count?.n ?? 0) };
  }

  async getSpanConversationOpenings(params: SpanConversationOpeningsParams): Promise<SpanConversationOpening[]> {
    const opts = { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true };
    const docs = await this.runTimed(() => this.spansCol().aggregate(spanConversationOpeningsPipeline(params), opts).toArray());
    return docs.map(toSpanConversationOpening);
  }

  async getSpanTokenUsage(params: SpanTokenUsageParams): Promise<SpanTokenUsage[]> {
    const scope = normalizeSpanTokenUsageParams(params);
    if (scope.conversationIds.length === 0) return [];
    const opts = { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true };
    const docs = await this.runTimed(() => this.spansCol().aggregate(spanTokenUsagePipeline(scope), opts).toArray());
    return docs.map(toSpanTokenUsage);
  }

  async getSpanModels(params: SpanModelsParams): Promise<SpanModel[]> {
    const pipeline = spanModelsPipeline(normalizeSpanModelsParams(params));
    const opts = { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true };
    return (await this.runTimed(() => this.spansCol().aggregate(pipeline, opts).toArray())).map(toSpanModel);
  }

  /** The turns of one conversation and their count in parallel under the analytics time limit (maxTimeMS); filters on `time`. */
  async getSpanConversationTurns(params: SpanConversationTurnsParams): Promise<SpanConversationTurnsResult> {
    const scope = normalizeSpanConversationTurnsParams(params);
    const { turns, total } = spanConversationTurnsPipeline(scope);
    const opts = { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true };
    const run = (pipeline: Document[]) => this.runTimed(() => this.spansCol().aggregate(pipeline, opts).toArray());
    const [rows, [doc]] = await Promise.all([run(turns), run(total)]);
    const summary = toSpanConversationSummary(doc);
    return { turns: rows.map((r) => toSpanConversationTurn(r, scope.projectId)), total: summary?.turns ?? 0, summary };
  }

  /** Heatmap cells under the analytics time limit (maxTimeMS); filters on `time`. */
  async getSpanHeatmap(params: SpanHeatmapParams): Promise<SpanHeatmap> {
    const normalized = normalizeSpanHeatmapParams(params);
    const rows = await this.readSpans(normalized, (src) => this.runSpans(src, spanHeatmapPipeline(normalized, src)));
    return {
      bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS],
      cells: rows.map((r) => ({
        time: new Date((r._id as Document).t as Date),
        bucket: toNumber((r._id as Document).b),
        count: toNumber(r.n),
        errorCount: toNumber(r.e),
      })),
      estimated: rows.some((r) => toNumber(r.weight) > 1),
    };
  }

  /** Rank counts under the analytics time limit (maxTimeMS); filters on `time`. */
  async getSpanDurationRank(params: SpanDurationRankParams): Promise<SpanDurationRank> {
    const pipeline = spanDurationRankPipeline(normalizeSpanDurationRankParams(params));
    const [row] = await this.runTimed(() => this.spansCol().aggregate(pipeline, { ...ctxOpts(), ...this.timedOpts() }).toArray());
    return row
      ? { below: toNumber(row.below), equal: toNumber(row.equal), total: toNumber(row.total) }
      : { below: 0, equal: 0, total: 0 };
  }

  /** Keys of the newest spans under the analytics time limit (maxTimeMS); filters on `time`. */
  async getSpanAttributeKeys(params: SpanAttributeKeysParams): Promise<SpanAttributeKey[]> {
    const col = this.spansCol();
    const pipeline = spanAttributeKeysPipeline(normalizeSpanAttributeKeysParams(params), col.collectionName);
    const rows = await this.runTimed(() =>
      col.aggregate(pipeline, { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true }).toArray());
    return rows.map((r) => {
      const id = r._id as { k: unknown; s: unknown };
      return { key: String(id.k), source: id.s === 'resource' ? 'resource' : 'span', count: toNumber(r.n) };
    });
  }

  /** Trace totals under the analytics time limit (maxTimeMS). */
  async getTraceStats(params: TraceStatsParams): Promise<TraceStatsResult> {
    const normalized = normalizeTraceStatsParams(params);
    const col = traceBaseCollection(normalized) === 'spans' ? this.spansCol() : this.tracesCol();
    const [row] = await this.readTraces(normalized, (split) => this.runTimed(() =>
      split
        ? this.runSplit(splitStatsPipeline(normalized, split))
        : col.aggregate(traceStatsPipeline(normalized), { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true }).toArray()));
    if (!row) return { total: 0, errorCount: 0, spanCount: 0, avgDurationMs: 0, maxDurationMs: 0 };
    return {
      total: toNumber(row.total),
      errorCount: toNumber(row.errors),
      spanCount: toNumber(row.spans),
      avgDurationMs: toNumber(row.avg),
      maxDurationMs: toNumber(row.max),
    };
  }

  /** Trace counts per bucket under the analytics time limit (maxTimeMS). */
  async getTraceVolume(params: TraceVolumeParams): Promise<TraceVolumeBucket[]> {
    const normalized = normalizeTraceVolumeParams(params);
    const col = traceBaseCollection(normalized) === 'spans' ? this.spansCol() : this.tracesCol();
    const rows = await this.readTraces(normalized, (split) => this.runTimed(() =>
      split
        ? this.runSplit(splitVolumePipeline(normalized, split))
        : col.aggregate(traceVolumePipeline(normalized), { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true }).toArray()));
    return rows.map((r) => ({ time: new Date(toNumber(r._id)), total: toNumber(r.n), errors: toNumber(r.e) }));
  }

  async getTraceById(traceId: string, projectId: string | string[]): Promise<TraceRecord | null> {
    const col = this.tracesCol();
    const projectIds = Array.isArray(projectId) ? projectId : [projectId];
    const docs = await col
      .find(
        { trace_id: traceId, project_id: projectIds.length === 1 ? projectIds[0] : { $in: projectIds } },
        { ...ctxOpts(), projection: { _id: 0 } },
      )
      .toArray();
    return mergeTraceSummaries(docs.map(mapDocToTraceRecord));
  }

  async getTraceServices(projectId: string | string[], from?: Date, to?: Date): Promise<string[]> {
    const col = this.tracesCol();
    const filter: Document = { project_id: projectMatch(projectId) };
    if (from || to) {
      const timeFilter: Document = {};
      if (from) timeFilter.$gte = from;
      if (to) timeFilter.$lte = to;
      filter.start_time = timeFilter;
    }
    const values = await col.distinct('service_name', filter, { ...ctxOpts() });
    return (values as string[]).filter((v) => v != null && v !== '').sort();
  }

  async getServiceDependencies(
    projectId: string | string[],
    from?: Date,
    to?: Date,
  ): Promise<ServiceDependencyResult> {
    const col = this.spansCol();

    // Joined here, one trace at a time: span ids are only unique inside their
    // trace, and a trace at a time keeps neither the spans of the range nor a
    // list of their parents in memory. Parents are read from PARENT_MARGIN_MS
    // around the range: a call from a parent that started earlier is not drawn.
    // With several projects a trace groups its spans of every project of the
    // list, so a parent in one project calls a child in another.
    const around = parentRange(from, to);
    const match: Document = { project_id: projectMatch(projectId) };
    if (around.from || around.to) {
      match.time = { ...(around.from ? { $gte: around.from } : {}), ...(around.to ? { $lte: around.to } : {}) };
    }
    const traces = col.aggregate(
      [
        { $match: match },
        {
          $group: {
            _id: '$trace_id',
            spans: { $push: { i: '$span_id', p: '$parent_span_id', s: '$service_name', t: '$time', w: '$sample_weight' } },
          },
        },
        // A single service has no calls to another one.
        { $match: { 'spans.1': { $exists: true } } },
      ],
      { ...ctxOpts(), allowDiskUse: true },
    );

    // Cross-service calls, by the weight of the called span
    const calls = new Map<string, { source: string; target: string; callCount: number; estimated: boolean }>();
    for await (const trace of traces) {
      const spans = trace.spans as { i: unknown; p?: unknown; s: unknown; t: Date; w?: unknown }[];
      const serviceOf = new Map(spans.map((span) => [String(span.i), String(span.s)]));
      for (const span of spans) {
        if (span.p == null || (from && span.t < from) || (to && span.t > to)) continue;
        const source = serviceOf.get(String(span.p));
        const target = String(span.s);
        if (!source || source === target) continue;
        const key = JSON.stringify([source, target]);
        const call = calls.get(key) ?? { source, target, callCount: 0, estimated: false };
        const weight = toNumber(span.w ?? 1);
        call.callCount += weight;
        if (weight > 1) call.estimated = true;
        calls.set(key, call);
      }
    }
    return buildServiceDependencies([...calls.values()]);
  }

  async getServiceHealthStats(
    projectId: string | string[],
    from?: Date,
    to?: Date,
  ): Promise<ServiceHealthStat[]> {
    const match: Document = { project_id: projectMatch(projectId) };
    if (from || to) {
      const timeFilter: Document = {};
      if (from) timeFilter.$gte = from;
      if (to) timeFilter.$lte = to;
      match.time = timeFilter;
    }

    const rows = await this.readSpans(from && to ? { projectId, from, to } : null, async (src, strategy, percentilesOf) => {
      const read = (pipeline: Document[]) => this.getDb().collection(src.collection).aggregate(pipeline, { ...ctxOpts(), allowDiskUse: true }).toArray();
      if (strategy !== 'quanta') return read(serviceHealthPipeline(match));
      const stats = await read(serviceHealthPipeline(match, strategy, src));
      const percentiles = await percentilesOf(serviceHealthQuanta(match), stats.length);
      return withPercentiles(stats, percentiles);
    });

    return rows.map((r) => {
      const totalCalls = toNumber(r.total_calls);
      const p95 = Array.isArray(r.p) ? r.p[1] : null;
      return {
        serviceName: String(r._id),
        totalCalls,
        totalErrors: toNumber(r.total_errors),
        avgLatencyMs: toNumber(r.sum) / totalCalls,
        p95LatencyMs: p95 != null ? Number(p95) : null,
        ...(toNumber(r.weight) > 1 ? { estimated: true as const } : {}),
      };
    });
  }

  async getSpanTimeseries(params: SpanTimeseriesParams): Promise<SpanTimeseriesBucket[]> {
    // Same validation as the client, for direct engine calls.
    const normalized = normalizeSpanTimeseriesParams(params);
    if (normalized.projectIds.length === 0) return [];

    const rows = await this.readSpans({ ...normalized, projectId: normalized.projectIds }, async (src, strategy, percentilesOf) => {
      const read = (pipeline: Document[]) => this.getDb().collection(src.collection).aggregate(pipeline, { ...ctxOpts(), allowDiskUse: true }).toArray();
      if (strategy !== 'quanta') return read(spanTimeseriesPipeline(normalized));
      const buckets = await read(spanTimeseriesPipeline(normalized, strategy, src));
      const percentiles = await percentilesOf(timeseriesQuanta(normalized), buckets.length);
      return withPercentiles(buckets, percentiles);
    });

    const grouped = normalized.groupByService === true;
    return rows.map((r) => {
      const p = Array.isArray(r.p) ? r.p : [];
      const t = grouped ? r._id?.t : r._id;
      return {
        time: t instanceof Date ? t : new Date(t as string),
        ...(grouped ? { serviceName: String(r._id?.s ?? '') } : {}),
        spanCount: Number(r.span_count ?? 0),
        errorCount: Number(r.error_count ?? 0),
        p50: p[0] != null ? Number(p[0]) : null,
        p95: p[1] != null ? Number(p[1]) : null,
        p99: p[2] != null ? Number(p[2]) : null,
        ...(Number(r.weight ?? 1) > 1 ? { estimated: true as const } : {}),
      };
    });
  }

  async deleteSpansByTimeRange(params: DeleteSpansByTimeRangeParams): Promise<DeleteResult> {
    const start = Date.now();
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const services = params.serviceName ? [params.serviceName].flat() : undefined;
    // From 1970 on means everything: the few spans with an older time go too,
    // or a purged project would leave them, and their names, behind.
    const from = !params.from || params.from.getTime() <= 0 ? BEGINNING : params.from;
    const deleted = await this.deleteSpans([...new Set(pids)], from, params.to, services);
    // Trace summaries ending in the range go with their spans, unless only some
    // services of the traces are being deleted.
    if (!params.serviceName) await this.traceTotals().deleteTraces([...new Set(pids)], from, params.to, this.usesTotals, ctxOpts());
    return { deleted, executionTimeMs: Date.now() - start };
  }

  /**
   * Deletes the spans of [from, to] (projects, or null for all) and their
   * hourly totals. The hours are marked first; when the delete fails the marks
   * stay until they time out, since the server may still be at it.
   */
  private async deleteSpans(projects: string[] | null, from: Date, to: Date, services?: string[]): Promise<number> {
    const totals = this.spanTotals();
    const write = this.usesTotals ? await totals.beforeDelete(projects, from, to) : NOTHING_ANNOUNCED;
    const scope = {
      ...(projects !== null ? { project_id: { $in: projects } } : {}),
      ...(services !== undefined ? { service_name: { $in: services } } : {}),
    };
    const deleted = await totals.deleteSpans(scope, from, to, write, ctxOpts());
    if (this.usesTotals) {
      await totals.deleteWholeHours(scope, from, to, write);
      await totals.landed(write);
    }
    return deleted;
  }

  /** Each read is under the analytics time limit (maxTimeMS). */
  async getOperationStats(params: OperationStatsParams): Promise<OperationStat[]> {
    // Same validation as the client (range, kinds, limit clamp).
    const normalized = normalizeOperationStatsParams(params);
    const limit = normalized.limit ?? OPERATION_STATS_DEFAULT_LIMIT;
    const scope = { projectId: normalized.projectId, from: normalized.from, to: normalized.to };
    return this.readSpans(scope, async (src, strategy, percentilesOf) => {
      const run = async (mode: EntryMode): Promise<OperationStat[]> => {
        const rows = await this.runSpans(src, operationStatsPipeline({ ...normalized, limit }, mode, strategy, src));
        const full = strategy === 'quanta' && rows.length > 0
          ? withPercentiles(rows, await percentilesOf(operationQuanta(normalized, mode, rows), rows.length))
          : rows;
        return assembleOperationStats(full, strategy, limit);
      };
      if (normalized.kinds === 'all') return run('all');
      const stats = await run('kinds');
      // Explicit kinds never fall back; default kinds fall back to root spans.
      if (stats.length > 0 || normalized.kinds !== undefined) return stats;
      // The entry selection is decided on the scope, before the operation filter.
      if (normalized.operationExact !== undefined && (await this.hasEntryKinds(src, normalized))) return stats;
      return run('root');
    });
  }

  async getLatencyHistogram(params: LatencyHistogramParams): Promise<LatencyHistogramResult> {
    assertTimeRange(params.from, params.to);
    const rows = await this.readSpans({ projectId: params.projectId, from: params.from, to: params.to }, async (src) => {
      // The entry mode is decided on the project and service scope, before the operation filter.
      const mode = (await this.hasEntryKinds(src, params)) ? 'kinds' : 'root';
      return this.runSpans(src, latencyHistogramPipeline(params, mode, src));
    });
    return assembleLatencyHistogram(rows);
  }

  /** Whether the scope (project, service, range) has a span of an entry kind. */
  private async hasEntryKinds(src: SpanSource, scope: { projectId: string | string[]; service?: string; from: Date; to: Date }): Promise<boolean> {
    const match = entrySpanMatch(scope, 'kinds', DEFAULT_OPERATION_KINDS);
    const rows = await this.runSpans(src, [...src.any(match), { $project: { _id: 0, kind: 1 } }]);
    return rows.length > 0;
  }

  /** A span analytics pipeline on the collection of its source, under the analytics time limit (maxTimeMS). */
  private runSpans(src: SpanSource, pipeline: Document[]): Promise<Document[]> {
    const opts = { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true };
    return this.runTimed(() => this.getDb().collection(src.collection).aggregate(pipeline, opts).toArray());
  }

  /**
   * Percentiles and stored spans per group over totals. The quanta are added up
   * here as they arrive (quanta.ts); the spans of hours that are not built are
   * counted per quantum by the server.
   */
  private async percentilesOver(src: TotalsSource, { filter, id, before }: QuantaRead, groups: number): Promise<GroupPercentiles[]> {
    // Refused before any work: the spans answer such a read about as fast.
    if (!fitsQuanta(groups)) throw new TooManyQuantaError(`${groups} groups are too many for the span totals`);
    const opts = { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true, batchSize: 2_000 };
    const { totals, spans } = src.quanta(filter, id, before);
    const sums = new QuantaSums();
    const addTotals = async (): Promise<void> => {
      for await (const row of this.getDb().collection(src.collection).aggregate(totals, { ...opts, promoteBuffers: true })) {
        sums.addEncoded(row.g, row.q as Uint8Array);
      }
    };
    const addSpans = async (): Promise<void> => {
      if (!spans) return;
      for await (const { _id, n } of this.spansCol().aggregate(spans, opts)) sums.addSpans(_id.g, Number(_id.ms), Number(n));
    };
    await this.runTimed(() => Promise.all([addTotals(), addSpans()]));
    return sums.percentiles(PERCENTILES);
  }

  /**
   * Runs a span analytics read over the hourly totals when `scope` allows it,
   * else over the spans. Totals that cannot be read never fail the request:
   * the spans answer instead (except after a timeout, which they would only
   * repeat). Null is a read only the spans can answer.
   */
  private async readSpans<T>(
    scope: TotalsScope | null,
    read: (src: SpanSource, strategy: PercentileStrategy, percentilesOf: (quanta: QuantaRead, groups: number) => Promise<GroupPercentiles[]>) => Promise<T>,
  ): Promise<T> {
    const strategy = await this.percentileStrategy();
    const chosen = scope ? await this.totalsFor(scope) : null;
    if (chosen) {
      const { src, epoch } = chosen;
      try {
        const result = await read(src, 'quanta', (quanta, groups) => this.percentilesOver(src, quanta, groups));
        if (await this.spanTotals().stillValid(epoch)) return result;
      } catch (err) {
        if (err instanceof QueryTimeoutError || asQueryTimeout(err, 0, 'mongodb')) throw err;
        // With that many groups the totals are about as many as the spans.
        if (!(err instanceof TooManyQuantaError)) console.warn('[MongoDB] reading the span totals failed; reading the spans instead:', err);
      }
    }
    return read(RAW_SPANS, strategy, () => Promise.reject(new Error('Spans have no stored quanta')));
  }

  /**
   * Whether the totals save work for these projects and range (worthReading),
   * kept for a minute by projects and range in minutes: the parts of one page
   * take the same path, and pay for the decision once.
   */
  private readonly totalsWorth = new Map<string, { worth: boolean; until: number }>();

  private async worthReading(projects: string[], scope: TotalsScope, from: Date, to: Date, minSpans: number): Promise<boolean> {
    const minute = (d: Date) => Math.floor(d.getTime() / 60_000);
    const key = `${[...projects].sort().join(',')}|${minute(scope.from)}|${minute(scope.to)}`;
    const now = performance.now();
    const known = this.totalsWorth.get(key);
    if (known && known.until > now) return known.worth;
    const worth = await this.spanTotals().worthReading(projects, from, to, minSpans);
    if (this.totalsWorth.size >= TOTALS_WORTH_ENTRIES) this.totalsWorth.clear();
    this.totalsWorth.set(key, { worth, until: now + TOTALS_WORTH_TTL_MS });
    return worth;
  }

  /** The hourly totals for a read of `scope` and the epoch they belong to, or null when the spans have to answer it. */
  private async totalsFor(scope: TotalsScope): Promise<{ src: TotalsSource; epoch: string } | null> {
    if (!this.usesTotals) return null;
    if (scope.to.getTime() - scope.from.getTime() <= SPAN_TOTALS_MIN_RANGE_MS) return null;
    if (scope.bucketSeconds !== undefined && scope.bucketSeconds % 3600 !== 0) return null;
    // Only the spans know their exact duration and their attributes.
    if (scope.minDurationMs !== undefined || scope.maxDurationMs !== undefined || scope.durationComparisons?.length) return null;
    if (scope.attributeFilters && scope.attributeFilters.length > 0) return null;
    if (!(await this.canBuildTotals())) return null;
    const projects = [scope.projectId ?? []].flat();
    if (projects.length === 0) return null;
    try {
      const totals = this.spanTotals();
      const { stale, epoch } = await totals.staleSpans(projects, scope.from, scope.to);
      const { aggregate: hours, raw } = splitByStaleMinutes(scope, stale, 3_600_000);
      if (hours.length === 0) return null;
      const minSpans = this.options.spanTotalsMinSpans ?? SPAN_TOTALS_MIN_SPANS;
      const rawMs = raw.reduce((sum, r) => sum + r.to.getTime() - r.from.getTime(), 0);
      if (minSpans > 0 && rawMs > SPAN_TOTALS_MAX_RAW_SHARE * (scope.to.getTime() - scope.from.getTime())) return null;
      const worth = await this.worthReading(projects, scope, hours[0].from, hours[hours.length - 1].to, minSpans);
      return worth ? { src: totalsSource(hours, raw), epoch } : null;
    } catch (err) {
      console.warn('[MongoDB] the state of the span totals cannot be read; reading the spans instead:', err);
      return null;
    }
  }

  /** `$percentile` needs MongoDB 7.0; older (or unknown) servers use the bucket strategy. */
  private async percentileStrategy(): Promise<PercentileStrategy> {
    const forced = this.options.percentileStrategy;
    if (forced === 'native' || forced === 'buckets') return forced;
    if (this.serverMajor === undefined) {
      try {
        const info = await this.getDb().admin().serverInfo();
        const major = Number(String(info.version).split('.')[0]);
        this.serverMajor = Number.isFinite(major) ? major : -1;
      } catch {
        this.serverMajor = -1;
      }
    }
    return this.serverMajor >= 7 ? 'native' : 'buckets';
  }

  // =========================================================================
  // Metric Operations
  // =========================================================================

  async ingestMetrics(metrics: MetricRecord[]): Promise<IngestMetricsResult> {
    if (metrics.length === 0) return { ingested: 0, failed: 0, durationMs: 0 };

    const start = Date.now();
    const db = this.getDb();

    try {
      const metricDocs: Document[] = [];
      const exemplarDocs: Document[] = [];
      /** The metric of each exemplar. */
      const exemplarOf: number[] = [];

      for (const [index, metric] of metrics.entries()) {
        const metricId = randomUUID();
        const hasExemplars = (metric.exemplars?.length ?? 0) > 0;

        metricDocs.push({
          id: metricId,
          time: metric.time,
          organization_id: metric.organizationId ?? null,
          project_id: metric.projectId,
          metric_name: metric.metricName,
          metric_type: metric.metricType,
          value: metric.value,
          is_monotonic: metric.isMonotonic ?? null,
          service_name: metric.serviceName || 'unknown',
          attributes: metric.attributes ?? null,
          resource_attributes: metric.resourceAttributes ?? null,
          histogram_data: metric.histogramData ?? null,
          has_exemplars: hasExemplars,
        });

        if (hasExemplars && metric.exemplars) {
          for (const ex of metric.exemplars) {
            exemplarOf.push(index);
            exemplarDocs.push({
              id: randomUUID(),
              time: metric.time,
              metric_id: metricId,
              organization_id: metric.organizationId ?? null,
              project_id: metric.projectId,
              exemplar_value: ex.exemplarValue,
              exemplar_time: ex.exemplarTime ?? null,
              trace_id: ex.traceId ?? null,
              span_id: ex.spanId ?? null,
              attributes: ex.attributes ?? null,
            });
          }
        }
      }

      // Exemplars first: when they fail no point is stored yet, and a second
      // try stores each point once. Exemplars without a point are never read.
      const refused = new Set<number>();
      for (const row of await insertDocs(db.collection('metric_exemplars'), exemplarDocs, this.durable)) {
        if (!row.refused) throw new Error('Not every exemplar could be stored');
        refused.add(exemplarOf[row.index]);
      }
      const kept = metricDocs.map((_, i) => i).filter((i) => !refused.has(i));
      const missing = await insertDocs(db.collection('metrics'), kept.map((i) => metricDocs[i]), this.durable);
      const unstored = [
        ...[...refused].map((index) => ({ index, refused: true })),
        ...missing.map((row) => ({ ...row, index: kept[row.index] })),
      ].sort((x, y) => x.index - y.index);
      return storedExcept(metrics.length, unstored, start);
    } catch (err) {
      return notStored(metrics.length, err, start);
    }
  }

  async queryMetrics(params: MetricQueryParams): Promise<MetricQueryResult> {
    const start = Date.now();
    const db = this.getDb();
    const col = db.collection('metrics');
    const limit = params.limit ?? 50;
    const offset = params.offset ?? 0;

    const filter = this.buildMetricFilter(params);
    const sortOrder = params.sortOrder === 'asc' ? 1 : -1;

    const [docs, total] = await Promise.all([
      col.find(filter, { ...ctxOpts(), projection: { _id: 0 } })
        .sort({ time: sortOrder })
        .skip(offset)
        .limit(limit)
        .toArray(),
      col.countDocuments(filter, { ...ctxOpts() }),
    ]);

    let metricsResult = docs.map(mapDocToStoredMetricRecord);

    // Fetch exemplars if requested
    if (params.includeExemplars) {
      const metricIds = metricsResult.filter((m) => m.hasExemplars).map((m) => m.id);
      if (metricIds.length > 0) {
        const exemplarDocs = await db
          .collection('metric_exemplars')
          .find({ metric_id: { $in: metricIds } }, { ...ctxOpts(), projection: { _id: 0 } })
          .sort({ time: 1 })
          .toArray();

        const exemplarsByMetricId = new Map<string, MetricExemplar[]>();
        for (const doc of exemplarDocs) {
          const metricId = String(doc.metric_id);
          if (!exemplarsByMetricId.has(metricId)) {
            exemplarsByMetricId.set(metricId, []);
          }
          exemplarsByMetricId.get(metricId)!.push({
            exemplarValue: Number(doc.exemplar_value),
            exemplarTime: doc.exemplar_time ? new Date(doc.exemplar_time) : undefined,
            traceId: doc.trace_id ? String(doc.trace_id) : undefined,
            spanId: doc.span_id ? String(doc.span_id) : undefined,
            attributes: doc.attributes as Record<string, unknown> | undefined,
          });
        }

        metricsResult = metricsResult.map((m) => ({
          ...m,
          exemplars: exemplarsByMetricId.get(m.id) ?? m.exemplars,
        }));
      }
    }

    return {
      metrics: metricsResult,
      total,
      hasMore: offset + docs.length < total,
      limit,
      offset,
      executionTimeMs: Date.now() - start,
    };
  }

  async aggregateMetrics(params: MetricAggregateParams): Promise<MetricAggregateResult> {
    const start = Date.now();
    const db = this.getDb();
    const col = db.collection('metrics');

    const filter = this.buildMetricAggFilter(params);
    const intervalMs = INTERVAL_MS[params.interval];

    const bucketExpr = this.buildBucketExpr(params.interval, intervalMs);

    // Group fields are named by position (`label_0`): a label key with a dot
    // is not a valid field name inside `$group._id`.
    const groupId: Document = { bucket: bucketExpr };
    if (params.groupBy && params.groupBy.length > 0) {
      params.groupBy.forEach((key, i) => {
        groupId[`label_${i}`] = { $ifNull: [metricAttrTextExpr({ scope: 'metric', key }), ''] };
      });
    }
    // A missing value and an empty string are the same group ('').
    const attrRefs = params.groupByAttrs ?? [];
    attrRefs.forEach((ref, i) => {
      groupId[`attr_${i}`] = { $ifNull: [metricAttrTextExpr(ref), ''] };
    });
    const grouped = (params.groupBy?.length ?? 0) > 0 || attrRefs.length > 0;

    if (params.aggregation === 'hist_last' || params.aggregation === 'hist_sum') {
      return this.aggregateMetricHistograms(params, start, col, filter, groupId, grouped, attrRefs);
    }

    const aggExpr = AGG_ACCUMULATORS[params.aggregation] ?? AGG_ACCUMULATORS.avg;

    const pipeline: Document[] = [{ $match: filter }];

    // $last requires sorted input - must come after $match for index usage
    if (params.aggregation === 'last') {
      pipeline.push({ $sort: { time: 1 } });
    }

    const isPercentile = params.aggregation in PERCENTILE_FRACTIONS;

    pipeline.push(
      { $group: { _id: groupId, agg_value: aggExpr } },
    );

    // For percentile aggregations, sort the collected values and pick the nth element
    if (isPercentile) {
      const fraction = PERCENTILE_FRACTIONS[params.aggregation];
      pipeline.push({
        $addFields: {
          agg_value: {
            $let: {
              vars: {
                sorted: { $sortArray: { input: '$agg_value', sortBy: 1 } },
              },
              in: {
                $arrayElemAt: [
                  '$$sorted',
                  { $floor: { $multiply: [fraction, { $size: '$$sorted' }] } },
                ],
              },
            },
          },
        },
      });
    }

    pipeline.push({ $sort: { '_id.bucket': 1 } });

    const rows = await col.aggregate(pipeline, { ...ctxOpts(), allowDiskUse: true }).toArray();

    const timeseries = rows.map((row) => {
      const bucket: { bucket: Date; value: number; labels?: Record<string, string> } = {
        bucket: row._id.bucket instanceof Date ? row._id.bucket : new Date(row._id.bucket),
        value: Number(row.agg_value),
      };

      if (grouped) {
        const labels: Record<string, string> = {};
        (params.groupBy ?? []).forEach((key, i) => {
          labels[key] = String(row._id[`label_${i}`] ?? '');
        });
        attrRefs.forEach((ref, i) => {
          labels[metricAttrLabel(ref)] = String(row._id[`attr_${i}`] ?? '');
        });
        bucket.labels = labels;
      }

      return bucket;
    });

    // Determine metricType
    let metricType: MetricType = params.metricType ?? 'gauge';
    if (!params.metricType) {
      const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
      const sample = await col.findOne(
        { metric_name: params.metricName, project_id: { $in: pids } },
        { ...ctxOpts(), projection: { metric_type: 1, _id: 0 } },
      );
      if (sample?.metric_type) {
        metricType = sample.metric_type as MetricType;
      }
    }

    return {
      metricName: params.metricName,
      metricType,
      timeseries,
      executionTimeMs: Date.now() - start,
    };
  }

  /**
   * hist_last / hist_sum over histogram_data (explicit buckets). Points are
   * sorted by time; hist_last keeps the $last per bucket and group. hist_sum
   * unwinds bucket_counts with their index and sums per (group, bounds,
   * index): a merge class is the points with identical explicit_bounds (same
   * length is not enough). It rebuilds the arrays in index order, then keeps
   * the class of the latest point (the pick), whose bounds it carries.
   */
  private async aggregateMetricHistograms(
    params: MetricAggregateParams,
    start: number,
    col: Collection,
    filter: Document,
    groupId: Document,
    grouped: boolean,
    attrRefs: MetricAttrRef[],
  ): Promise<MetricAggregateResult> {
    const counts = '$histogram_data.bucket_counts';
    const bounds = '$histogram_data.explicit_bounds';
    const gridField = '$histogram_data.grid';
    // A point stored on a canonical grid: a non-empty string id.
    const isGrid: Document = {
      $and: [{ $eq: [{ $type: gridField }, 'string'] }, { $ne: [gridField, ''] }],
    };
    // $cond keeps $size away from non-arrays (it raises on them).
    const valid: Document = {
      $expr: {
        $cond: [
          { $not: [{ $isArray: counts }] },
          false,
          {
            $cond: [
              isGrid,
              { $gt: [{ $size: counts }, 0] },
              {
                $cond: [
                  { $isArray: bounds },
                  { $eq: [{ $size: counts }, { $add: [{ $size: bounds }, 1] }] },
                  false,
                ],
              },
            ],
          },
        ],
      },
    };
    // Merge class parts: grid points carry their id and bounds [], the
    // others no id and their explicit bounds; h_len splits grid classes by
    // counts length.
    const gridOf = { $cond: [isGrid, gridField, null] };
    const boundsOf = { $cond: [isGrid, [], bounds] };
    const sumOf = { $ifNull: ['$histogram_data.sum', 0] };
    const countOf = { $ifNull: ['$histogram_data.count', 0] };
    // Group keys (bucket, label_i, attr_i) carried over from a previous $group.
    const carried = (extra: Record<string, string> = {}): Document => ({
      ...Object.fromEntries(Object.keys(groupId).map((k) => [k, `$_id.${k}`])),
      ...extra,
    });

    const pipeline: Document[] = [{ $match: { $and: [filter, valid] } }, { $sort: { time: 1 } }];
    if (params.aggregation === 'hist_last') {
      pipeline.push({
        $group: {
          _id: groupId,
          h: { $last: { bounds: boundsOf, grid: gridOf, counts, sum: sumOf, count: countOf } },
        },
      });
    } else {
      pipeline.push(
        // The merge class is (grid id, bounds, counts length): only points
        // with identical explicit_bounds, or the same grid and length, are
        // added together.
        { $addFields: { h_grid: gridOf, h_bounds: boundsOf, h_len: { $size: counts } } },
        { $unwind: { path: counts, includeArrayIndex: 'h_idx' } },
        {
          $group: {
            _id: { ...groupId, h_grid: '$h_grid', h_bounds: '$h_bounds', h_len: '$h_len', h_idx: '$h_idx' },
            v: { $sum: counts },
            // One element per point carries its sum and count.
            sum: { $sum: { $cond: [{ $eq: ['$h_idx', 0] }, sumOf, 0] } },
            count: { $sum: { $cond: [{ $eq: ['$h_idx', 0] }, countOf, 0] } },
            last_t: { $max: '$time' },
          },
        },
        { $sort: { '_id.h_idx': 1 } },
        {
          $group: {
            _id: carried({ h_grid: '$_id.h_grid', h_bounds: '$_id.h_bounds', h_len: '$_id.h_len' }),
            counts: { $push: '$v' },
            sum: { $sum: '$sum' },
            count: { $sum: '$count' },
            last_t: { $max: '$last_t' },
            bounds: { $first: '$_id.h_bounds' },
            grid: { $first: '$_id.h_grid' },
          },
        },
        { $sort: { last_t: 1 } },
        {
          $group: {
            _id: carried(),
            h: { $last: { bounds: '$bounds', grid: '$grid', counts: '$counts', sum: '$sum', count: '$count' } },
          },
        },
      );
    }
    pipeline.push({ $sort: { '_id.bucket': 1 } });

    const rows = await col.aggregate(pipeline, { ...ctxOpts(), allowDiskUse: true }).toArray();
    const timeseries = rows.map((row) => {
      const histogram: MetricHistogramValue = {
        bounds: (row.h.bounds as unknown[]).map(toNumber),
        counts: (row.h.counts as unknown[]).map(toNumber),
        sum: toNumber(row.h.sum),
        count: toNumber(row.h.count),
      };
      if (typeof row.h.grid === 'string' && row.h.grid !== '') histogram.grid = row.h.grid;
      const bucket: MetricTimeBucket = {
        bucket: row._id.bucket instanceof Date ? row._id.bucket : new Date(row._id.bucket),
        value: histogram.count,
        histogram,
      };
      if (grouped) {
        const labels: Record<string, string> = {};
        (params.groupBy ?? []).forEach((key, i) => {
          labels[key] = String(row._id[`label_${i}`] ?? '');
        });
        attrRefs.forEach((ref, i) => {
          labels[metricAttrLabel(ref)] = String(row._id[`attr_${i}`] ?? '');
        });
        bucket.labels = labels;
      }
      return bucket;
    });

    return {
      metricName: params.metricName,
      metricType: params.metricType ?? 'histogram',
      timeseries,
      executionTimeMs: Date.now() - start,
    };
  }

  async getMetricNames(params: MetricNamesParams): Promise<MetricNamesResult> {
    const start = Date.now();
    const db = this.getDb();
    const col = db.collection('metrics');
    const limit = params.limit ?? 1000;

    const filter = this.buildMetricNamesFilter(params);

    const pipeline: Document[] = [
      { $match: filter },
      { $group: { _id: { name: '$metric_name', type: '$metric_type' } } },
      { $sort: { '_id.name': 1 } },
      { $limit: limit },
      { $project: { name: '$_id.name', type: '$_id.type', _id: 0 } },
    ];

    const rows = await col.aggregate(pipeline, { ...ctxOpts() }).toArray();

    return {
      names: rows.map((row) => ({
        name: String(row.name),
        type: String(row.type) as MetricType,
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  async getMetricLabelKeys(params: MetricLabelParams): Promise<MetricLabelResult> {
    const start = Date.now();
    const db = this.getDb();
    const col = db.collection('metrics');
    const limit = params.limit ?? 100;

    const filter = this.buildMetricLabelFilter(params);

    const pipeline: Document[] = [
      { $match: filter },
      {
        $project: {
          keys: {
            $let: {
              vars: { o: params.scope === 'resource' ? '$resource_attributes' : '$attributes' },
              in: { $cond: [{ $eq: [{ $type: '$$o' }, 'object'] }, { $objectToArray: '$$o' }, []] },
            },
          },
        },
      },
      { $unwind: '$keys' },
      { $group: { _id: '$keys.k' } },
      { $sort: { _id: 1 } },
      { $limit: limit },
    ];

    const rows = await col.aggregate(pipeline, { ...ctxOpts() }).toArray();

    return {
      keys: rows.map((r) => String(r._id)),
      executionTimeMs: Date.now() - start,
    };
  }

  async getMetricLabelValues(params: MetricLabelParams, labelKey: string): Promise<MetricLabelResult> {
    const start = Date.now();
    const db = this.getDb();
    const col = db.collection('metrics');
    const limit = params.limit ?? 100;

    const filter = this.buildMetricLabelFilter(params);

    const pipeline: Document[] = [
      { $match: filter },
      {
        $group: {
          _id: metricAttrTextExpr({ scope: params.scope ?? 'metric', key: labelKey }),
        },
      },
      { $match: { _id: { $nin: [null, ''] } } },
      { $sort: { _id: 1 } },
      { $limit: limit },
    ];

    const rows = await col.aggregate(pipeline, { ...ctxOpts() }).toArray();

    return {
      values: rows.map((r) => String(r._id)),
      executionTimeMs: Date.now() - start,
    };
  }

  async deleteMetricsByTimeRange(params: DeleteMetricsByTimeRangeParams): Promise<DeleteResult> {
    const start = Date.now();
    const db = this.getDb();
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];

    const filter: Document = {
      project_id: { $in: pids },
      time: inRange(params.from, params.to),
    };

    if (params.metricName) {
      const names = Array.isArray(params.metricName) ? params.metricName : [params.metricName];
      filter.metric_name = { $in: names };
    }
    if (params.serviceName) {
      const svc = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      filter.service_name = { $in: svc };
    }

    // When filtering by metric/service, only the matching metrics' exemplars must
    // be removed. Exemplars carry no metric_name/service_name, only metric_id, so
    // collect the matching metric ids before deleting the metrics.
    const filtered = params.metricName !== undefined || params.serviceName !== undefined;
    let exemplarFilter: Document;
    if (filtered) {
      const matched = await db
        .collection('metrics')
        .find(filter, { projection: { id: 1 }, ...ctxOpts() })
        .toArray();
      const ids = matched.map((m) => m.id);
      exemplarFilter = { metric_id: { $in: ids } };
    } else {
      exemplarFilter = {
        project_id: { $in: pids },
        time: inRange(params.from, params.to),
      };
    }

    // Delete metrics
    const result = await db.collection('metrics').deleteMany(filter, { ...ctxOpts() });

    // Delete the corresponding exemplars (scoped to the matching metrics when filtered).
    if (!filtered || (exemplarFilter.metric_id as { $in: unknown[] }).$in.length > 0) {
      await db.collection('metric_exemplars').deleteMany(exemplarFilter, { ...ctxOpts() });
    }

    return { deleted: result.deletedCount, executionTimeMs: Date.now() - start };
  }

  async getMetricSources(params: MetricSourcesParams): Promise<MetricSourcesResult> {
    const start = Date.now();
    const db = this.getDb();
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const limit = params.limit ?? 500;
    const coKeys = params.coKeys ?? [];

    const match: Document = {
      project_id: pids.length === 1 ? pids[0] : { $in: pids },
      time: { $gte: params.from, $lte: params.to },
    };
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      match.organization_id = oids.length === 1 ? oids[0] : { $in: oids };
    }
    const names = metricPrefixClause(params.includeMetricPrefixes, params.excludeMetricPrefixes);
    if (names) match.metric_name = names;

    const projection: Document = {
      _id: 0,
      src: metricAttrTextExpr({ scope: 'resource', key: params.key }),
      project_id: 1,
      time: 1,
      metric_name: 1,
    };
    const group: Document = {
      _id: '$src',
      projects: { $addToSet: '$project_id' },
      last_seen: { $max: '$time' },
      names: { $addToSet: '$metric_name' },
      points: { $sum: 1 },
    };
    coKeys.forEach((key, i) => {
      projection[`co_${i}`] = metricAttrTextExpr({ scope: 'resource', key });
      group[`co_${i}`] = { $addToSet: `$co_${i}` };
    });

    const pipeline: Document[] = [
      { $match: match },
      { $project: projection },
      { $match: { src: { $nin: [null, ''] } } },
      { $group: group },
      { $sort: { _id: 1 } },
      { $limit: limit },
      { $addFields: { names: { $size: '$names' } } },
    ];

    const rows = await db.collection('metrics').aggregate(pipeline, { ...ctxOpts(), allowDiskUse: true }).toArray();

    const texts = (values: unknown): string[] =>
      (Array.isArray(values) ? values : [])
        .filter((v): v is string => typeof v === 'string' && v !== '')
        .sort(compareByteOrder);

    return {
      sources: rows.map((row) => ({
        value: String(row._id),
        projectIds: texts(row.projects),
        lastSeen: row.last_seen instanceof Date ? row.last_seen : new Date(row.last_seen),
        metricCount: Number(row.names),
        pointCount: Number(row.points),
        co: Object.fromEntries(coKeys.map((key, i) => [key, texts(row[`co_${i}`]).slice(0, 20)])),
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  async getMetricSourceSeries(params: MetricSourceSeriesParams): Promise<MetricSourceSeriesResult> {
    const start = Date.now();
    const db = this.getDb();
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const match: Document = {
      project_id: pids.length === 1 ? pids[0] : { $in: pids },
      time: { $gte: params.from, $lte: params.to },
    };
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      match.organization_id = oids.length === 1 ? oids[0] : { $in: oids };
    }
    const keys = [...new Set(params.keys)];
    const values = Object.fromEntries(
      keys.map((key, i): [string, Document] => [`v_${i}`, { $ifNull: [metricAttrTextExpr({ scope: 'resource', key }), ''] }]),
    );
    const rows = await db
      .collection('metrics')
      .aggregate(
        [
          { $match: match },
          {
            $group: {
              _id: { project_id: '$project_id', metric_name: '$metric_name', ...values },
              first_seen: { $min: '$time' },
              last_seen: { $max: '$time' },
            },
          },
          { $match: { $or: keys.map((_, i) => ({ [`_id.v_${i}`]: { $ne: '' } })) } },
        ],
        { ...ctxOpts(), allowDiskUse: true },
      )
      .toArray();
    return {
      series: rows.map((row) => ({
        projectId: String(row._id.project_id),
        metricName: String(row._id.metric_name),
        values: Object.fromEntries(keys.map((key, i) => [key, String(row._id[`v_${i}`])])),
        firstSeen: new Date(row.first_seen),
        lastSeen: new Date(row.last_seen),
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  async getMetricsOverview(params: MetricsOverviewParams): Promise<MetricsOverviewResult> {
    const start = Date.now();
    const db = this.getDb();
    const projectIds = Array.isArray(params.projectId) ? params.projectId : [params.projectId];

    const match: Record<string, unknown> = {
      project_id: { $in: projectIds },
      time: { $gte: params.from, $lte: params.to },
    };
    if (params.serviceName) match.service_name = params.serviceName;

    const pipeline = [
      { $match: match },
      // $last is order-dependent, so sort by time first to make latest_value the
      // value at the most recent timestamp (otherwise it is arbitrary).
      { $sort: { time: 1 as const } },
      {
        $group: {
          _id: {
            metric_name: '$metric_name',
            metric_type: '$metric_type',
            service_name: '$service_name',
          },
          point_count: { $sum: 1 },
          avg_value: { $avg: '$value' },
          min_value: { $min: '$value' },
          max_value: { $max: '$value' },
          latest_value: { $last: '$value' },
        },
      },
      { $sort: { '_id.service_name': 1 as const, '_id.metric_name': 1 as const } },
    ];

    const cursor = db.collection('metrics').aggregate(pipeline, { ...ctxOpts(), allowDiskUse: true });
    const docs = await cursor.toArray();

    const serviceMap = new Map<string, MetricOverviewItem[]>();
    for (const doc of docs) {
      const serviceName = doc._id.service_name as string;
      const item: MetricOverviewItem = {
        metricName: doc._id.metric_name as string,
        metricType: (doc._id.metric_type as MetricType) || 'gauge',
        serviceName,
        latestValue: Number(doc.latest_value) ?? 0,
        avgValue: Number(doc.avg_value) ?? 0,
        minValue: Number(doc.min_value) ?? 0,
        maxValue: Number(doc.max_value) ?? 0,
        pointCount: Number(doc.point_count) ?? 0,
      };
      if (!serviceMap.has(serviceName)) serviceMap.set(serviceName, []);
      serviceMap.get(serviceName)!.push(item);
    }

    return {
      services: Array.from(serviceMap.entries()).map(([serviceName, metrics]) => ({
        serviceName,
        metrics,
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  // =========================================================================
  // Private helpers
  // =========================================================================

  private getDb(): Db {
    if (this.options?.db) return this.options.db;
    if (!this.mongoClient) {
      throw new Error('Not connected. Call connect() first.');
    }
    return this.mongoClient.db(this.options.dbName ?? this.config.database);
  }

  private volume: MongoLogVolume | null = null;

  /** The hand-kept log volume aggregate (see log-volume.ts). */
  private logVolume(): MongoLogVolume {
    this.volume ??= new MongoLogVolume(this.getDb(), () => this.logsCol(), this.tableName, () => ({ ...ctxOpts(), ...this.analyticsOpts() }));
    return this.volume;
  }

  /** The volume before-insert check; an Error (the batch is then reported failed, nothing written) when it cannot run. */
  private async beforeVolumeInsert(logs: LogRecord[]): Promise<WriteToken | null | Error> {
    try {
      return await this.logVolume().beforeInsert(logs);
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  /** The volume after-insert check; a failure never changes the insert result (the pending marks expire and get rebuilt). */
  private async afterVolumeInsert(logs: LogRecord[], token: WriteToken | null): Promise<void> {
    try {
      await this.logVolume().afterInsert(logs, token);
    } catch (err) {
      console.warn('[MongoDB] log volume after-insert check failed; the pending marks expire and are rebuilt:', err);
    }
  }

  private totals: MongoSpanTotals | null = null;

  /** The hand-kept hourly span totals (see span-totals.ts). */
  private spanTotals(): MongoSpanTotals {
    this.totals ??= new MongoSpanTotals(this.getDb(), () => this.spansCol(), () => ({ ...ctxOpts(), ...this.analyticsOpts() }));
    return this.totals;
  }

  private tracesPerHour: MongoTraceTotals | null = null;

  /** The hand-kept hourly trace totals (see trace-totals.ts). */
  private traceTotals(): MongoTraceTotals {
    this.tracesPerHour ??= new MongoTraceTotals(this.getDb(), () => this.tracesCol(), () => ({ ...ctxOpts(), ...this.analyticsOpts() }));
    return this.tracesPerHour;
  }

  /** readSpans for the trace summaries: `read` gets the hours it can take from the totals, or null to read the traces. */
  private async readTraces<T>(params: (TraceQueryParams & { bucketSeconds?: number }) | null, read: (split: TraceSplit | null) => Promise<T>): Promise<T> {
    let split: TraceSplit | null = null;
    try {
      if (params && this.usesTotals && (await this.canBuildTotals())) split = await this.traceTotals().split(params, this.options.traceTotalsMinTraces);
    } catch (err) {
      console.warn('[MongoDB] the state of the trace totals cannot be read; reading the traces instead:', err);
    }
    if (split) {
      try {
        const result = await read(split);
        // A reset in the middle may have dropped the totals, which then read as nothing.
        if (await this.traceTotals().stillValid(split.epoch)) return result;
      } catch (err) {
        if (err instanceof QueryTimeoutError || asQueryTimeout(err, 0, 'mongodb')) throw err;
        console.warn('[MongoDB] reading the trace totals failed; reading the traces instead:', err);
      }
    }
    return read(null);
  }

  private runSplit(pipeline: Document[]): Promise<Document[]> {
    return this.traceTotals().totals().aggregate(pipeline, { ...ctxOpts(), ...this.timedOpts(), allowDiskUse: true }).toArray();
  }

  private get usesTotals(): boolean {
    return this.options.spanTotals !== false;
  }

  /** The totals are built with $dateTrunc, which needs MongoDB 5.0. An unknown version is tried. */
  private async canBuildTotals(): Promise<boolean> {
    await this.percentileStrategy();
    return this.serverMajor === undefined || this.serverMajor === -1 || this.serverMajor >= 5;
  }

  /**
   * Switched off, nothing is marked or built, and what there is goes: the
   * writes of meanwhile left no marks, so it could not be trusted once the
   * switch is back on.
   */
  async refreshSpanTotals(): Promise<boolean> {
    if (!this.usesTotals) {
      await this.spanTotals().reset();
      await this.traceTotals().reset();
      return true;
    }
    if (!this.timeIndexReady) void this.swapTimeIndex().catch(() => undefined);
    if (!(await this.canBuildTotals())) return true;
    // One that fails does not keep the other from its turn.
    let spans = false;
    let traces = false;
    try {
      spans = await this.spanTotals().refresh();
    } finally {
      traces = await this.traceTotals().refresh();
    }
    return spans && traces;
  }

  private timeIndexReady = false;
  private timeIndexSwap: Promise<void> | null = null;

  /**
   * Creates the project and time index with the span id and drops its
   * predecessor `idx_span_time`. On a large collection the build outlives the
   * client, which gives up after 30 s while the server goes on: only an answer
   * of the server that the index is there lets the old one go. Until then this
   * is tried again by every refresh, and reads use the old index.
   */
  private swapTimeIndex(): Promise<void> {
    this.timeIndexSwap ??= (async () => {
      try {
        const spans = this.spansCol();
        await spans.createIndex({ project_id: 1, time: -1, span_id: 1 }, { name: SPAN_TIME_INDEX });
        if (await this.hasOldTimeIndex()) await spans.dropIndex('idx_span_time');
        this.timeIndexReady = true;
      } finally {
        this.timeIndexSwap = null;
      }
    })();
    return this.timeIndexSwap;
  }

  private async hasOldTimeIndex(): Promise<boolean> {
    return (await this.spansCol().indexes()).some((i) => i.name === 'idx_span_time');
  }

  /**
   * A version without totals creates `idx_span_time` at every start. With
   * totals already there it ran after they were begun, and what it wrote and
   * deleted left no marks: they are built again from nothing.
   */
  private async distrustOldTotals(): Promise<void> {
    if (this.usesTotals && !(await this.hasOldTimeIndex())) return;
    await this.spanTotals().reset();
    await this.traceTotals().reset();
  }

  async refreshLogVolume(): Promise<void> {
    await this.logVolume().refresh();
  }

  /** Explicit projects of a volume-only filter, or null when the aggregate cannot answer it. */
  private volumeProjects(filter: LogFilterParams): string[] | null {
    if (filter.projectId === GLOBAL_SCOPE || !isVolumeOnlyFilter(filter)) return null;
    return [...new Set(Array.isArray(filter.projectId) ? filter.projectId : [filter.projectId])];
  }

  private logsCol(): Collection<Document> {
    return this.getDb().collection(this.tableName);
  }

  private spansCol(): Collection<Document> {
    return this.getDb().collection('spans');
  }

  private tracesCol(): Collection<Document> {
    return this.getDb().collection('traces');
  }

  private async ensureLogsCollection(db: Db): Promise<void> {
    const existing = await db.listCollections({ name: this.tableName }).toArray();
    if (existing.length > 0) return;

    if (this.useTimeSeries) {
      try {
        await db.createCollection(this.tableName, {
          timeseries: {
            timeField: 'time',
            metaField: 'project_id',
            granularity: 'seconds',
          },
        });
        return;
      } catch {
        // Time-series creation failed - fallback to regular collection
        this.useTimeSeries = false;
      }
    }

    await db.createCollection(this.tableName);
  }

  private async ensureCollection(db: Db, name: string): Promise<void> {
    const existing = await db.listCollections({ name }).toArray();
    if (existing.length === 0) {
      await db.createCollection(name);
    }
  }

  private async createLogsIndexes(db: Db): Promise<void> {
    const col = db.collection(this.tableName);

    await safeCreateIndex(col, { project_id: 1, time: -1 }, 'idx_project_time');
    await safeCreateIndex(col, { id: 1, project_id: 1 }, 'idx_id_project');
    await safeCreateIndex(col, { trace_id: 1, project_id: 1 }, 'idx_trace_project', { sparse: true });
    await safeCreateIndex(col, { span_id: 1, project_id: 1 }, 'idx_span_project', { sparse: true });

    // Compound indexes for filtered queries
    await safeCreateIndex(col, { project_id: 1, service: 1, time: -1 }, 'idx_project_service_time');
    await safeCreateIndex(col, { project_id: 1, level: 1, time: -1 }, 'idx_project_level_time');
    await safeCreateIndex(col, { project_id: 1, service: 1, level: 1, time: -1 }, 'idx_project_service_level_time');
    // hostname is stored in metadata.hostname (nested), not top-level - index accordingly.
    // The top-level `hostname` field is always null (ingestion puts it in metadata).
    await safeCreateIndex(col, { 'metadata.hostname': 1, project_id: 1, time: -1 }, 'idx_project_metadata_hostname_time', { sparse: true });

    // Text index for $text search (not supported on time-series timeField/metaField)
    if (!this.useTimeSeries) {
      await safeCreateIndex(col, { message: 'text' }, 'idx_message_text');
    }
  }

  private async createSpansIndexes(db: Db): Promise<void> {
    const col = db.collection('spans');
    await safeCreateIndex(col, { project_id: 1, trace_id: 1, start_time: 1 }, 'idx_span_trace');
    await this.swapTimeIndex().catch(() => undefined);
    // The nightly retention deletes by time alone.
    await safeCreateIndex(col, { time: 1 }, 'idx_span_retention');
    await safeCreateIndex(col, { span_id: 1, project_id: 1 }, 'idx_span_id');
    await safeCreateIndex(col, { parent_span_id: 1, trace_id: 1 }, 'idx_span_parent', { sparse: true });

    // Compound indexes for filtered span queries
    await safeCreateIndex(col, { project_id: 1, service_name: 1, time: -1 }, 'idx_span_service_time');
    await safeCreateIndex(col, { project_id: 1, service_name: 1, status_code: 1, time: -1 }, 'idx_span_service_status_time');
    // Serves duration-sorted top-K reads (digest slowest spans)
    await safeCreateIndex(col, { project_id: 1, duration_ms: -1 }, 'idx_span_project_duration');
    // Serves trace operation matches and operation-filtered latency histograms
    // (built on the next start; `spans` is a normal collection)
    await safeCreateIndex(col, { project_id: 1, operation_name: 1, time: -1 }, 'idx_span_operation_time');
    // Equality on a span attribute (attribute-tokens.ts). Not awaited on a
    // collection with data: the build does not stop the writes, and searches
    // read the range as before until it is there.
    const building = safeCreateIndex(col, ATTRIBUTE_TOKENS_INDEX, ATTRIBUTE_TOKENS_INDEX_NAME);
    if ((await col.findOne({}, { projection: { _id: 1 } })) === null) await building;
  }

  private async createTracesIndexes(db: Db): Promise<void> {
    const col = db.collection('traces');
    await safeCreateIndex(col, { trace_id: 1, project_id: 1 }, 'idx_trace_key', { unique: true });
    await safeCreateIndex(col, { project_id: 1, start_time: -1 }, 'idx_trace_time');
    await safeCreateIndex(col, { end_time: 1 }, 'idx_trace_retention');

    // Compound indexes for filtered trace queries
    await safeCreateIndex(col, { project_id: 1, error: 1, start_time: -1 }, 'idx_trace_error_time');
    await safeCreateIndex(col, { project_id: 1, duration_ms: -1, start_time: -1 }, 'idx_trace_duration_time');
  }

  private async createMetricsIndexes(db: Db): Promise<void> {
    const metricsCol = db.collection('metrics');
    await safeCreateIndex(metricsCol, { project_id: 1, metric_name: 1, time: -1 }, 'idx_metric_name_time');
    await safeCreateIndex(metricsCol, { project_id: 1, time: -1 }, 'idx_metric_time');
    await safeCreateIndex(metricsCol, { id: 1 }, 'idx_metric_id');

    // Compound index for metric queries with service filter
    await safeCreateIndex(metricsCol, { project_id: 1, metric_name: 1, service_name: 1, time: -1 }, 'idx_metric_name_service_time');

    const exemplarCol = db.collection('metric_exemplars');
    await safeCreateIndex(exemplarCol, { metric_id: 1 }, 'idx_exemplar_metric');
    await safeCreateIndex(exemplarCol, { project_id: 1, time: -1 }, 'idx_exemplar_time');
  }

  private buildMetricFilter(params: MetricQueryParams): Document {
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const filter: Document = {
      project_id: pids.length === 1 ? pids[0] : { $in: pids },
    };

    const timeFilter: Document = {};
    timeFilter[params.fromExclusive ? '$gt' : '$gte'] = params.from;
    timeFilter[params.toExclusive ? '$lt' : '$lte'] = params.to;
    filter.time = timeFilter;

    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      filter.organization_id = oids.length === 1 ? oids[0] : { $in: oids };
    }
    if (params.metricName) {
      const names = Array.isArray(params.metricName) ? params.metricName : [params.metricName];
      filter.metric_name = names.length === 1 ? names[0] : { $in: names };
    }
    if (params.metricType) {
      const types = Array.isArray(params.metricType) ? params.metricType : [params.metricType];
      filter.metric_type = types.length === 1 ? types[0] : { $in: types };
    }
    if (params.serviceName) {
      const svc = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      filter.service_name = svc.length === 1 ? svc[0] : { $in: svc };
    }

    // Attribute label filtering
    if (params.attributes) {
      addMetricLabelFilters(filter, params.attributes);
    }

    return filter;
  }

  private buildMetricAggFilter(params: MetricAggregateParams): Document {
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const filter: Document = {
      project_id: pids.length === 1 ? pids[0] : { $in: pids },
      metric_name: params.metricName,
      time: { $gte: params.from, $lte: params.to },
    };

    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      filter.organization_id = oids.length === 1 ? oids[0] : { $in: oids };
    }
    if (params.metricType) {
      filter.metric_type = params.metricType;
    }
    if (params.serviceName) {
      const svc = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      filter.service_name = svc.length === 1 ? svc[0] : { $in: svc };
    }
    if (params.attributes) {
      addMetricLabelFilters(filter, params.attributes);
    }
    addMetricAttrFilters(filter, params.filters);

    return filter;
  }

  private buildMetricNamesFilter(params: MetricNamesParams): Document {
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const filter: Document = {
      project_id: pids.length === 1 ? pids[0] : { $in: pids },
    };

    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      filter.organization_id = oids.length === 1 ? oids[0] : { $in: oids };
    }
    if (params.metricType) {
      const types = Array.isArray(params.metricType) ? params.metricType : [params.metricType];
      filter.metric_type = types.length === 1 ? types[0] : { $in: types };
    }
    if (params.from) {
      filter.time = { ...filter.time, $gte: params.from };
    }
    if (params.to) {
      filter.time = { ...filter.time, $lte: params.to };
    }
    addMetricAttrFilters(filter, params.filters);

    return filter;
  }

  private buildMetricLabelFilter(params: MetricLabelParams): Document {
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const filter: Document = {
      project_id: pids.length === 1 ? pids[0] : { $in: pids },
    };
    // An empty metric name means every metric.
    if (params.metricName !== '') {
      filter.metric_name = params.metricName;
    }

    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      filter.organization_id = oids.length === 1 ? oids[0] : { $in: oids };
    }
    if (params.from) {
      filter.time = { ...filter.time, $gte: params.from };
    }
    if (params.to) {
      filter.time = { ...filter.time, $lte: params.to };
    }

    return filter;
  }
}

// =============================================================================
// Metric labels
// =============================================================================
// Metric attributes are stored as sent: flat keys that often contain dots
// (`http.request.method`, the OTel norm). A label is that literal key, as
// on TimescaleDB (`attributes->>key`) and ClickHouse (`JSONExtractString`).
// Dot notation would read a nested path instead, so dotted keys go through
// `$getField`.

/** The value of the literal label key (null when absent). */
export function metricLabelExpr(key: string): Document {
  return { $getField: { field: { $literal: key }, input: '$attributes' } };
}

/**
 * Adds label equality filters: a plain key as a native clause (indexes stay
 * usable), a dotted or `$` key as one `$expr` over the literal key.
 */
export function addMetricLabelFilters(filter: Document, attributes: Record<string, string>): void {
  const exprs: Document[] = [];
  for (const [key, val] of Object.entries(attributes)) {
    if (key !== '' && !key.includes('.') && !key.startsWith('$')) {
      filter[`attributes.${key}`] = val;
    } else {
      exprs.push({ $expr: { $eq: [metricLabelExpr(key), { $literal: val }] } });
    }
  }
  if (exprs.length > 0) filter.$and = [...((filter.$and as Document[] | undefined) ?? []), ...exprs];
}

// =============================================================================
// Metric attribute refs and filters (1.8)
// =============================================================================
// A ref reads one literal key (dots included) of `attributes` (metric scope)
// or `resource_attributes` (resource scope). The value is missing when the
// key is absent or the map is not an object. Comparisons use the text form
// (strings as they are, numbers and booleans as JSON scalars, anything else
// none); gte/lt convert that text to a number (strings that do not parse,
// booleans, null, objects and arrays never match).

const NUMBER_TYPES = ['int', 'long', 'double', 'decimal'];

/** Plain decimal numbers only: `$convert` alone would also accept "Infinity" or "NaN". */
const NUMERIC_TEXT_RE = /^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$/;

/** The raw value of `ref` (missing when the key is absent). */
export function metricAttrValueExpr(ref: MetricAttrRef): Document {
  const root = ref.scope === 'resource' ? '$resource_attributes' : '$attributes';
  return {
    $let: {
      vars: { o: root },
      in: {
        $cond: [
          { $eq: [{ $type: '$$o' }, 'object'] },
          { $getField: { field: { $literal: ref.key }, input: '$$o' } },
          '$$REMOVE',
        ],
      },
    },
  };
}

/** The text form of `ref` (null when missing or not a scalar). */
export function metricAttrTextExpr(ref: MetricAttrRef): Document {
  return scalarTextExpr(metricAttrValueExpr(ref));
}

/** The numeric value of `ref` (null when missing or not numeric). */
export function metricAttrNumberExpr(ref: MetricAttrRef): Document {
  return {
    $let: {
      vars: { v: metricAttrValueExpr(ref) },
      in: {
        $switch: {
          branches: [
            { case: { $in: [{ $type: '$$v' }, NUMBER_TYPES] }, then: { $toDouble: '$$v' } },
            {
              case: { $eq: [{ $type: '$$v' }, 'string'] },
              then: {
                $cond: [
                  { $regexMatch: { input: '$$v', regex: NUMERIC_TEXT_RE.source } },
                  { $convert: { input: '$$v', to: 'double', onError: null, onNull: null } },
                  null,
                ],
              },
            },
          ],
          default: null,
        },
      },
    },
  };
}

const NEVER: Document = { $expr: { $literal: false } };

/** One `$match` clause for a metric attribute filter. */
export function metricAttrFilterClause(filter: MetricAttrFilter): Document {
  const values = filter.values ?? [];
  const text = () => metricAttrTextExpr(filter);
  switch (filter.op) {
    case 'eq':
      return values.length > 0 ? { $expr: { $eq: [text(), { $literal: values[0] }] } } : NEVER;
    case 'neq':
      return values.length > 0 ? { $expr: { $ne: [text(), { $literal: values[0] }] } } : {};
    case 'in':
      return { $expr: { $in: [text(), { $literal: values }] } };
    case 'nin':
      return { $expr: { $not: [{ $in: [text(), { $literal: values }] }] } };
    // A JSON null counts as a missing key.
    case 'exists':
      return { $expr: { $not: [{ $in: [{ $type: metricAttrValueExpr(filter) }, ['missing', 'null']] }] } };
    case 'notExists':
      return { $expr: { $in: [{ $type: metricAttrValueExpr(filter) }, ['missing', 'null']] } };
    case 'gte':
    case 'lt': {
      const raw = values[0];
      const threshold = raw !== undefined && NUMERIC_TEXT_RE.test(raw) ? Number(raw) : NaN;
      if (!Number.isFinite(threshold)) return NEVER;
      return {
        $expr: {
          $let: {
            vars: { n: metricAttrNumberExpr(filter) },
            in: { $and: [{ $ne: ['$$n', null] }, { [filter.op === 'gte' ? '$gte' : '$lt']: ['$$n', threshold] }] },
          },
        },
      };
    }
    default:
      throw new Error(`Unsupported metric attribute filter op: ${String((filter as MetricAttrFilter).op)}`);
  }
}

/** ANDs the attribute filters into `filter`. */
export function addMetricAttrFilters(filter: Document, filters: MetricAttrFilter[] | undefined): void {
  const clauses = (filters ?? []).map(metricAttrFilterClause).filter((c) => Object.keys(c).length > 0);
  if (clauses.length > 0) filter.$and = [...((filter.$and as Document[] | undefined) ?? []), ...clauses];
}

/** A `metric_name` clause for prefix include/exclude lists (undefined when neither applies). */
function metricPrefixClause(include: string[] | undefined, exclude: string[] | undefined): Document | undefined {
  const re = (p: string) => new RegExp(`^${escapeRegex(p)}`);
  const clause: Document = {};
  if (include && include.length > 0) clause.$in = include.map(re);
  if (exclude && exclude.length > 0) clause.$nin = exclude.map(re);
  return Object.keys(clause).length > 0 ? clause : undefined;
}

// =============================================================================
// Document mappers (module-level pure functions)
// =============================================================================

function toMongoLogDoc(log: LogRecord, id: string): Document {
  return {
    id,
    time: log.time,
    project_id: log.projectId,
    organization_id: log.organizationId ?? null,
    service: log.service,
    level: log.level,
    message: log.message,
    metadata: log.metadata ?? null,
    trace_id: log.traceId ?? null,
    span_id: log.spanId ?? null,
    session_id: log.sessionId ?? null,
    hostname: log.hostname ?? null,
  };
}

function toMongoSpanDoc(span: SpanRecord): Document {
  return {
    time: span.time,
    span_id: span.spanId,
    trace_id: span.traceId,
    parent_span_id: span.parentSpanId ?? null,
    organization_id: span.organizationId ?? null,
    project_id: span.projectId,
    service_name: span.serviceName,
    operation_name: span.operationName,
    start_time: span.startTime,
    end_time: span.endTime,
    duration_ms: span.durationMs,
    kind: span.kind ?? null,
    status_code: span.statusCode ?? null,
    status_message: span.statusMessage ?? null,
    attributes: span.attributes ?? null,
    [ATTRIBUTE_TOKENS_FIELD]: attributeTokens(span.attributes, span.time),
    events: span.events ?? null,
    links: span.links ?? null,
    resource_attributes: span.resourceAttributes ?? null,
    scope_name: span.scopeName ?? null,
    scope_version: span.scopeVersion ?? null,
    sample_weight: span.sampleWeight ?? null,
    ...(spanDurationUs(span) !== undefined ? { duration_us: spanDurationUs(span) } : {}),
  };
}

function mapDocToStoredLogRecord(doc: Document): StoredLogRecord {
  return {
    id: String(doc.id),
    time: doc.time instanceof Date ? doc.time : new Date(doc.time),
    projectId: String(doc.project_id),
    organizationId: doc.organization_id ? String(doc.organization_id) : undefined,
    service: String(doc.service),
    level: String(doc.level) as LogLevel,
    message: String(doc.message),
    metadata: doc.metadata as Record<string, unknown> | undefined ?? undefined,
    traceId: doc.trace_id ? String(doc.trace_id) : undefined,
    spanId: doc.span_id ? String(doc.span_id) : undefined,
    sessionId: doc.session_id ? String(doc.session_id) : undefined,
    hostname: doc.hostname ? String(doc.hostname) : undefined,
  };
}

function mapDocToSpanRecord(doc: Document): SpanRecord {
  return {
    time: doc.time instanceof Date ? doc.time : new Date(doc.time),
    spanId: String(doc.span_id),
    traceId: String(doc.trace_id),
    parentSpanId: doc.parent_span_id ? String(doc.parent_span_id) : undefined,
    organizationId: doc.organization_id ? String(doc.organization_id) : undefined,
    projectId: String(doc.project_id),
    serviceName: String(doc.service_name),
    operationName: String(doc.operation_name),
    startTime: doc.start_time instanceof Date ? doc.start_time : new Date(doc.start_time),
    endTime: doc.end_time instanceof Date ? doc.end_time : new Date(doc.end_time),
    durationMs: readSpanDurationMs(doc.duration_ms, doc.duration_us),
    kind: doc.kind ? (String(doc.kind) as SpanKind) : undefined,
    statusCode: doc.status_code ? (String(doc.status_code) as SpanStatusCode) : undefined,
    statusMessage: doc.status_message ? String(doc.status_message) : undefined,
    attributes: doc.attributes as Record<string, unknown> | undefined ?? undefined,
    events: doc.events as Array<Record<string, unknown>> | undefined ?? undefined,
    links: doc.links as Array<Record<string, unknown>> | undefined ?? undefined,
    resourceAttributes: doc.resource_attributes as Record<string, unknown> | undefined ?? undefined,
    scopeName: doc.scope_name ? String(doc.scope_name) : undefined,
    scopeVersion: doc.scope_version ? String(doc.scope_version) : undefined,
    sampleWeight: Number(doc.sample_weight ?? 1),
  };
}

function mapDocToTraceRecord(doc: Document): TraceRecord {
  return {
    traceId: String(doc.trace_id),
    organizationId: doc.organization_id ? String(doc.organization_id) : undefined,
    projectId: String(doc.project_id),
    serviceName: String(doc.service_name),
    rootServiceName: doc.root_service_name ? String(doc.root_service_name) : undefined,
    rootOperationName: doc.root_operation_name ? String(doc.root_operation_name) : undefined,
    startTime: doc.start_time instanceof Date ? doc.start_time : new Date(doc.start_time),
    endTime: doc.end_time instanceof Date ? doc.end_time : new Date(doc.end_time),
    durationMs: Number(doc.duration_ms),
    spanCount: Number(doc.span_count),
    error: !!doc.error,
  };
}

function mapDocToStoredMetricRecord(doc: Document): StoredMetricRecord {
  return {
    id: String(doc.id),
    time: doc.time instanceof Date ? doc.time : new Date(doc.time),
    organizationId: doc.organization_id ? String(doc.organization_id) : '',
    projectId: String(doc.project_id),
    metricName: String(doc.metric_name),
    metricType: String(doc.metric_type) as MetricType,
    value: Number(doc.value),
    isMonotonic: doc.is_monotonic != null ? !!doc.is_monotonic : undefined,
    serviceName: String(doc.service_name),
    attributes: doc.attributes as Record<string, unknown> | undefined ?? undefined,
    resourceAttributes: doc.resource_attributes as Record<string, unknown> | undefined ?? undefined,
    histogramData: doc.histogram_data ?? undefined,
    hasExemplars: !!doc.has_exemplars,
  };
}

/** Over 180 levels in a document, or over 200 somewhere in the message, which is then refused as a whole. */
const TOO_NESTED = 15;
/** MongoDB errors about the content of one document, by code. Anything else may be the server. */
const REFUSED_DOC = new Set([
  2, // BadValue
  TOO_NESTED,
  22, // InvalidBSON
  121, // DocumentValidationFailure
  10334, // BSONObjectTooLarge
  17280, // KeyTooLong
]);
/**
 * Write concern errors of a primary that is stepping down or stopping: what it
 * wrote can be rolled back. After any other one (a timeout, or a concern the
 * replica set cannot meet, which would fail the same way every time) the
 * documents are on the primary and count as stored.
 */
const MAY_ROLL_BACK = new Set([91, 189, 10058, 10107, 11600, 11602, 13435, 13436]);
const MAX_DOC_BYTES = 16 * 1024 * 1024;

/**
 * Inserts documents and returns the ones that are not stored. Rejects when it
 * is not known which are: the server could not be reached, for instance.
 */
async function insertDocs(col: Collection<Document>, docs: Document[], durable: DurableOptions): Promise<UnstoredRow[]> {
  if (docs.length === 0) return [];
  try {
    await col.insertMany(docs, { ...ctxOpts(), ...durable, ordered: false });
    return [];
  } catch (err) {
    // The driver also wraps a message refused as a whole, without a word on the documents.
    const wholeTooNested = err instanceof MongoServerError && err.code === TOO_NESTED && !reportedErrors(err).length;
    if (err instanceof MongoBulkWriteError && !wholeTooNested) return unstoredDocs(err, docs.length);
    // The driver encodes every document before it sends the first, and the
    // server reads a whole message before it writes: nothing was written.
    // Clean the ones that can be, and leave out the ones that can never be sent.
    if (!wholeTooNested && !(err instanceof MongoInvalidArgumentError) && !BSON.BSONError.isBSONError(err)) throw err;
    const sendable: number[] = [];
    const refused: number[] = [];
    let cleaned = false;
    const ready = docs.map((doc, i) => {
      const states = Object.values(doc).map(inspectJson);
      const tooDeep = states.includes('too_deep');
      const fixed = !tooDeep && states.includes('unsafe') ? cleanJson(doc) : doc;
      if (fixed !== doc) cleaned = true;
      (!tooDeep && isSendable(fixed) ? sendable : refused).push(i);
      return fixed;
    });
    if (refused.length === 0 && !cleaned) throw err;
    const missing = await insertDocs(col, sendable.map((i) => ready[i]), durable);
    return [
      ...refused.map((index) => ({ index, refused: true })),
      ...missing.map((row) => ({ ...row, index: sendable[row.index] })),
    ].sort((x, y) => x.index - y.index);
  }
}

/** A document this large or this deep is likely to be the refused one. */
const SUSPECT_BYTES = 1024 * 1024;
function isSuspect(doc: Document): boolean {
  if (Object.values(doc).some((value) => inspectJson(value) === 'too_deep')) return true;
  return BSON.calculateObjectSize(doc) > SUSPECT_BYTES;
}

/**
 * insertDocs for the logs, a time-series collection: one log its bucket cannot
 * hold (from about 16 MB, or nested too deep) is reported, and every log after
 * it in the bucket with it. So only a log that is refused first, or alone, is
 * refused; the others are inserted again.
 */
async function insertLogDocs(col: Collection<Document>, docs: Document[], durable: DurableOptions): Promise<UnstoredRow[]> {
  const first = await insertDocs(col, docs, durable);
  let open = first.filter((row) => row.refused).map((row) => row.index);
  if (open.length < 2) return first;

  const unstored = first.filter((row) => !row.refused);
  let tries = 0;
  /** Inserts the logs at these positions and returns the ones reported as refused. */
  const again = async (positions: number[]): Promise<number[]> => {
    tries++;
    try {
      const rows = await insertDocs(col, positions.map((i) => docs[i]), durable);
      for (const row of rows) if (!row.refused) unstored.push({ index: positions[row.index], refused: false });
      return rows.filter((row) => row.refused).map((row) => positions[row.index]);
    } catch {
      // The rest of the batch is stored: these are reported one by one, not asked for again with it.
      unstored.push(...positions.map((index) => ({ index, refused: false })));
      return [];
    }
  };

  const suspects = open.filter((i) => isSuspect(docs[i]));
  open = open.filter((i) => !suspects.includes(i));
  while (open.length > 0 && tries < MAX_ROW_CHECKS) {
    const [guilty, ...after] = await again(open);
    if (guilty !== undefined) unstored.push({ index: guilty, refused: true });
    open = after;
  }
  while (suspects.length > 0 && tries < MAX_ROW_CHECKS) {
    for (const index of await again([suspects.shift()!])) unstored.push({ index, refused: true });
  }
  for (const index of [...open, ...suspects]) unstored.push({ index, refused: false, reason: 'unsearched' });
  return unstored.sort((x, y) => x.index - y.index);
}

function reportedErrors(err: MongoServerError): WriteError[] {
  const reported = (err as Partial<MongoBulkWriteError>).writeErrors ?? [];
  return Array.isArray(reported) ? reported : [reported as WriteError];
}

/** With ordered:false every document is tried and the ones that fail are reported by position. */
function unstoredDocs(err: MongoBulkWriteError, total: number): UnstoredRow[] {
  if (MAY_ROLL_BACK.has(Number(err.result?.getWriteConcernError?.()?.code))) throw err;
  const errors = reportedErrors(err);
  const { insertedCount = 0, matchedCount = 0, upsertedCount = 0 } = err.result ?? {};
  // The driver wraps a lost connection in the same error, without a word on the documents.
  if (insertedCount + matchedCount + upsertedCount + errors.length !== total) throw err;
  return errors
    .map((e) => ({ index: e.index, refused: REFUSED_DOC.has(Number(e.code)) }))
    .sort((x, y) => x.index - y.index);
}

function isSendable(doc: Document): boolean {
  try {
    return BSON.serialize(doc).length < MAX_DOC_BYTES;
  } catch {
    return false;
  }
}

async function safeCreateIndex(
  col: Collection<Document>,
  spec: Document,
  name: string,
  options?: { unique?: boolean; sparse?: boolean },
): Promise<void> {
  try {
    await col.createIndex(spec, { name, ...options });
  } catch {
    // Index may already exist or be incompatible - skip silently
  }
}
