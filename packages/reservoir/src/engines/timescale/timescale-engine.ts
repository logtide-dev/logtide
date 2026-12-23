import pg from 'pg';
import { randomUUID } from 'crypto';
import { currentOrNull } from '@logtide/shared/context';
import { StorageEngine } from '../../core/storage-engine.js';
import { findRefused, notStored, RefusedRows, storedExcept } from '../../core/ingest-outcome.js';
import { cleanJson, inspectJson, mayBeUuid, storableText } from '../../core/storable.js';
import { collapseTraceSummaries, mergeTraceSummaries } from '../../core/trace-merge.js';
import { readSpanDurationMs, spanDurationUs } from '../../core/span-duration.js';

import type {
  LogFilterParams,
  LogRecord,
  LogLevel,
  StoredLogRecord,
  QueryParams,
  QueryResult,
  AggregateParams,
  AggregateResult,
  AggregationInterval,
  IngestResult,
  IngestReturningResult,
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
  SpanHeatmapParams,
  SpanHeatmap,
  SpanDurationRankParams,
  SpanDurationRank,
  SpanAttributeKeysParams,
  SpanAttributeKey,
  TraceStatsParams,
  TraceStatsResult,
  IngestSpansResult,
  UnstoredRow,
  UpsertTracesResult,
  ServiceDependencyResult,
  ServiceHealthStat,
  SpanTimeseriesParams,
  SpanTimeseriesBucket,
  DeleteSpansByTimeRangeParams,
  SpanKind,
  SpanStatusCode,
  MetricRecord,
  StoredMetricRecord,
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
  MetricType,
  MetricTimeBucket,
  MetricHistogramValue,
  MetricExemplar,
  MetricOverviewItem,
  MetricsOverviewParams,
  MetricsOverviewResult,
  LogHistogramParams,
  LogHistogramResult,
  LogFacetsParams,
  LogFacetsResult,
  LogSampleParams,
  LogSampleResult,
  SampledLog,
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
  SessionSummary,
  MetricSourcesParams,
  MetricSourceSeriesParams,
  MetricSourceSeriesResult,
  MetricSourcesResult,
  MetricSource,
} from '../../core/types.js';
import { metricAttrLabel } from '../../core/types.js';
import { assembleServiceActivity } from '../../core/log-volume.js';
import { ANALYTICS_TIMEOUT_MS, FACETS_DEFAULT_LIMIT, LATENCY_HISTOGRAM_BOUNDS_MS, OPERATION_STATS_DEFAULT_LIMIT, TRACE_FACETS_DEFAULT_LIMIT } from '../../core/constants.js';
import { asQueryTimeout, QueryTimeoutError } from '../../core/errors.js';
import { ESTIMATE_COUNT_TIMEOUT_MS, guardRegexRead, readLimitMs } from '../../core/log-expression.js';
import { runLogSample, sampleScope, sampleTimeLimit, type SampleWindow } from '../../core/log-sample.js';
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
import type { NativeQuery } from '../../core/query-translator.js';
import { attachSpanSeries, buildServiceDependencies, decodeSessionCursor, encodeSessionCursor } from '../../core/aggregation-helpers.js';
import { deleteTimeRange } from './range-delete.js';
import { isMissingTraceTotals, TraceTotals, traceTotalsSchemaSql, traceTotalsScope, type TraceTotalsPlan } from './trace-totals.js';
import {
  buildHoursSql,
  changedHoursSql,
  checkHoursSql,
  completeHoursSql,
  continueRefreshSql,
  dropSpanTotalsSql,
  emptySpanTotalsSql,
  forgetDroppedHoursSql,
  forgetHoursSql,
  forgetUntrustedHoursSql,
  hoursToCheckSql,
  isMissingSpanTotals,
  isSpanTotalsError,
  lockSpanTotalsSql,
  markedSpanDeleteSql,
  markLateSpansSql,
  missingHoursSql,
  NEGATED_LATENCY_BOUNDS,
  newestRun,
  noteUnmarkedWritesSql,
  planSpanTotals,
  SPAN_TOTALS_MAX_PIECE_HOURS,
  spanTotalsSchemaSql,
  spanTotalsScope,
  startRefreshSql,
  type SpanTotalsPlan,
  type SpanTotalsScope,
} from './span-totals.js';
import { TimescaleQueryTranslator } from './query-translator.js';
import {
  SqlParams,
  likePrefixPattern,
  metricAttrColumn,
  metricAttrFiltersSql,
  metricAttrText,
} from './metric-attr-sql.js';
import { assembleFacets, histogramRowsToResult, type FacetRow, type HistogramRow } from './log-analytics.js';
import {
  buildSpanConditions,
  buildTraceConditions,
  isTraceSpanMatchActive,
  serviceDependenciesSql,
  serviceHealthSql,
  entryProbeSql,
  latencyCounts,
  latencyHistogramSql,
  operationStatRows,
  operationStatsSql,
  spanAggregateSql,
  spanAggregatePercentilesSql,
  spanAggregateSeriesSql,
  withSpanPercentiles,
  spanSeriesPoints,
  spanHeatmapSql,
  spanDurationRankSql,
  spanAttributeKeysSql,
  traceStatsSql,
  assembleSpanAggregate,
  spanOrderSql,
  spanTimeseriesSql,
  traceCountSql,
  traceFacetSql,
  traceVolumeSql,
  traceOrderSql,
  type EntryMode,
  type TraceFacetKind,
  type OperationStatRow,
  type SpanAggregateRow,
} from './apm-queries.js';
import {
  spanConversationsSql,
  spanTokenUsageSql,
  spanConversationOpeningsSql,
  toSpanConversationOpening,
  spanModelsSql,
  toSpanTokenUsage,
  toSpanModel,
  spanConversationTurnsSql,
  toSpanConversation,
  toSpanConversationSummary,
  toSpanConversationTurn,
} from './conversation-queries.js';


const { Pool } = pg;

// Below this planner estimate we run an exact COUNT instead of trusting the estimate.
// At small scale an exact count is cheap and the planner estimate is unreliable; above
// it we keep the fast estimate so huge datasets stay performant.
const EXACT_COUNT_THRESHOLD = 50_000;

/** A row that cannot even be sent: a value JSON has no form for, or nested without end. */
class UnencodableRowError extends Error {
  readonly code = 'unencodable';
}

/** What JSON.stringify writes for a NUL or a lone surrogate, which jsonb does not take. */
const UNSAFE_JSON = /\\u(?:0000|d[89a-f])/;

/** The jsonb parameter of a value, null without one. */
function jsonParam(value: unknown): string | null {
  if (!value) return null;
  try {
    const text = JSON.stringify(value);
    return UNSAFE_JSON.test(text) ? JSON.stringify(cleanJson(value)) : text;
  } catch {
    throw new UnencodableRowError('The value has no JSON form');
  }
}

const textParam = (value: string | null | undefined): string | null => (value == null ? null : storableText(value));

const INT4_MAX = 2_147_483_647;
const INT4_MIN = -2_147_483_648;

/** For an INTEGER column: 24.8 days in milliseconds. The start and end next to it stay exact. */
const int4 = (value: number): number => Math.max(INT4_MIN, Math.min(INT4_MAX, Math.round(value)));

/** getMetricSources: default number of sources, and values kept per co-key. */
const DEFAULT_SOURCES_LIMIT = 500;
const MAX_SOURCE_CO_VALUES = 20;

const METRIC_INTERVAL_MAP: Record<AggregationInterval, string> = {
  '1m': '1 minute',
  '5m': '5 minutes',
  '15m': '15 minutes',
  '1h': '1 hour',
  '6h': '6 hours',
  '1d': '1 day',
  '1w': '1 week',
};

const SAFE_RE = /[^a-zA-Z0-9_:-]/g;
function safe(v: string | null | undefined): string {
  if (!v) return '-';
  const c = v.replace(SAFE_RE, '');
  return c.length > 0 ? c : '-';
}
function ctxComment(): string {
  if (process.env.LOGTIDE_CONTEXT_SQL_COMMENT === 'false') return '';
  const ctx = currentOrNull();
  if (!ctx) return '';
  return `/* req=${safe(ctx.requestId)} origin=${safe(ctx.origin)} org=${safe(
    ctx.organizationId
  )} actor=${safe(ctx.actor.type)}:${safe(ctx.actor.id)} */ `;
}

export interface TimescaleEngineOptions {
  /** Use an existing pg.Pool instead of creating a new one */
  pool?: pg.Pool;
  /** Table name to use (default: 'logs') */
  tableName?: string;
  /** Skip schema initialization (use when connecting to existing DB) */
  skipInitialize?: boolean;
  /** Include organization_id column in INSERT/queries (default: false) */
  hasOrganizationId?: boolean;
  /** SQL type for the project_id column (default: 'text') */
  projectIdType?: 'text' | 'uuid';
  /**
   * Server-side time limit (statement_timeout, transaction local) of the span
   * and trace lists, trace facets and volume, operation stats and span
   * analytics reads run through withTimedClient.
   * Default ANALYTICS_TIMEOUT_MS; 0 disables it, the statement_timeout of the
   * pool included.
   */
  analyticsTimeoutMs?: number;
  /**
   * Hourly span totals, for reads over long ranges. Default true. With false
   * this process neither reads nor keeps them, and refreshSpanTotals empties
   * them; switched on again they are built from nothing.
   */
  spanTotals?: boolean;
  /** Traces a range must have before a trace read uses the totals. Default TRACE_TOTALS_MIN_TRACES; 0 uses them wherever they are (tests). */
  traceTotalsMinTraces?: number;
  /** Spans a range must have before a read uses the totals. Default SPAN_TOTALS_MIN_SPANS; 0 uses them wherever they are (tests). */
  spanTotalsMinSpans?: number;
}

/** Rows per multi-row trace upsert (11 parameters each, far below the 65535 limit). */
const TRACE_UPSERT_CHUNK = 1000;

/** refreshSpanTotals starts no further piece after this long. */
const SPAN_TOTALS_BUDGET_MS = 5_000;
/** A piece of the history faster than this is followed by one twice as long, one slower than the next by half of it. */
const SPAN_TOTALS_FAST_PIECE_MS = 500;
const SPAN_TOTALS_SLOW_PIECE_MS = 2_000;
/** Time of one refresh for comparing recent hours with the spans; the rest of them wait for the next one. */
const SPAN_TOTALS_CHECK_BUDGET_MS = 1_000;
/** Server-side limit of one piece: the busiest hour of a big install, not the pool default made for reads. */
const SPAN_TOTALS_PIECE_TIMEOUT_MS = 300_000;
/** The server ends a transaction of the span totals whose process stopped: the lock would hold up purges and retention. */
const SPAN_TOTALS_IDLE_TIMEOUT_MS = 60_000;
/** For those who wait for the lock of a build: longer than a piece may take. */
const SPAN_TOTALS_WAIT_SQL = `SELECT set_config('statement_timeout', '${SPAN_TOTALS_PIECE_TIMEOUT_MS + 60_000}', true)`;
/** A process that writes without marks says so this often while it writes (SILENCE_MINUTES is the limit). */
const SPAN_TOTALS_UNMARKED_NOTE_MS = 60_000;
/** First wait before a piece that was too slow is tried again; it doubles up to a day. */
const SPAN_TOTALS_SLOW_RETRY_MS = 10 * 60_000;
/** How long a decision of completeHoursSql is kept, and how many. */
const SPAN_TOTALS_WORTH_TTL_MS = 60_000;
const SPAN_TOTALS_WORTH_ENTRIES = 1_000;

const nextPieceHours = (hours: number, tookMs: number): number =>
  tookMs < SPAN_TOTALS_FAST_PIECE_MS ? Math.min(SPAN_TOTALS_MAX_PIECE_HOURS, hours * 2) : tookMs > SPAN_TOTALS_SLOW_PIECE_MS ? Math.max(1, Math.floor(hours / 2)) : hours;

const sqlState = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

/**
 * Before a DELETE on a hypertable with compressed chunks. TimescaleDB moves the
 * matching rows out of the compressed part while the statement runs, and a
 * bitmap scan does not see them: the statement deletes the rows that were not
 * compressed, reports success and leaves the others (with RETURNING, the next
 * one fails with "attempted to delete invisible tuple"). The planner picks such
 * a scan once a compressed chunk has late rows and statistics. Index and
 * sequential scans, also below a join, do see them (2.23.1). They are turned
 * on too: on a server that has them off every scan costs the same penalty and
 * the planner can still pick the bitmap one.
 */
const WHOLE_DELETE_SQL =
  "SELECT set_config('enable_bitmapscan', 'off', true), set_config('enable_seqscan', 'on', true), set_config('enable_indexscan', 'on', true)";

/**
 * Times of a delete as ISO strings: node-postgres sends a Date in local time
 * rounded to the minute, which moves a time of year 1 (local mean time, an
 * offset in seconds) and misses the rows at the edge.
 */
const isoTime = (v: unknown): unknown => (v instanceof Date ? v.toISOString() : v);

/** The lower bound of the totals of a delete with no `from`: every hour. */
const NO_LOWER_BOUND = '-infinity';

/** Past the last time a purge can meet (the zod datetime of ingestion has four digit years). */
const PURGE_END = new Date('9999-12-31T23:59:59.999Z');

/** Every spans column but `events` and `links`: what querySpans reads with omitEventsAndLinks (both are TOASTed JSONB). */
const SPAN_LIST_COLUMNS =
  'time, span_id, trace_id, parent_span_id, organization_id, project_id, service_name, operation_name, ' +
  'start_time, end_time, duration_ms, kind, status_code, status_message, attributes, resource_attributes, ' +
  'scope_name, scope_version, sample_weight';

function mapRowToSampledLog(row: Record<string, unknown>): SampledLog {
  return {
    id: row.id as string,
    time: row.time as Date,
    service: row.service as string,
    level: row.level as SampledLog['level'],
    message: row.message as string,
  };
}

type Run = (sql: string, params?: unknown[]) => Promise<pg.QueryResult>;
/** A statement on the client of withTimedClient. */
type TimedRun = Run;

/**
 * The SQLSTATEs of a value the tables cannot hold, whatever the state of the
 * database: too long, out of range, not a time, not valid jsonb or text, null
 * where it cannot be, against a CHECK, over a size limit, nested too deep.
 * Anything else counts as a failure of the service, a missing project (23503)
 * and a full disk included.
 */
const REFUSED_ROW = new Set([
  '22001', '22003', '22007', '22008', '22021', '22P02', '22P05', '22030', '22032', '23502', '23514', '54000', '54001', 'unencodable',
]);

function isRefusedRow(err: unknown): boolean {
  return REFUSED_ROW.has(String(sqlState(err))) && !isSpanTotalsError(err);
}

/** A write to compressed chunks that had to unpack more rows than one transaction may. */
const DECOMPRESSION_LIMIT = '53400';
/**
 * Lifts that limit for a transaction: late data for a compressed chunk would
 * meet it at every try. How much one request can unpack stays bounded by its
 * own size, and by the statement_timeout of the pool.
 */
const NO_DECOMPRESSION_LIMIT_SQL =
  "SELECT set_config('timescaledb.max_tuples_decompressed_per_dml_transaction', '0', true)";

/** A span is already there with that time and id (the primary key, which has no project). */
const isRepeated = (err: unknown): boolean => sqlState(err) === '23505' && !isSpanTotalsError(err);
/** Looks at the spans that are there: once for the batch, and again when others arrive meanwhile. */
const MAX_CONFLICT_ROUNDS = 4;

// What is known about the rows the database refuses. It is asked only about a
// batch it refused, and spares the search for the rows (findRefused).
interface RowRules<T> {
  /** The database refuses the row in any case. */
  bad: (record: T, code: unknown) => boolean;
  /** It may well: the row has a text an index entry may be too small for, or of a size only the database can judge. */
  suspect: (record: T) => boolean;
}

/** An entry of a btree index holds 2,704 bytes. A longer text fits when it compresses. */
const long = (...texts: unknown[]): boolean => texts.some((text) => typeof text === 'string' && Buffer.byteLength(text) > 2_600);
/** The words of a message can be more than the 1 MB of a tsvector. */
const HUGE_MESSAGE = 256 * 1024;

/** 4713 BC and 294276 AD are the ends of timestamptz; a Date ends before the second. */
const FIRST_TIME = Date.UTC(-4712, 0, 1);
const noTime = (time: Date): boolean => !(new Date(time).getTime() >= FIRST_TIME);
const notJson = (value: unknown): boolean => {
  if (!value) return false;
  if (inspectJson(value) === 'too_deep') return true;
  try {
    JSON.stringify(value);
    return false;
  } catch {
    return true;
  }
};
const notUuid = (id: string | null | undefined): boolean => !mayBeUuid(id);

/** The backend creates `service` and `level` with these lengths (22001); a table of initialize() has none. */
const tooLong = (log: LogRecord, code: unknown): boolean => code === '22001' && ([...(log.service ?? '')].length > 100 || (log.level ?? '').length > 20);

const logRules = (uuidProjects: boolean): RowRules<LogRecord> => ({
  bad: (log, code) =>
    noTime(log.time) || tooLong(log, code) || notJson(log.metadata) || (uuidProjects && notUuid(log.projectId)) || (log.id != null && notUuid(log.id)),
  suspect: (log) =>
    (log.message?.length ?? 0) > HUGE_MESSAGE || long(log.service, log.traceId, log.spanId, log.sessionId, log.metadata?.hostname),
});

const spanRules = (uuidProjects: boolean): RowRules<SpanRecord> => ({
  bad: (span) =>
    noTime(span.time) || noTime(span.startTime) || noTime(span.endTime) || Number.isNaN(span.durationMs) ||
    [span.attributes, span.events, span.links, span.resourceAttributes].some(notJson) ||
    (uuidProjects && notUuid(span.projectId)) || (span.organizationId != null && notUuid(span.organizationId)),
  suspect: (span) => long(span.spanId, span.traceId, span.parentSpanId, span.serviceName, span.operationName, span.statusCode),
});

const metricRules: RowRules<MetricRecord> = {
  bad: (m) =>
    noTime(m.time) || notUuid(m.organizationId) || notUuid(m.projectId) ||
    [m.attributes, m.resourceAttributes, m.histogramData].some(notJson) ||
    (m.exemplars ?? []).some((ex) => notJson(ex.attributes) || (ex.exemplarTime != null && noTime(ex.exemplarTime))),
  suspect: (m) => long(m.metricName, m.serviceName, ...(m.exemplars ?? []).map((ex) => ex.traceId)),
};

const traceRules: RowRules<TraceRecord> = {
  bad: (trace) => noTime(trace.startTime) || noTime(trace.endTime),
  suspect: (trace) => long(trace.traceId, trace.serviceName, trace.rootServiceName, trace.rootOperationName),
};

export class TimescaleEngine extends StorageEngine {
  private pool: pg.Pool | null = null;
  private ownsPool: boolean;
  private translator: TimescaleQueryTranslator;
  private options: TimescaleEngineOptions;
  private readonly refusedRows = new RefusedRows();
  /** Hours the next piece of the span totals history may have (SPAN_TOTALS_FAST_PIECE_MS). */
  private spanTotalsPieceHours = 1;
  /** Time the last check took per hour, to size the next one. */
  private spanTotalsCheckMsPerHour = 0;
  private spanTotalsPieceTimeoutMs = SPAN_TOTALS_PIECE_TIMEOUT_MS;
  /** Hours that alone did not finish in time: read from the spans, and not tried again by this process. */
  /**
   * Pieces that did not finish in time, by `project|hour` (`*` for every
   * project): left to the spans and tried again after a wait that doubles.
   */
  private spanTotalsTooSlow = new Map<string, { retryAt: number; waitMs: number }>();
  /** Whether the totals are worth reading, by projects and range in minutes (completeHoursSql). */
  private spanTotalsWorth = new Map<string, { worth: boolean; until: number }>();
  /** With the totals switched off: when that was last written down, and whether they are empty. */
  private unmarkedNotedAt = -Infinity;
  private spanTotalsEmptied = false;
  private spanTotalsWaitSql = SPAN_TOTALS_WAIT_SQL;

  private get schema(): string {
    return this.config.schema ?? 'public';
  }

  private get tableName(): string {
    return this.options.tableName ?? 'logs';
  }

  private get uuidProjects(): boolean {
    return this.options.projectIdType === 'uuid';
  }

  constructor(config: StorageConfig, options: TimescaleEngineOptions = {}) {
    super(config);
    this.options = options;
    this.ownsPool = !options.pool;
    if (options.pool) {
      this.pool = options.pool;
    }
    this.translator = new TimescaleQueryTranslator(this.schema, this.tableName, options.projectIdType);
  }

  async connect(): Promise<void> {
    if (this.pool) return;
    this.pool = new Pool({
      host: this.config.host,
      port: this.config.port,
      database: this.config.database,
      user: this.config.username,
      password: this.config.password,
      max: this.config.poolSize ?? 10,
      connectionTimeoutMillis: this.config.connectionTimeoutMs ?? 5000,
      ssl: this.config.ssl ? { rejectUnauthorized: false } : undefined,
    });
    if (typeof this.pool.on === 'function') {
      this.pool.on('error', (err) => {
        console.error('[TimescaleEngine] Pool error:', err.message);
      });
    }
  }

  async disconnect(): Promise<void> {
    if (this.pool && this.ownsPool) {
      await this.pool.end();
      this.pool = null;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    const start = Date.now();
    try {
      await this.runQuery('SELECT 1');
      const responseTimeMs = Date.now() - start;
      let status: HealthStatus['status'] = 'healthy';
      if (responseTimeMs >= 200) status = 'unhealthy';
      else if (responseTimeMs >= 50) status = 'degraded';
      return { status, engine: 'timescale', connected: true, responseTimeMs };
    } catch (err) {
      return {
        status: 'unhealthy',
        engine: 'timescale',
        connected: false,
        responseTimeMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async initialize(): Promise<void> {
    if (this.options.skipInitialize) return;

    const pool = this.getPool();
    const s = this.schema;
    const t = this.tableName;

    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${s}`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ${s}.${t} (
        time TIMESTAMPTZ NOT NULL,
        id UUID NOT NULL DEFAULT gen_random_uuid(),
        project_id TEXT NOT NULL,
        service TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        metadata JSONB DEFAULT '{}',
        trace_id TEXT,
        span_id TEXT,
        session_id TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    // Tables created before session_id existed (same as backend migration 029).
    await pool.query(`ALTER TABLE ${s}.${t} ADD COLUMN IF NOT EXISTS session_id TEXT`);

    // hypertable (ignore error if already exists)
    try {
      await pool.query(
        `SELECT create_hypertable('${s}.${t}', 'time', if_not_exists => TRUE)`,
      );
    } catch {
      // not a TimescaleDB instance or already a hypertable
    }

    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_service_time ON ${s}.${t} (service, time DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_level_time ON ${s}.${t} (level, time DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_trace_id ON ${s}.${t} (trace_id) WHERE trace_id IS NOT NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_span_id ON ${s}.${t} (span_id) WHERE span_id IS NOT NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_session_id ON ${s}.${t} (session_id) WHERE session_id IS NOT NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_fulltext ON ${s}.${t} USING GIN (to_tsvector('english', message))`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_composite ON ${s}.${t} (project_id, time DESC, id DESC)`);

    try {
      await pool.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_${t}_message_trgm ON ${s}.${t} USING GIN (message gin_trgm_ops)`);
    } catch {
      // pg_trgm not available
    }

    // compression policy (ignore error if not supported)
    try {
      await pool.query(`ALTER TABLE ${s}.${t} SET (timescaledb.compress, timescaledb.compress_segmentby = 'project_id', timescaledb.compress_orderby = 'time DESC, id DESC')`);
      await pool.query(`SELECT add_compression_policy('${s}.${t}', INTERVAL '7 days', if_not_exists => TRUE)`);
    } catch {
      // compression not available
    }

    await this.initializeSpanTables(pool, s);
    await this.initializeMetricTables(pool, s);
  }

  /**
   * Standalone metric and exemplar tables, shaped like backend migrations
   * 026 and 027 but without the organization/project foreign keys and
   * without the rollup aggregates (migration 028) or policies. Like the span
   * tables, this only serves standalone installs and tests; the backend runs
   * with `skipInitialize` and its own migrations.
   */
  private async initializeMetricTables(pool: pg.Pool, s: string): Promise<void> {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ${s}.metrics (
        time TIMESTAMPTZ NOT NULL,
        id UUID NOT NULL DEFAULT gen_random_uuid(),
        organization_id UUID NOT NULL,
        project_id UUID NOT NULL,
        metric_name TEXT NOT NULL,
        metric_type TEXT NOT NULL,
        value DOUBLE PRECISION NOT NULL DEFAULT 0,
        is_monotonic BOOLEAN,
        service_name TEXT NOT NULL DEFAULT 'unknown',
        attributes JSONB,
        resource_attributes JSONB,
        histogram_data JSONB,
        has_exemplars BOOLEAN NOT NULL DEFAULT FALSE,
        PRIMARY KEY (time, id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ${s}.metric_exemplars (
        time TIMESTAMPTZ NOT NULL,
        id UUID NOT NULL DEFAULT gen_random_uuid(),
        metric_id UUID NOT NULL,
        organization_id UUID NOT NULL,
        project_id UUID NOT NULL,
        exemplar_value DOUBLE PRECISION NOT NULL,
        exemplar_time TIMESTAMPTZ,
        trace_id TEXT,
        span_id TEXT,
        attributes JSONB,
        PRIMARY KEY (time, id)
      )
    `);
    for (const table of ['metrics', 'metric_exemplars']) {
      try {
        await pool.query(`SELECT create_hypertable('${s}.${table}', 'time', if_not_exists => TRUE)`);
      } catch {
        // not a TimescaleDB instance or already a hypertable
      }
    }
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_metrics_project_name_time ON ${s}.metrics (project_id, metric_name, time DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_metrics_attributes ON ${s}.metrics USING GIN (attributes jsonb_path_ops)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_exemplars_metric_id ON ${s}.metric_exemplars (metric_id, time DESC)`);
  }

  /**
   * Standalone span and trace tables, shaped like backend migration 003 but
   * without the organization/project foreign keys (no tenant tables here)
   * and without retention or compression policies. The backend runs with
   * `skipInitialize` and its own migrations, so this only serves
   * standalone installs and tests.
   */
  private async initializeSpanTables(pool: pg.Pool, s: string): Promise<void> {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ${s}.traces (
        trace_id TEXT NOT NULL,
        organization_id TEXT,
        project_id TEXT NOT NULL,
        service_name TEXT NOT NULL,
        root_service_name TEXT,
        root_operation_name TEXT,
        start_time TIMESTAMPTZ NOT NULL,
        end_time TIMESTAMPTZ NOT NULL,
        duration_ms INTEGER NOT NULL,
        span_count INTEGER NOT NULL DEFAULT 0,
        error BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (trace_id, project_id)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_traces_project_time ON ${s}.traces (project_id, start_time DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_traces_project_service ON ${s}.traces (project_id, service_name, start_time DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_traces_service ON ${s}.traces (service_name, start_time DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_traces_duration ON ${s}.traces (duration_ms DESC)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS ${s}.spans (
        time TIMESTAMPTZ NOT NULL,
        span_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        parent_span_id TEXT,
        organization_id TEXT,
        project_id TEXT NOT NULL,
        service_name TEXT NOT NULL,
        operation_name TEXT NOT NULL,
        start_time TIMESTAMPTZ NOT NULL,
        end_time TIMESTAMPTZ NOT NULL,
        duration_ms INTEGER NOT NULL,
        kind TEXT,
        status_code TEXT,
        status_message TEXT,
        attributes JSONB,
        events JSONB,
        links JSONB,
        resource_attributes JSONB,
        scope_name TEXT,
        scope_version TEXT,
        sample_weight DOUBLE PRECISION,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        duration_us BIGINT,
        PRIMARY KEY (time, span_id)
      )
    `);
    await pool.query(`ALTER TABLE ${s}.spans ADD COLUMN IF NOT EXISTS scope_name TEXT, ADD COLUMN IF NOT EXISTS scope_version TEXT, ADD COLUMN IF NOT EXISTS sample_weight DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS duration_us BIGINT`);
    try {
      await pool.query(`SELECT create_hypertable('${s}.spans', 'time', if_not_exists => TRUE)`);
    } catch {
      // not a TimescaleDB instance or already a hypertable
    }
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_spans_trace_id ON ${s}.spans (trace_id, time DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_spans_parent ON ${s}.spans (parent_span_id, time DESC) WHERE parent_span_id IS NOT NULL`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_spans_project_time ON ${s}.spans (project_id, time DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_spans_service ON ${s}.spans (service_name, time DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_spans_operation ON ${s}.spans (operation_name, time DESC)`);
    // Equality on an attribute (attribute-equality.ts). ON ONLY builds it for the
    // chunks to come: on a big table the existing ones would block ingestion.
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_spans_attributes ON ONLY ${s}.spans USING gin (attributes jsonb_path_ops)`);
    for (const statement of traceTotalsSchemaSql(s)) await pool.query(statement);
    for (const statement of spanTotalsSchemaSql(s, this.options.projectIdType)) await pool.query(statement);
  }

  async migrate(_version: string): Promise<void> {
    // placeholder for future migrations
  }

  async ingest(logs: LogRecord[]): Promise<IngestResult> {
    if (logs.length === 0) {
      return { ingested: 0, failed: 0, durationMs: 0 };
    }

    const start = Date.now();
    try {
      const { unstored } = await this.writeRows(logs, logRules(this.uuidProjects), async (run, part) => {
        const { query, values } = this.buildInsertQuery(part);
        return (await run(query, values)).rows;
      });
      return storedExcept(logs.length, unstored, start);
    } catch (err) {
      return notStored(logs.length, err, start);
    }
  }

  async ingestReturning(logs: LogRecord[]): Promise<IngestReturningResult> {
    if (logs.length === 0) {
      return { ingested: 0, failed: 0, durationMs: 0, rows: [] };
    }

    const start = Date.now();
    try {
      const { rows, unstored } = await this.writeRows(logs, logRules(this.uuidProjects), async (run, part) => {
        const { query, values } = this.buildInsertQuery(part, true);
        return (await run(query, values)).rows;
      });
      return { ...storedExcept(logs.length, unstored, start), rows: rows.map(mapRowToStoredLogRecord) };
    } catch (err) {
      return { ...notStored(logs.length, err, start), rows: [] };
    }
  }

  async query(params: QueryParams): Promise<QueryResult<StoredLogRecord>> {
    const start = Date.now();
    const native = this.translator.translateQuery(params);
    const limit = (native.metadata?.limit as number) ?? 50;
    const offset = params.offset ?? 0;

    const result = await this.logRead(params, native.query as string, native.parameters);
    const hasMore = result.rows.length > limit;
    const rows = hasMore ? result.rows.slice(0, limit) : result.rows;

    let nextCursor: string | undefined;
    if (hasMore) {
      const last = rows[rows.length - 1];
      const cursorStr = `${(last.time as Date).toISOString()},${last.id}`;
      nextCursor = Buffer.from(cursorStr).toString('base64');
    }

    const logs = rows.map(mapRowToStoredLogRecord);

    return {
      logs,
      total: rows.length,
      hasMore,
      limit,
      offset,
      nextCursor,
      executionTimeMs: Date.now() - start,
    };
  }

  async aggregate(params: AggregateParams): Promise<AggregateResult> {
    const start = Date.now();
    const native = this.translator.translateAggregate(params);

    const result = await this.runQuery(native.query as string, native.parameters);

    const bucketMap = new Map<string, TimeBucket>();

    for (const row of result.rows) {
      const key = (row.bucket as Date).toISOString();
      let bucket = bucketMap.get(key);
      if (!bucket) {
        bucket = { bucket: row.bucket as Date, total: 0, byLevel: {} as Record<LogLevel, number> };
        bucketMap.set(key, bucket);
      }
      const count = Number(row.total);
      bucket.total += count;
      if (row.level && bucket.byLevel) {
        bucket.byLevel[row.level as LogLevel] = count;
      }
    }

    const timeseries = Array.from(bucketMap.values());
    const total = timeseries.reduce((sum, b) => sum + b.total, 0);

    return {
      timeseries,
      total,
      executionTimeMs: Date.now() - start,
    };
  }

  async getById(params: GetByIdParams): Promise<StoredLogRecord | null> {
    const result = await this.runQuery(
      `SELECT * FROM ${this.schema}.${this.tableName} WHERE id = $1 AND project_id = $2 LIMIT 1`,
      [params.id, params.projectId],
    );
    return result.rows.length > 0 ? mapRowToStoredLogRecord(result.rows[0]) : null;
  }

  async getByIds(params: GetByIdsParams): Promise<StoredLogRecord[]> {
    if (params.ids.length === 0) return [];
    const values: unknown[] = [params.ids, params.projectId];
    let range = '';
    if (params.from) range += ` AND time >= $${values.push(params.from)}`;
    if (params.to) range += ` AND time <= $${values.push(params.to)}`;
    const result = await this.runQuery(
      `SELECT * FROM ${this.schema}.${this.tableName} WHERE id = ANY($1::uuid[]) AND project_id = $2${range} ORDER BY time DESC`,
      values,
    );
    return result.rows.map(mapRowToStoredLogRecord);
  }

  async count(params: CountParams): Promise<CountResult> {
    const start = Date.now();
    const native = this.translator.translateCount(params);
    const result = await this.logRead(params, native.query as string, native.parameters);
    return {
      count: Number(result.rows[0]?.count ?? 0),
      executionTimeMs: Date.now() - start,
    };
  }

  /**
   * The total shown next to a page of results. The rows do not wait for it: an
   * exact count gets a short time, past which the planner's estimate stands,
   * marked as one.
   */
  async countEstimate(params: CountParams): Promise<CountResult> {
    const start = Date.now();
    const native = this.translator.translateCountEstimate(params);
    let estimate: number;
    try {
      // The planner compiles a regex to plan it: under the same guard as the read.
      const result = await this.logRead(params, `EXPLAIN (FORMAT JSON) ${native.query}`, native.parameters);
      const plan = (result.rows[0] as Record<string, unknown>)['QUERY PLAN'] as Array<{ Plan: { 'Plan Rows': number } }>;
      estimate = Math.round(plan[0]?.Plan?.['Plan Rows'] ?? 0);
    } catch (err) {
      if (!asQueryTimeout(err, 0, 'timescale')) throw err;
      return { count: 0, accuracy: 'lowerBound', executionTimeMs: Date.now() - start };
    }

    // The planner estimate is unreliable at small scale (stale ANALYZE stats, few rows
    // per chunk): it can be wrong in both directions, which users notice as a displayed
    // total that disagrees with the visible logs. Below a threshold an exact COUNT is
    // usually cheap, so try it; above it keep the fast estimate for large datasets.
    if (estimate < EXACT_COUNT_THRESHOLD) {
      const exact = this.translator.translateCount(params);
      const limit = readLimitMs(this.options.analyticsTimeoutMs, params.expression);
      const ms = limit > 0 ? Math.min(limit, ESTIMATE_COUNT_TIMEOUT_MS) : ESTIMATE_COUNT_TIMEOUT_MS;
      try {
        const result = await this.withTimedClient(
          (run) => run(exact.query as string, exact.parameters),
          'BEGIN',
          ms,
        );
        return { count: Number(result.rows[0]?.count ?? 0), executionTimeMs: Date.now() - start };
      } catch (err) {
        if (!(err instanceof QueryTimeoutError)) throw err;
      }
    }

    return { count: estimate, accuracy: 'estimate', executionTimeMs: Date.now() - start };
  }

  async histogram(params: LogHistogramParams): Promise<LogHistogramResult> {
    // The client validates too; repeat it so direct engine callers get the
    // same RangeError before any query (bucket size, bucket count, range).
    const normalized = normalizeHistogramParams(params);
    const native = this.translator.translateHistogram(normalized);
    const result = await this.logRead(params, native.query as string, native.parameters);
    return histogramRowsToResult(normalized, result.rows as HistogramRow[]);
  }

  async facets(params: LogFacetsParams): Promise<LogFacetsResult> {
    // Same reason as histogram: RangeError (fields, keys, range) before any query.
    const normalized = normalizeFacetsParams(params);
    const limit = normalized.limit ?? FACETS_DEFAULT_LIMIT;
    const native = this.translator.translateFacets(normalized, limit);
    const result = await this.logRead(params, native.query as string, native.parameters);
    return assembleFacets(normalized.fields, result.rows as FacetRow[], limit);
  }

  async sampleLogs(params: LogSampleParams): Promise<LogSampleResult> {
    const ms = readLimitMs(this.options.analyticsTimeoutMs, params.expression);
    const scope = sampleScope(params);
    const read = (windows: SampleWindow[] | undefined, limitMs: number | undefined, sample?: { size: number; seed: number }) => {
      const native = this.translator.translateLogSample(params, scope, windows, sample);
      return this.withTimedClient((run) => run(native.query as string, native.parameters), 'BEGIN', limitMs ?? 0);
    };
    return guardRegexRead('timescale', params.expression, ms, () =>
      runLogSample(
        { ...params, timeoutMs: sampleTimeLimit(params.timeoutMs, ms) },
        {
          // The planner estimate: an exact count of a large range costs more than the sample.
          volume: async () => ({ rows: (await this.countEstimate(scope)).count, exact: false }),
          count: async (windows, limitMs) => Number((await read(windows, limitMs)).rows[0]?.count ?? 0),
          rows: async (windows, size, seed, limitMs) =>
            (await read(windows, limitMs, { size, seed })).rows.map(mapRowToSampledLog),
        },
      ),
    );
  }

  async discoverMetadataKeys(params: DiscoverMetadataKeysParams): Promise<MetadataKeyOccurrence[]> {
    const normalized = normalizeDiscoverParams(params);
    const native = this.translator.translateDiscoverKeys(normalized);
    const result = await this.runQuery(native.query as string, native.parameters);
    return result.rows.map((row) => ({ key: row.key as string, occurrences: Number(row.occurrences) }));
  }

  async getServiceActivity(params: ServiceActivityParams): Promise<ServiceActivityResult> {
    const normalized = normalizeServiceActivity(params);
    const native = this.translator.translateServiceActivity(normalized);
    const { rows } = await this.runQuery(native.query as string, native.parameters);
    return {
      services: assembleServiceActivity(rows.map((r) => ({ service: r.service as string, minute: new Date(r.minute as string).getTime() })), normalized),
      complete: true,
    };
  }

  async listSessions(params: ListSessionsParams): Promise<ListSessionsResult> {
    // RangeError for a bad limit, range or cursor before any query; the
    // limit is clamped to SESSIONS_MAX_LIMIT.
    const normalized = normalizeListSessionsParams(params);
    const cursor = normalized.cursor !== undefined ? decodeSessionCursor(normalized.cursor) : null;
    const native = this.translator.translateListSessions(normalized, normalized.limit, cursor);
    const result = await this.runQuery(native.query as string, native.parameters);
    const single = Array.isArray(normalized.projectId) ? null : normalized.projectId;
    const sessions: SessionSummary[] = result.rows.slice(0, normalized.limit).map((row) => ({
      projectId: single ?? String(row.project_id),
      sessionId: row.session_id as string,
      service: row.service as string,
      firstEvent: row.first_event as Date,
      lastEvent: row.last_event as Date,
      eventCount: Number(row.event_count),
      errorCount: Number(row.error_count),
    }));
    if (result.rows.length <= normalized.limit) return { sessions };
    const last = sessions[sessions.length - 1];
    return { sessions, nextCursor: encodeSessionCursor(last.lastEvent, last.sessionId, last.projectId) };
  }

  async hasSessions(params: HasSessionsParams): Promise<boolean> {
    assertTimeRange(params.from, params.to);
    const native = this.translator.translateHasSessions(params);
    const result = await this.runQuery(native.query as string, native.parameters);
    return result.rows.length > 0;
  }

  async distinct(params: DistinctParams): Promise<DistinctResult> {
    const start = Date.now();

    // Skip-Scan Optimization for indexed fields (service, level)
    // This provides massive performance gains (100x+) on large datasets by jumping
    // through the index instead of scanning all matching rows.
    // Skip-scan only when no extra filters are present (service/level/filters would require CTE changes)
    if (
      (params.field === 'service' || params.field === 'level') &&
      params.projectId &&
      params.from &&
      params.to &&
      !params.service &&
      !params.level &&
      !params.filters
    ) {
      try {
        const fieldName = params.field; // safe, validated above
        const projectIds = Array.isArray(params.projectId) ? params.projectId : [params.projectId];

        // Honor the exclusive-bound flags so this fast path matches the standard
        // distinct path (operators are not user input).
        const fromOp = params.fromExclusive ? '>' : '>=';
        const toOp = params.toExclusive ? '<' : '<=';

        // Use a recursive CTE to jump through the b-tree index
        // ORDER BY field only (not project_id) so we get the globally smallest value first
        const query = `
          WITH RECURSIVE t AS (
             (SELECT ${fieldName} AS value FROM ${this.schema}.${this.tableName}
              WHERE project_id = ANY($1) AND time ${fromOp} $2 AND time ${toOp} $3
              ORDER BY ${fieldName}, time DESC LIMIT 1)
             UNION ALL
             SELECT (SELECT ${fieldName} AS value FROM ${this.schema}.${this.tableName}
                     WHERE project_id = ANY($1) AND time ${fromOp} $2 AND time ${toOp} $3 AND ${fieldName} > t.value
                     ORDER BY ${fieldName}, time DESC LIMIT 1)
             FROM t
             WHERE t.value IS NOT NULL
          )
          SELECT value FROM t WHERE value IS NOT NULL LIMIT $4;
        `;

        const limit = params.limit ?? 1000;
        const result = await this.runQuery(query, [projectIds, params.from, params.to, limit]);

        return {
          values: result.rows.map((row) => row.value as string).filter((v) => v != null && v !== ''),
          executionTimeMs: Date.now() - start,
        };
      } catch (err) {
        console.warn('[Reservoir] Skip-Scan CTE failed, falling back to standard distinct:', err);
        // Fallback to standard distinct logic if CTE fails
      }
    }

    const native = this.translator.translateDistinct(params);
    const result = await this.runQuery(native.query as string, native.parameters);
    return {
      values: result.rows.map((row: Record<string, unknown>) => row.value as string).filter((v) => v != null && v !== ''),
      executionTimeMs: Date.now() - start,
    };
  }

  async topValues(params: TopValuesParams): Promise<TopValuesResult> {
    const start = Date.now();
    const native = this.translator.translateTopValues(params);
    const result = await this.runQuery(native.query as string, native.parameters);
    return {
      values: result.rows.map((row: Record<string, unknown>) => ({
        value: row.value as string,
        count: Number(row.count),
        // Spread so callers that did not ask for it get objects without the key.
        ...(row.last_seen != null
          ? {
              lastSeen:
                row.last_seen instanceof Date
                  ? row.last_seen.toISOString()
                  : new Date(row.last_seen as string).toISOString(),
            }
          : {}),
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  async deleteByTimeRange(params: DeleteByTimeRangeParams): Promise<DeleteResult> {
    const start = Date.now();
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const first = await this.lowerBound(this.tableName, pids, params.from, params.to);
    if (!first) return { deleted: 0, executionTimeMs: Date.now() - start };
    const deleted = await this.deleteRange(this.tableName, first, params.to, (from, to) => {
      const native = this.translator.translateDelete({ ...params, from, to });
      return { sql: native.query as string, values: native.parameters ?? [] };
    });
    return { deleted, executionTimeMs: Date.now() - start };
  }

  /**
   * The lower bound of a delete: `from`, or without one the first time the
   * projects have in the table up to `to` (a row of year 1 or 1960 included);
   * null when there is nothing to delete.
   */
  private async lowerBound(table: string, pids: string[], from: Date | undefined, to: Date): Promise<Date | null> {
    if (from) return from;
    const { rows } = await this.runQuery(
      `SELECT MIN(time) AS first FROM ${this.schema}.${table} WHERE project_id = ANY($1) AND time <= $2`,
      [pids, to.toISOString()],
    );
    return rows[0]?.first ? new Date(rows[0].first) : null;
  }

  /** deleteTimeRange of one table: `statement` builds `DELETE FROM <table> WHERE ...` for a piece of the range. */
  private deleteRange(
    table: string,
    from: Date,
    to: Date,
    statement: (from: Date, to: Date) => { sql: string; values: unknown[] },
    execute: (run: (sql: string, values: unknown[]) => Promise<pg.QueryResult>, sql: string, values: unknown[]) => Promise<number> = async (run, sql, values) =>
      Number((await run(sql, values)).rowCount ?? 0),
  ): Promise<number> {
    const prefix = `DELETE FROM ${this.schema}.${table} `;
    return deleteTimeRange(
      {
        run: async (a, b, lifted) => {
          const { sql, values } = statement(a, b);
          return this.inTransaction(async (run) => {
            await run(WHOLE_DELETE_SQL);
            if (lifted) await run("SELECT set_config('timescaledb.max_tuples_decompressed_per_dml_transaction', '0', true)");
            return execute(run, sql, values.map(isoTime));
          });
        },
        extent: async (a, b) => {
          const { sql, values: raw } = statement(a, b);
          const values = raw.map(isoTime);
          if (!sql.startsWith(prefix)) throw new Error(`Unexpected delete statement for ${table}`);
          const { rows } = await this.runQuery(
            `SELECT COUNT(*) AS n, MIN(time) AS first, MAX(time) AS last FROM ${this.schema}.${table} ${sql.slice(prefix.length)}`,
            values,
          );
          const n = Number(rows[0]?.n ?? 0);
          return n === 0 ? null : { rows: n, first: new Date(rows[0].first), last: new Date(rows[0].last) };
        },
      },
      from,
      to,
    );
  }

  async purgeProject(projectId: string): Promise<DeleteResult> {
    const start = Date.now();
    const s = this.schema;
    // Spans with their trace summaries and their span and trace totals, from
    // the first span there is (year 1 included) to whatever is the last.
    let deleted = (await this.deleteSpansByTimeRange({ projectId, to: PURGE_END })).deleted;
    // The other tables between the first and the last time the project
    // actually has there, so deleteRange cuts the compressed part into pieces
    // as usual and a row of year 1 or 2150 is not missed. Exemplars before
    // their metrics.
    for (const table of [this.tableName, 'metric_exemplars', 'metrics']) {
      const { rows } = await this.runQuery(
        `SELECT MIN(time) AS first, MAX(time) AS last FROM ${s}.${table} WHERE project_id = $1`,
        [projectId],
      );
      if (!rows[0]?.first) continue;
      const first = new Date(rows[0].first);
      // Milliseconds: one more so the microseconds of the last row are in.
      const last = new Date(new Date(rows[0].last).getTime() + 1);
      const n = await this.deleteRange(table, first, last, (a, b) => ({
        sql: `DELETE FROM ${s}.${table} WHERE project_id = $1 AND time >= $2 AND time <= $3`,
        values: [projectId, a, b],
      }));
      if (table !== 'metric_exemplars') deleted += n;
    }
    // Summaries left without spans (a trace whose spans were deleted apart).
    await this.runQuery(`DELETE FROM ${s}.traces WHERE project_id = $1`, [projectId]);
    return { deleted, executionTimeMs: Date.now() - start };
  }

  async dropOlderThan(cutoff: Date): Promise<DeleteResult> {
    const start = Date.now();
    const s = this.schema;
    // Whole chunks only: no decompression, no row deletes. A table that is not
    // a hypertable in this schema (or has no chunk old enough) is skipped; any
    // other failure is reported, after the other tables had their turn.
    let failed: unknown;
    const attempt = async (work: () => Promise<unknown>): Promise<void> => {
      try {
        await work();
      } catch (err) {
        // TS001: not a hypertable; 42P01: no such table; 42883: no TimescaleDB.
        if (!['TS001', '42P01', '42883'].includes(String(sqlState(err)))) failed ??= err;
      }
    };
    for (const table of [this.tableName, 'spans', 'metrics', 'metric_exemplars']) {
      const drop = (run: (sql: string, params?: unknown[]) => Promise<unknown>) =>
        run(`SELECT drop_chunks('${s}.${table}'::regclass, older_than => $1::timestamptz)`, [cutoff]);
      if (table !== 'spans') {
        await attempt(() => drop((sql, params) => this.runQuery(sql, params)));
        continue;
      }
      try {
        // The totals go in the same transaction as their spans.
        await this.inTransaction(async (run) => {
          await run(this.spanTotalsWaitSql);
          await run(lockSpanTotalsSql(s));
          await drop(run);
          await run(forgetDroppedHoursSql(s), [s]);
        });
      } catch {
        // Without the totals: the spans must go, and the next refresh forgets the hours without a chunk.
        await attempt(() => drop((sql, params) => this.runQuery(sql, params)));
      }
    }
    const traces = await this.runQuery(`DELETE FROM ${s}.traces WHERE end_time < $1`, [cutoff]);
    if (failed) throw failed;
    return { deleted: Number(traces.rowCount ?? 0), executionTimeMs: Date.now() - start };
  }

  getCapabilities(): EngineCapabilities {
    return {
      engine: 'timescale',
      supportsFullTextSearch: true,
      supportsAggregations: true,
      supportsStreaming: true,
      supportsTransactions: true,
      maxBatchSize: 10000,
      nativeCompression: true,
      nativeTiering: false,
      supportedOperators: ['=', '!=', '>', '>=', '<', '<=', 'in', 'not in', 'like', 'not like'],
      supportedIntervals: ['1m', '5m', '15m', '1h', '6h', '1d', '1w'],
    };
  }

  async getSegments(_startTime: Date, _endTime: Date): Promise<StorageSegment[]> {
    return [];
  }

  private getPool(): pg.Pool {
    if (!this.pool) {
      throw new Error('Not connected. Call connect() first.');
    }
    return this.pool;
  }

  /**
   * One statement of a log read. With a user regex it runs under the analytics
   * time limit: statement_timeout stops PostgreSQL inside a value too.
   */
  private logRead(params: LogFilterParams, sql: string, values?: unknown[]): Promise<pg.QueryResult> {
    const ms = readLimitMs(this.options.analyticsTimeoutMs, params.expression);
    return guardRegexRead('timescale', params.expression, ms, (hasRegex) =>
      hasRegex ? this.withTimedClient((run) => run(sql, values), 'BEGIN', ms) : this.runQuery(sql, values),
    );
  }

  private async runQuery(sql: string, params?: unknown[]): Promise<pg.QueryResult> {
    const pool = this.getPool();
    const final = ctxComment() + sql;
    return params ? pool.query(final, params as any[]) : pool.query(final);
  }

  private async inTransaction<T>(work: (run: (sql: string, params?: unknown[]) => Promise<pg.QueryResult>) => Promise<T>): Promise<T> {
    const client = await this.getPool().connect();
    let broken: Error | undefined;
    // A connection the server ends between two statements must not end the process: the next statement fails.
    const ended = (err: Error) => { broken = err; };
    client.on?.('error', ended);
    try {
      await client.query('BEGIN');
      const result = await work((sql, params = []) => client.query(ctxComment() + sql, params as any[]));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
      }
      throw err;
    } finally {
      client.off?.('error', ended);
      client.release(broken);
    }
  }

  /**
   * Writes a batch, all of it or none: rejects when nothing was stored. When
   * the database refuses the batch for what a row contains, the rows known to
   * be refused are left out and the others written again; when it still
   * refuses it, the guilty rows are looked for, the suspects apart. `unstored` lists the ones left
   * out, `rows` are those of the others in the order of the batch. Whatever is
   * stored is stored in one transaction, so that an error halfway leaves
   * nothing behind that a second try would store twice.
   */
  private async writeRows<T extends object>(
    records: T[],
    rules: RowRules<T>,
    write: (run: Run, records: T[]) => Promise<any[]>,
    /** The write is more than one statement. */
    inTransaction = false,
  ): Promise<{ rows: any[]; unstored: UnstoredRow[] }> {
    const unstored: UnstoredRow[] = [];
    /** Positions still to write. */
    let open = records.map((_, i) => i);
    let unlimited = false;
    const transaction = <R>(work: (run: Run) => Promise<R>) =>
      this.inTransaction(async (run) => {
        if (unlimited) await run(NO_DECOMPRESSION_LIMIT_SQL);
        return work(run);
      });

    for (;;) {
      const part = open.length === records.length ? records : open.map((i) => records[i]);
      try {
        const rows = inTransaction || unlimited
          ? await transaction((run) => write(run, part))
          : await write((sql, params) => this.runQuery(sql, params), part);
        return { rows, unstored };
      } catch (err) {
        const code = sqlState(err);
        if (code === DECOMPRESSION_LIMIT && !unlimited) {
          unlimited = true;
          continue;
        }
        if (!isRefusedRow(err)) throw err;
        const guilty = new Set(open.length === 1 ? open : open.filter((i) => rules.bad(records[i], code) || this.refusedRows.has(records[i])));
        if (guilty.size === 0) break;
        for (const index of guilty) unstored.push({ index, refused: true });
        open = open.filter((i) => !guilty.has(i));
        if (open.length === 0) return { rows: [], unstored };
      }
    }

    const suspects = new Set(open.filter((i) => rules.suspect(records[i])));
    const order = [...open.filter((i) => !suspects.has(i)), ...suspects];
    return transaction(async (run) => {
      const written: Array<{ position: number; row: any }> = [];
      const accepts = async (from: number, to: number): Promise<boolean> => {
        const positions = order.slice(from, to);
        await run('SAVEPOINT part');
        try {
          const rows = await write(run, positions.map((i) => records[i]));
          rows.forEach((row, n) => written.push({ position: positions[n], row }));
        } catch (err) {
          if (!isRefusedRow(err)) throw err;
          await run('ROLLBACK TO SAVEPOINT part');
          return false;
        }
        await run('RELEASE SAVEPOINT part');
        return true;
      };
      const found = await findRefused(order.length, accepts, {
        suspectsFrom: order.length - suspects.size,
        onRefused: (n) => this.refusedRows.add(records[order[n]]),
      });
      return {
        rows: written.sort((a, b) => a.position - b.position).map(({ row }) => row),
        unstored: [...unstored, ...found.map((row) => ({ ...row, index: order[row.index] }))],
      };
    });
  }

  /**
   * Runs the reads of one call under the analytics time limit, one after the
   * other on one pooled client: a call never holds more than one connection
   * of a pool it shares with everything else. The limit is a transaction
   * local statement_timeout set with a bound parameter, so it applies to each
   * read on its own and neither the pool default nor other queries are
   * affected; 0 lifts the limit of the pool as well. A statement timeout
   * rejects with QueryTimeoutError.
   */
  private async withTimedClient<T>(
    read: (run: TimedRun) => Promise<T>,
    begin = 'BEGIN',
    ms = this.options.analyticsTimeoutMs ?? ANALYTICS_TIMEOUT_MS,
  ): Promise<T> {
    const client = await this.getPool().connect();
    let broken: Error | undefined;
    const ended = (err: Error) => { broken = err; }; // as in inTransaction
    client.on?.('error', ended);
    try {
      await client.query(begin);
      await client.query("SELECT set_config('statement_timeout', $1, true)", [String(ms > 0 ? Math.ceil(ms) : 0)]);
      const result = await read((sql, params = []) => client.query(ctxComment() + sql, params as any[]));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        // The original error is the one worth reporting; this one tells the
        // pool to drop the connection instead of reusing it.
        broken = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
      }
      throw asQueryTimeout(err, ms, 'timescale') ?? err;
    } finally {
      client.off?.('error', ended);
      client.release(broken);
    }
  }

  /** One read under the analytics time limit (withTimedClient). */
  private runTimed(sql: string, params: unknown[]): Promise<pg.QueryResult> {
    return this.withTimedClient((run) => run(sql, params));
  }

  private buildInsertQuery(logs: LogRecord[], returning = false): { query: string; values: unknown[] } {
    const s = this.schema;
    const t = this.tableName;
    // Use the id-path if ANY log carries an id (not just the first): a mixed batch
    // must not push `undefined` into the id array. Missing ids are generated so the
    // UNNEST arrays stay aligned and provided ids are preserved.
    const hasIds = logs.length > 0 && logs.some((l) => l.id != null);

    const ids: string[] = [];
    const times: Date[] = [];
    // null for a text that is missing: the database refuses that row, not the batch.
    const projectIds: (string | null)[] = [];
    const services: (string | null)[] = [];
    const levels: (string | null)[] = [];
    const messages: (string | null)[] = [];
    const metadatas: (string | null)[] = [];
    const traceIds: (string | null)[] = [];
    const spanIds: (string | null)[] = [];
    const sessionIds: (string | null)[] = [];

    for (const log of logs) {
      if (hasIds) ids.push(log.id ?? randomUUID());
      times.push(log.time);
      projectIds.push(textParam(log.projectId));
      services.push(textParam(log.service));
      levels.push(textParam(log.level));
      messages.push(textParam(log.message));
      metadatas.push(jsonParam(log.metadata));
      traceIds.push(textParam(log.traceId));
      spanIds.push(textParam(log.spanId));
      sessionIds.push(textParam(log.sessionId));
    }

    let query: string;
    let values: unknown[];
    const pidType = this.options.projectIdType === 'uuid' ? 'uuid' : 'text';

    if (hasIds) {
      query = `INSERT INTO ${s}.${t} (id, time, project_id, service, level, message, metadata, trace_id, span_id, session_id) SELECT * FROM UNNEST($1::uuid[], $2::timestamptz[], $3::${pidType}[], $4::text[], $5::text[], $6::text[], $7::jsonb[], $8::text[], $9::text[], $10::text[])`;
      values = [ids, times, projectIds, services, levels, messages, metadatas, traceIds, spanIds, sessionIds];
    } else {
      query = `INSERT INTO ${s}.${t} (time, project_id, service, level, message, metadata, trace_id, span_id, session_id) SELECT * FROM UNNEST($1::timestamptz[], $2::${pidType}[], $3::text[], $4::text[], $5::text[], $6::jsonb[], $7::text[], $8::text[], $9::text[])`;
      values = [times, projectIds, services, levels, messages, metadatas, traceIds, spanIds, sessionIds];
    }

    if (returning) {
      query += ' RETURNING *';
    }

    return { query, values };
  }

  // =========================================================================
  // Span & Trace Operations
  // =========================================================================

  /**
   * A span that is already there for the same project counts as stored (its
   * first answer was lost, or a part of the request failed after it) and is
   * listed in `repeated`. The key of the table has no project: one that is
   * there for another project is left out with the reason `id_taken`.
   */
  async ingestSpans(spans: SpanRecord[]): Promise<IngestSpansResult> {
    if (spans.length === 0) return { ingested: 0, failed: 0, durationMs: 0, repeated: [] };

    const start = Date.now();
    const left: UnstoredRow[] = [];
    const repeated: number[] = [];
    /** Positions not known to be there. */
    let open = spans.map((_, i) => i);
    try {
      let mark = !(await this.writesUnmarked());
      for (let round = 1; open.length > 0; round++) {
        const part = open.length === spans.length ? spans : open.map((i) => spans[i]);
        try {
          const { unstored } = await this.writeRows(part, spanRules(this.uuidProjects), async (run, records) => {
            const { query, values } = this.buildSpanInsert(records, mark);
            return (await run(query, values)).rows;
          });
          left.push(...unstored.map((row) => ({ ...row, index: open[row.index] })));
          break;
        } catch (err) {
          if (mark && isSpanTotalsError(err)) {
            // Spans are worth more than their totals: the hours stored without a change are found by the check of refreshSpanTotals.
            mark = false;
            continue;
          }
          if (!isRepeated(err) || round > MAX_CONFLICT_ROUNDS) throw err;
          const there = await this.findSpans(part);
          if (there.size === 0) throw err;
          for (const [i, own] of there) {
            if (own) repeated.push(open[i]);
            else left.push({ index: open[i], refused: true, reason: 'id_taken' });
          }
          open = open.filter((_, i) => !there.has(i));
        }
      }
      return { ...storedExcept(spans.length, left, start), repeated: repeated.sort((a, b) => a - b) };
    } catch (err) {
      return notStored(spans.length, err, start);
    }
  }

  /**
   * The spans of a batch whose time and id are taken, by position: true when
   * by the same project. The second of two in the batch itself is one too.
   */
  private async findSpans(spans: SpanRecord[]): Promise<Map<number, boolean>> {
    const found = new Map<number, boolean>();
    const usable = spans.map((_, i) => i).filter((i) => !noTime(spans[i].time) && !(this.uuidProjects && notUuid(spans[i].projectId)));
    if (usable.length === 0) return found;
    const times = usable.map((i) => spans[i].time);
    // The bounds let the planner leave out the other chunks.
    const byTime = [...times].sort((a, b) => Number(a) - Number(b));
    const { rows } = await this.runQuery(
      `SELECT i.n::int AS n, bool_or(s.project_id = i.project_id) AS own
       FROM UNNEST($1::timestamptz[], $2::text[], $3::${this.uuidProjects ? 'uuid' : 'text'}[]) WITH ORDINALITY AS i(time, span_id, project_id, n)
       JOIN ${this.schema}.spans s ON s.time = i.time AND s.span_id = i.span_id
       WHERE s.time >= $4 AND s.time <= $5
       GROUP BY i.n`,
      [times, usable.map((i) => storableText(spans[i].spanId)), usable.map((i) => spans[i].projectId), byTime[0], byTime[byTime.length - 1]],
    );
    for (const row of rows) found.set(usable[Number(row.n) - 1], row.own === true);

    const first = new Map<string, string>();
    for (const i of usable) {
      if (found.has(i)) continue;
      const key = `${new Date(spans[i].time).getTime()}|${storableText(spans[i].spanId)}`;
      const project = first.get(key);
      if (project === undefined) first.set(key, spans[i].projectId);
      else found.set(i, project === spans[i].projectId);
    }
    return found;
  }

  /** `mark` notes the hours of late spans in the statement of the spans: no moment in which the totals of an hour look complete without them. */
  private buildSpanInsert(spans: SpanRecord[], mark: boolean): { query: string; values: unknown[] } {
    const s = this.schema;

    const times: Date[] = [];
    const spanIds: (string | null)[] = [];
    const traceIds: (string | null)[] = [];
    const parentSpanIds: (string | null)[] = [];
    const orgIds: (string | null)[] = [];
    const projectIds: string[] = [];
    const serviceNames: (string | null)[] = [];
    const operationNames: (string | null)[] = [];
    const startTimes: Date[] = [];
    const endTimes: Date[] = [];
    const durations: number[] = [];
    const kinds: (string | null)[] = [];
    const statusCodes: (string | null)[] = [];
    const statusMessages: (string | null)[] = [];
    const attributesJsons: (string | null)[] = [];
    const eventsJsons: (string | null)[] = [];
    const linksJsons: (string | null)[] = [];
    const resourceAttrsJsons: (string | null)[] = [];
    const scopeNames: (string | null)[] = [];
    const scopeVersions: (string | null)[] = [];
    const sampleWeights: (number | null)[] = [];
    const durationsUs: (number | null)[] = [];

    for (const span of spans) {
      times.push(span.time);
      spanIds.push(textParam(span.spanId));
      traceIds.push(textParam(span.traceId));
      parentSpanIds.push(textParam(span.parentSpanId));
      orgIds.push(span.organizationId ?? null);
      projectIds.push(span.projectId);
      serviceNames.push(textParam(span.serviceName));
      operationNames.push(textParam(span.operationName));
      startTimes.push(span.startTime);
      endTimes.push(span.endTime);
      durations.push(int4(span.durationMs));
      kinds.push(textParam(span.kind));
      statusCodes.push(textParam(span.statusCode));
      statusMessages.push(span.statusMessage ? storableText(span.statusMessage) : null);
      attributesJsons.push(jsonParam(span.attributes));
      eventsJsons.push(jsonParam(span.events));
      linksJsons.push(jsonParam(span.links));
      resourceAttrsJsons.push(jsonParam(span.resourceAttributes));
      scopeNames.push(span.scopeName ? storableText(span.scopeName) : null);
      scopeVersions.push(span.scopeVersion ? storableText(span.scopeVersion) : null);
      sampleWeights.push(span.sampleWeight ?? null);
      durationsUs.push(spanDurationUs(span) ?? null);
    }

    const projectIdArray = `${this.options.projectIdType === 'uuid' ? 'uuid' : 'text'}[]`;
    const insert = `INSERT INTO ${s}.spans (
        time, span_id, trace_id, parent_span_id, organization_id, project_id,
        service_name, operation_name, start_time, end_time, duration_ms,
        kind, status_code, status_message, attributes, events, links, resource_attributes,
        scope_name, scope_version, sample_weight, duration_us
      )
      SELECT * FROM UNNEST(
        $1::timestamptz[], $2::text[], $3::text[], $4::text[], $5::uuid[], $6::${projectIdArray},
        $7::text[], $8::text[], $9::timestamptz[], $10::timestamptz[], $11::integer[],
        $12::text[], $13::text[], $14::text[], $15::jsonb[], $16::jsonb[], $17::jsonb[], $18::jsonb[],
        $19::text[], $20::text[], $21::float8[], $22::bigint[]
      )`;
    const values = [times, spanIds, traceIds, parentSpanIds, orgIds, projectIds,
       serviceNames, operationNames, startTimes, endTimes, durations,
       kinds, statusCodes, statusMessages, attributesJsons, eventsJsons, linksJsons, resourceAttrsJsons,
       scopeNames, scopeVersions, sampleWeights, durationsUs];
    return {
      query: mark ? `WITH ${markLateSpansSql(s, `$6::${projectIdArray}`, '$1::timestamptz[]')} ${insert}` : insert,
      values,
    };
  }

  async upsertTraces(traces: TraceRecord[]): Promise<UpsertTracesResult> {
    // One multi-row upsert on the (trace_id, project_id) primary key per chunk.
    // ON CONFLICT cannot touch the same row twice in one statement, so repeated
    // traces of the call are merged first. Postgres serializes the per-row merge
    // against concurrent batches: span_count accumulates, the window widens
    // with LEAST/GREATEST and known root names are never cleared.
    // Rows are locked in statement order: a fixed (project, trace) order keeps
    // two concurrent batches with the same traces from deadlocking.
    const rows = collapseTraceSummaries(traces).sort((a, b) =>
      a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : a.traceId < b.traceId ? -1 : a.traceId > b.traceId ? 1 : 0);
    let refused = 0;
    for (let i = 0; i < rows.length; i += TRACE_UPSERT_CHUNK) {
      const chunk = rows.slice(i, i + TRACE_UPSERT_CHUNK);
      // A summary the table cannot hold costs only itself: its spans are stored already.
      const { unstored } = await this.writeRows(
        chunk,
        traceRules,
        async (run, part) => (await run(...this.buildTraceUpsert(part))).rows,
      );
      refused += unstored.length;
    }
    await this.recountSpans(rows.filter((trace) => trace.recount));
    return { refused };
  }

  private buildTraceUpsert(traces: TraceRecord[]): [sql: string, values: unknown[]] {
    const s = this.schema;
    const values: unknown[] = [];
    const tuples = traces.map((trace, r) => {
      values.push(
        textParam(trace.traceId), trace.organizationId ?? null, trace.projectId, textParam(trace.serviceName),
        textParam(trace.rootServiceName), textParam(trace.rootOperationName),
        trace.startTime, trace.endTime, int4(trace.durationMs), trace.spanCount, trace.error,
      );
      const b = r * 11;
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9}, $${b + 10}, $${b + 11})`;
    });
    return [
      `INSERT INTO ${s}.traces (
          trace_id, organization_id, project_id, service_name, root_service_name, root_operation_name,
          start_time, end_time, duration_ms, span_count, error
        ) VALUES ${tuples.join(', ')}
        ON CONFLICT (trace_id, project_id) DO UPDATE SET
          start_time = LEAST(${s}.traces.start_time, EXCLUDED.start_time),
          end_time = GREATEST(${s}.traces.end_time, EXCLUDED.end_time),
          duration_ms = GREATEST(${INT4_MIN}, LEAST(${INT4_MAX}, EXTRACT(EPOCH FROM (
            GREATEST(${s}.traces.end_time, EXCLUDED.end_time) - LEAST(${s}.traces.start_time, EXCLUDED.start_time)
          )) * 1000))::integer,
          span_count = LEAST(${INT4_MAX}, ${s}.traces.span_count::bigint + EXCLUDED.span_count)::integer,
          error = ${s}.traces.error OR EXCLUDED.error,
          root_service_name = COALESCE(EXCLUDED.root_service_name, ${s}.traces.root_service_name),
          root_operation_name = COALESCE(EXCLUDED.root_operation_name, ${s}.traces.root_operation_name)`,
      values,
    ];
  }

  /**
   * Traces with spans that were there before their batch: whether those were
   * already in the summary is not known, so their number is read from the
   * spans. When this fails the batch is sent again and ends here again.
   *
   * The summaries are locked first, and the spans counted by a later statement:
   * a batch that added its own meanwhile is then in the count, and one that
   * waits adds them after it. One whose spans are stored and whose summary is
   * still to come is counted twice, as nothing tells it apart.
   */
  private async recountSpans(traces: TraceRecord[]): Promise<void> {
    if (traces.length === 0) return;
    const s = this.schema;
    const project = this.uuidProjects ? 'uuid' : 'text';
    const params = [traces.map((t) => storableText(t.traceId)), traces.map((t) => t.projectId)];
    const wanted = `UNNEST($1::text[], $2::${project}[]) AS i(trace_id, project_id)`;
    await this.inTransaction(async (run) => {
      // In the order of the upsert, so that the two cannot deadlock.
      await run(
        `SELECT 1 FROM ${s}.traces t JOIN ${wanted} ON t.trace_id = i.trace_id AND t.project_id = i.project_id
         ORDER BY t.project_id, t.trace_id COLLATE "C" FOR UPDATE OF t`,
        params,
      );
      await run(
        `UPDATE ${s}.traces t SET span_count = LEAST(${INT4_MAX}, c.n)::integer
         FROM (
           SELECT i.trace_id, i.project_id, COUNT(*) AS n
           FROM ${wanted}
           JOIN ${s}.spans x ON x.trace_id = i.trace_id AND x.project_id = i.project_id
           GROUP BY 1, 2
         ) c
         WHERE t.trace_id = c.trace_id AND t.project_id = c.project_id AND t.span_count <> c.n`,
        params,
      );
    });
  }

  /** Count then page on one client under the analytics time limit (withTimedClient). */
  async querySpans(params: SpanQueryParams): Promise<SpanQueryResult> {
    const start = Date.now();
    const s = this.schema;
    const limit = params.limit ?? 50;
    const offset = params.offset ?? 0;

    // The client maps the 1.6 `operation` alias onto operationName; a
    // direct caller passing both gets both conditions (S12).
    const { conditions, values, nextIdx } = buildSpanConditions(params, 1);
    let idx = nextIdx;
    const where = `WHERE ${conditions.join(' AND ')}`;
    // Sort keys come from an allowlist, never from the caller's string.
    const orderBy = spanOrderSql(params);

    const { total, rows } = await this.withTimedClient(async (run) => {
      const countResult = await run(`SELECT COUNT(*)::int AS count FROM ${s}.spans ${where}`, values);
      const counted: number = countResult.rows[0]?.count ?? 0;
      if (counted <= offset) return { total: counted, rows: [] };
      const result = await run(
        `SELECT ${params.omitEventsAndLinks ? SPAN_LIST_COLUMNS : '*'} FROM ${s}.spans ${where}
       ${orderBy}
       LIMIT $${idx++} OFFSET $${idx++}`,
        [...values, limit, offset],
      );
      return { total: counted, rows: result.rows };
    });

    return {
      spans: rows.map(mapRowToSpanRecord),
      total,
      hasMore: offset + rows.length < total,
      limit,
      offset,
      executionTimeMs: Date.now() - start,
    };
  }

  async getSpansByTraceId(traceId: string, projectId: string | string[], opts?: { limit?: number }): Promise<SpanRecord[]> {
    const s = this.schema;
    const values: unknown[] = [traceId, Array.isArray(projectId) ? projectId : [projectId]];
    let limitSql = '';
    if (opts?.limit !== undefined) {
      values.push(opts.limit);
      limitSql = ' LIMIT $3';
    }
    // A span id stored more than once (a retried export, a client that reuses
    // ids) reads once: the copy stored last, then the one that ends last.
    const result = await this.runQuery(
      `SELECT * FROM (
         SELECT DISTINCT ON (span_id) * FROM ${s}.spans WHERE trace_id = $1 AND project_id = ANY($2)
         ORDER BY span_id, created_at DESC, end_time DESC
       ) d ORDER BY start_time ASC, span_id COLLATE "C" ASC${limitSql}`,
      values,
    );
    return result.rows.map(mapRowToSpanRecord);
  }

  /**
   * Count then page on one client under the analytics time limit
   * (withTimedClient). With skipTotal only the page runs, one row over the
   * limit to know whether another page exists.
   */
  async queryTraces(params: TraceQueryParams): Promise<TraceQueryResult | TraceQueryResultWithoutTotal> {
    const start = Date.now();
    const s = this.schema;
    const limit = params.limit ?? 50;
    const offset = params.offset ?? 0;

    const { conditions, values, nextIdx } = buildTraceConditions(params, 1, s);
    const where = `WHERE ${conditions.join(' AND ')}`;

    const { total, rows } = await this.withTraceTotals(params.skipTotal ? null : params, async (run, totals) => {
      const count = traceCountSql(s, params, totals);
      const countResult = params.skipTotal ? null : await run(count.query as string, count.parameters);
      const counted: number | undefined = countResult ? Number(countResult.rows[0]?.count ?? 0) : undefined;
      if (counted !== undefined && counted <= offset) return { total: counted, rows: [] };
      // With a LIMIT the planner walks the traces from the newest and probes the
      // spans of each, hoping to stop early. When the count says the page takes
      // every match there is no early stop, and a rare attribute would probe all
      // the traces of the range: find the matches first, as the count did.
      const takesAll = counted !== undefined && counted <= offset + limit && isTraceSpanMatchActive(params);
      const source = takesAll
        ? `WITH matching AS MATERIALIZED (SELECT * FROM ${s}.traces ${where}) SELECT * FROM matching`
        : `SELECT * FROM ${s}.traces ${where}`;
      const result = await run(
        `${source}
       ${traceOrderSql(params)}
       LIMIT $${nextIdx} OFFSET $${nextIdx + 1}`,
        [...values, params.skipTotal ? limit + 1 : limit, offset],
      );
      return { total: counted, rows: result.rows };
    });

    if (total === undefined) {
      return {
        traces: rows.slice(0, limit).map(mapRowToTraceRecord),
        hasMore: rows.length > limit,
        limit,
        offset,
        executionTimeMs: Date.now() - start,
      };
    }
    return {
      traces: rows.map(mapRowToTraceRecord),
      total,
      hasMore: offset + rows.length < total,
      limit,
      offset,
      executionTimeMs: Date.now() - start,
    };
  }

  /** The three facet reads in sequence on one client, each under the analytics time limit (withTimedClient). */
  async getTraceFacets(params: TraceFacetParams): Promise<TraceFacets> {
    const limit = params.limit ?? TRACE_FACETS_DEFAULT_LIMIT;
    const scopes = traceFacetScopes(params);
    const { limit: _limit, ...scope } = params;
    const { status, services, operations } = await this.withTraceTotals(scope, async (query, totals) => {
      const run = async (facet: TraceFacetKind) => {
        const native = traceFacetSql(this.schema, scopes[facet], facet, limit, totals);
        return (await query(native.query as string, native.parameters)).rows as { value: unknown; n: number }[];
      };
      return { status: await run('status'), services: await run('services'), operations: await run('operations') };
    });
    return {
      status: {
        error: status.filter((r) => r.value === true).reduce((sum, r) => sum + Number(r.n), 0),
        ok: status.filter((r) => r.value !== true).reduce((sum, r) => sum + Number(r.n), 0),
      },
      services: services.map((r) => ({ value: String(r.value), count: Number(r.n) })),
      operations: operations.map((r) => ({ value: String(r.value), count: Number(r.n) })),
    };
  }

  /**
   * Top groups, the group count, the percentiles of those groups (unless the
   * top query needed them) and their series, in sequence on one client, each
   * under the analytics time limit (withTimedClient); filters on `time`.
   */
  async aggregateSpans(params: SpanAggregateParams): Promise<SpanAggregateResult> {
    const normalized = normalizeSpanAggregateParams(params);
    const dimCount = normalized.groupBy.length;
    return this.withSpanTotals(spanTotalsScope(normalized), (totals) => this.withTimedClient(async (query) => {
      const run = async (native: NativeQuery) => (await query(native.query as string, native.parameters ?? [])).rows;
      const { top, total, percentilesIncluded } = spanAggregateSql(this.schema, normalized, totals);
      const topRows = await run(top);
      const totalRows = total ? await run(total) : null;
      const result = assembleSpanAggregate(topRows as SpanAggregateRow[], totalRows as { n: number }[] | null, dimCount, totals ? 'approximate' : 'exact');
      if (result.groups.length === 0) return result;

      const values = result.groups.map((g) => g.values);
      const { bucketSeconds } = normalized;
      let groups = result.groups;
      if (!percentilesIncluded) {
        groups = withSpanPercentiles(groups, await run(spanAggregatePercentilesSql(this.schema, normalized, values, totals)), dimCount);
      }
      if (bucketSeconds !== undefined) {
        const seriesRows = await run(spanAggregateSeriesSql(this.schema, { ...normalized, bucketSeconds }, values, totals));
        groups = attachSpanSeries(groups, spanSeriesPoints(seriesRows, dimCount));
      }
      return { ...result, groups };
    }));
  }

  /** The page and the group count under the analytics time limit (withTimedClient); filters on `time`. */
  async getSpanConversations(params: SpanConversationsParams): Promise<SpanConversationsResult> {
    const scope = normalizeSpanConversationsParams(params);
    const { list, total } = spanConversationsSql(this.schema, scope);
    return this.withTimedClient(async (query) => {
      const rows = (await query(list.query as string, list.parameters ?? [])).rows;
      const [count] = (await query(total.query as string, total.parameters ?? [])).rows;
      return { conversations: rows.map((row) => toSpanConversation(row, scope.projectId)), total: Number(count?.n ?? 0) };
    });
  }

  async getSpanConversationOpenings(params: SpanConversationOpeningsParams): Promise<SpanConversationOpening[]> {
    const { query: sql, parameters } = spanConversationOpeningsSql(this.schema, params);
    return this.withTimedClient(async (query) => (await query(sql as string, parameters ?? [])).rows.map(toSpanConversationOpening));
  }

  async getSpanTokenUsage(params: SpanTokenUsageParams): Promise<SpanTokenUsage[]> {
    const scope = normalizeSpanTokenUsageParams(params);
    if (scope.conversationIds.length === 0) return [];
    const { query: sql, parameters } = spanTokenUsageSql(this.schema, scope);
    return this.withTimedClient(async (query) => (await query(sql as string, parameters ?? [])).rows.map(toSpanTokenUsage));
  }

  async getSpanModels(params: SpanModelsParams): Promise<SpanModel[]> {
    const { query: sql, parameters } = spanModelsSql(this.schema, normalizeSpanModelsParams(params));
    return this.withTimedClient(async (query) => (await query(sql as string, parameters ?? [])).rows.map(toSpanModel));
  }

  /** The turns of one conversation under the analytics time limit (withTimedClient); filters on `time`. */
  async getSpanConversationTurns(params: SpanConversationTurnsParams): Promise<SpanConversationTurnsResult> {
    const scope = normalizeSpanConversationTurnsParams(params);
    const { turns, total } = spanConversationTurnsSql(this.schema, scope);
    return this.withTimedClient(async (query) => {
      const rows = (await query(turns.query as string, turns.parameters ?? [])).rows;
      const [row] = (await query(total.query as string, total.parameters ?? [])).rows;
      const summary = toSpanConversationSummary(row);
      return { turns: rows.map((r) => toSpanConversationTurn(r, scope.projectId)), total: summary?.turns ?? 0, summary };
    });
  }

  /** Heatmap cells under the analytics time limit (runTimed); filters on `time`. */
  async getSpanHeatmap(params: SpanHeatmapParams): Promise<SpanHeatmap> {
    const normalized = normalizeSpanHeatmapParams(params);
    const result = await this.withSpanTotals(spanTotalsScope(normalized), (totals) => {
      const native = spanHeatmapSql(this.schema, normalized, totals);
      return this.runTimed(native.query as string, native.parameters ?? []);
    });
    return {
      bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS],
      cells: result.rows.map((r) => ({
        time: new Date(Number(r.bucket_s) * 1000),
        bucket: Number(r.idx),
        count: Number(r.n),
        errorCount: Number(r.e),
      })),
      estimated: result.rows.some((r) => r.estimated === true),
    };
  }

  /** Rank counts under the analytics time limit (runTimed); filters on `time`. */
  async getSpanDurationRank(params: SpanDurationRankParams): Promise<SpanDurationRank> {
    const native = spanDurationRankSql(this.schema, normalizeSpanDurationRankParams(params));
    const row = (await this.runTimed(native.query as string, native.parameters ?? [])).rows[0];
    return { below: Number(row.below), equal: Number(row.equal), total: Number(row.total) };
  }

  /** Keys of the newest spans under the analytics time limit (runTimed); filters on `time`. */
  async getSpanAttributeKeys(params: SpanAttributeKeysParams): Promise<SpanAttributeKey[]> {
    const native = spanAttributeKeysSql(this.schema, normalizeSpanAttributeKeysParams(params));
    const result = await this.runTimed(native.query as string, native.parameters ?? []);
    return result.rows.map((r) => ({ key: String(r.key), source: r.source === 'resource' ? 'resource' : 'span', count: Number(r.n) }));
  }

  /** Trace totals under the analytics time limit (runTimed). */
  async getTraceStats(params: TraceStatsParams): Promise<TraceStatsResult> {
    const normalized = normalizeTraceStatsParams(params);
    const { rows: [row] } = await this.withTraceTotals(normalized, (run, totals) => {
      const native = traceStatsSql(this.schema, normalized, totals);
      return run(native.query as string, native.parameters ?? []);
    });
    return {
      total: Number(row.total),
      errorCount: Number(row.errors),
      spanCount: Number(row.spans ?? 0),
      avgDurationMs: Number(row.avg_ms ?? 0),
      maxDurationMs: Number(row.max_ms ?? 0),
    };
  }

  /** Trace counts per bucket under the analytics time limit (runTimed). */
  async getTraceVolume(params: TraceVolumeParams): Promise<TraceVolumeBucket[]> {
    const normalized = normalizeTraceVolumeParams(params);
    const result = await this.withTraceTotals(normalized, (run, totals) => {
      const native = traceVolumeSql(this.schema, normalized, totals);
      return run(native.query as string, native.parameters ?? []);
    });
    return result.rows.map((r) => ({
      time: new Date(Number(r.bucket_s) * 1000),
      total: Number(r.n),
      errors: Number(r.e),
    }));
  }

  async getTraceById(traceId: string, projectId: string | string[]): Promise<TraceRecord | null> {
    const s = this.schema;
    const result = await this.runQuery(
      `SELECT * FROM ${s}.traces WHERE trace_id = $1 AND project_id = ANY($2)`,
      [traceId, Array.isArray(projectId) ? projectId : [projectId]],
    );
    return mergeTraceSummaries(result.rows.map(mapRowToTraceRecord));
  }

  async getTraceServices(projectId: string | string[], from?: Date, to?: Date): Promise<string[]> {
    const s = this.schema;
    const conditions = [Array.isArray(projectId) ? 'project_id = ANY($1)' : 'project_id = $1'];
    const values: unknown[] = [Array.isArray(projectId) ? [...projectId] : projectId];
    let idx = 2;
    if (from) { conditions.push(`start_time >= $${idx++}`); values.push(from); }
    if (to) { conditions.push(`start_time <= $${idx++}`); values.push(to); }

    const result = await this.runQuery(
      `SELECT DISTINCT service_name FROM ${s}.traces WHERE ${conditions.join(' AND ')} ORDER BY service_name ASC`,
      values,
    );
    return result.rows
      .map((r) => r.service_name as string)
      .filter((v) => v != null && v !== '');
  }

  async getServiceDependencies(
    projectId: string | string[],
    from?: Date,
    to?: Date,
  ): Promise<ServiceDependencyResult> {
    const native = serviceDependenciesSql(this.schema, projectId, from, to);
    const result = await this.runQuery(native.query as string, native.parameters);
    return buildServiceDependencies(result.rows.map((row) => ({
      source: String(row.source_service),
      target: String(row.target_service),
      callCount: Number(row.call_count),
      estimated: row.estimated === true,
    })));
  }

  async getServiceHealthStats(
    projectId: string | string[],
    from?: Date,
    to?: Date,
  ): Promise<ServiceHealthStat[]> {
    const result = await this.withSpanTotals(spanTotalsScope({ projectId, from, to }), (totals) => {
      const native = serviceHealthSql(this.schema, projectId, from, to, totals);
      return this.runQuery(native.query as string, native.parameters);
    });

    return result.rows.map((r) => ({
      serviceName: r.service_name as string,
      totalCalls: Number(r.total_calls ?? 0),
      totalErrors: Number(r.total_errors ?? 0),
      avgLatencyMs: Number(r.avg_latency_ms ?? 0),
      p95LatencyMs: r.p95_latency_ms != null ? Number(r.p95_latency_ms) : null,
      ...(r.estimated ? { estimated: true as const } : {}),
    }));
  }

  /**
   * Per-operation stats over entry spans (S10, F3 contract). A non-empty
   * result of the default kinds proves entry spans exist; an empty one
   * means none are in scope, so the root spans answer instead. Explicit
   * kinds never fall back. One client, each read under the analytics time
   * limit (withTimedClient).
   */
  async getOperationStats(params: OperationStatsParams): Promise<OperationStat[]> {
    const normalized = normalizeOperationStatsParams(params);
    const p = { ...normalized, limit: normalized.limit ?? OPERATION_STATS_DEFAULT_LIMIT };
    return this.withSpanTotals(spanTotalsScope(p), (totals) => this.withTimedClient(async (query) => {
      const run = async (mode: EntryMode) => {
        const native = operationStatsSql(this.schema, p, mode, totals);
        const result = await query(native.query as string, native.parameters);
        return operationStatRows(result.rows as OperationStatRow[]);
      };
      if (normalized.kinds === 'all') return run('all');
      const rows = await run('kinds');
      if (rows.length > 0 || normalized.kinds !== undefined) return rows;
      if (normalized.operationExact !== undefined) {
        // The entry selection is decided on the scope, before the operation filter.
        const probe = entryProbeSql(this.schema, p, totals);
        const found = await query(probe.query as string, probe.parameters);
        if (found.rows.length > 0) return rows;
      }
      return run('root');
    }));
  }

  /**
   * Latency distribution of the entry spans of getOperationStats (S11, F3
   * contract): the population is decided on the project and service scope,
   * then filtered by operation. Counts prove entry spans exist; with an
   * operation and no counts, a probe tells "entry spans, none for this
   * operation" (zeros) from "no entry span at all" (root spans).
   */
  async getLatencyHistogram(params: LatencyHistogramParams): Promise<LatencyHistogramResult> {
    assertTimeRange(params.from, params.to);
    return this.withSpanTotals(spanTotalsScope(params), (totals) => this.latencyHistogram(params, totals));
  }

  private async latencyHistogram(params: LatencyHistogramParams, totals: SpanTotalsPlan | undefined): Promise<LatencyHistogramResult> {
    const run = async (mode: EntryMode) => {
      const native = latencyHistogramSql(this.schema, params, mode, totals);
      const { rows } = await this.runQuery(native.query as string, native.parameters);
      return {
        bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS],
        counts: latencyCounts(rows as { idx: number | string; n: number | string }[]),
        ...(rows.some((r) => r.estimated === true) ? { estimated: true as const } : {}),
      };
    };
    const entries = await run('kinds');
    if (entries.counts.some((n) => n > 0)) return entries;
    if (params.operation !== undefined) {
      const probe = entryProbeSql(this.schema, params, totals);
      const found = await this.runQuery(probe.query as string, probe.parameters);
      if (found.rows.length > 0) return entries;
    }
    return run('root');
  }

  /**
   * Runs the statements of a trace read on one client under the analytics time
   * limit (withTimedClient), with the plan of the hours they can take from the
   * trace totals, or without one to read the traces: for a read the totals
   * cannot answer, before any of its hours is built, when they would not save
   * work, and whenever they cannot be read. With a plan, plan and read run in
   * one REPEATABLE READ transaction: a summary that moves meanwhile is counted
   * once, where it was.
   */
  private async withTraceTotals<T>(params: Parameters<typeof traceTotalsScope>[0] | null, read: (run: TimedRun, totals?: TraceTotalsPlan) => Promise<T>): Promise<T> {
    const scope = params && traceTotalsScope(params);
    if (!scope || this.options.spanTotals === false) return this.withTimedClient((run) => read(run));
    try {
      return await this.withTimedClient(async (run) => read(run, (await this.traceTotals().plan(scope, run)) ?? undefined), 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    } catch (err) {
      // Out of time with the totals, the traces would take longer still.
      if (asQueryTimeout(err, 0, 'timescale')) throw err;
      if (!isMissingTraceTotals(err)) console.warn('[TimescaleEngine] Trace totals not usable, reading the traces:', err instanceof Error ? err.message : err);
      return this.withTimedClient((run) => read(run));
    }
  }

  private traceTotalsKeeper: TraceTotals | null = null;

  /** The hourly trace totals (see trace-totals.ts). */
  private traceTotals(): TraceTotals {
    this.traceTotalsKeeper ??= new TraceTotals(this.schema, (sql, params) => this.runQuery(sql, params), (work) => this.inTransaction(work), this.options.traceTotalsMinTraces);
    return this.traceTotalsKeeper;
  }

  /**
   * Builds the hourly span totals, then the hourly trace totals; done only
   * when both are. A failure of one does not keep the other from its turn.
   */
  override async refreshSpanTotals(): Promise<boolean> {
    // One after the other: while the history is built both read a lot.
    let spans: boolean | Error;
    try {
      spans = await this.refreshSpanTotalsOnly();
    } catch (err) {
      spans = err instanceof Error ? err : new Error(String(err));
    }
    const traces = await this.traceTotals().refresh();
    if (spans instanceof Error) throw spans;
    return spans && traces;
  }

  /**
   * Runs a read with the plan of the hours it can take from the span totals,
   * or without one to read the spans: for a scope without totals, before any
   * of its hours is built, and whenever the totals cannot be read.
   */
  private async withSpanTotals<T>(scope: SpanTotalsScope | null, read: (totals?: SpanTotalsPlan) => Promise<T>): Promise<T> {
    if (!scope || this.options.spanTotals === false) return read();
    const unusable = (err: unknown) => {
      if (!isMissingSpanTotals(err)) console.warn('[TimescaleEngine] Span totals not usable, reading the spans:', err instanceof Error ? err.message : err);
    };
    let totals: SpanTotalsPlan | null = null;
    const minute = (d?: Date) => (d ? Math.floor(d.getTime() / 60_000) : '');
    const key = `${[...scope.projects].sort().join(',')}|${minute(scope.from)}|${minute(scope.to)}`;
    const now = performance.now();
    const known = this.spanTotalsWorth.get(key);
    const decided = known !== undefined && known.until > now;
    if (decided && !known.worth) return read();
    try {
      const { sql, values } = completeHoursSql(this.schema, scope, this.options.spanTotalsMinSpans, decided);
      const [row] = (await this.runQuery(sql, values)).rows;
      if (!decided) {
        if (this.spanTotalsWorth.size >= SPAN_TOTALS_WORTH_ENTRIES) this.spanTotalsWorth.clear();
        this.spanTotalsWorth.set(key, { worth: row.worth === true, until: now + SPAN_TOTALS_WORTH_TTL_MS });
      }
      totals = planSpanTotals(scope, (row.hours as Array<string | Date>).map((h) => new Date(h)));
    } catch (err) {
      unusable(err);
    }
    if (!totals) return read();
    try {
      return await read(totals);
    } catch (err) {
      // Out of time with the totals, the spans would take longer still.
      if (asQueryTimeout(err, 0, 'timescale')) throw err;
      unusable(err);
      return read();
    }
  }

  /**
   * Whether spans may change without marks now. With the totals switched off,
   * yes once the processes that use them have been told (at most a minute
   * ago); while that cannot be stored, the marks are written as usual.
   */
  private async writesUnmarked(): Promise<boolean> {
    if (this.options.spanTotals !== false) return false;
    // A monotonic clock: a wall clock set back would make an old note look new.
    if (performance.now() - this.unmarkedNotedAt < SPAN_TOTALS_UNMARKED_NOTE_MS) return true;
    try {
      const at = performance.now();
      await this.runQuery(noteUnmarkedWritesSql(this.schema));
      this.unmarkedNotedAt = at;
      return true;
    } catch (err) {
      // No totals at all: nobody to tell, and no marks to write either.
      if (isMissingSpanTotals(err)) return true;
      console.warn('[TimescaleEngine] Span totals switched off, but that could not be noted; writing the marks:', err instanceof Error ? err.message : err);
      return false;
    }
  }

  /** A transaction under the lock of the span totals, which nobody can hold without it: whoever dies or stops loses both. */
  private lockedSpanTotals<T>(work: (run: (sql: string, params?: unknown[]) => Promise<pg.QueryResult>) => Promise<T>): Promise<T> {
    return this.inTransaction(async (run) => {
      await run(
        "SELECT set_config('statement_timeout', $1, true), set_config('idle_in_transaction_session_timeout', $2, true), set_config('work_mem', '64MB', true)",
        [String(this.spanTotalsPieceTimeoutMs), String(SPAN_TOTALS_IDLE_TIMEOUT_MS)],
      );
      await run(`${lockSpanTotalsSql(this.schema)} NOWAIT`);
      return work(run);
    });
  }

  /**
   * Compares some built hours with the spans, then builds one bounded piece
   * after another for about SPAN_TOTALS_BUDGET_MS: in turn the newest hours
   * that were never built, and those with changes that are due. The lock lets
   * one process work at a time; the others have nothing to do.
   */
  private async refreshSpanTotalsOnly(): Promise<boolean> {
    const s = this.schema;
    const started = Date.now();
    try {
      if (this.options.spanTotals === false) {
        if (!(await this.writesUnmarked())) return true;
        if (!this.spanTotalsEmptied) {
          await this.inTransaction(async (run) => {
            await run("SELECT set_config('lock_timeout', '1000', true)");
            await run(emptySpanTotalsSql(s));
          });
        }
        this.spanTotalsEmptied = true;
        return true;
      }
      const trusted = await this.lockedSpanTotals(async (run) => {
        await run(forgetUntrustedHoursSql(s));
        await run(forgetDroppedHoursSql(s), [s]);
        return (await run(startRefreshSql(s))).rows.length > 0;
      });
      if (!trusted) return true;
      await this.checkSpanTotals();
      for (;;) {
        // A process that was stopped for a while must not go on as if it had been looking.
        if ((await this.runQuery(continueRefreshSql(s))).rows.length === 0) return false;
        const slow = this.tooSlowNow();
        const allProjects = slow.filter(([project]) => project === '*').map(([, hour]) => hour);
        const history = await this.buildSpanTotals((await this.runQuery(missingHoursSql(s), [s, SPAN_TOTALS_MAX_PIECE_HOURS, allProjects])).rows);
        const changed = (await this.runQuery(changedHoursSql(s), [SPAN_TOTALS_MAX_PIECE_HOURS, slow.map(([p]) => p), slow.map(([, h]) => h)])).rows;
        const again = changed.length > 0 && (await this.buildSpanTotals(changed, String(changed[0].project_id)));
        if (!history && !again) return true;
        if (Date.now() - started > SPAN_TOTALS_BUDGET_MS) return false;
      }
    } catch (err) {
      // 55P03: another process holds the lock. 42P01: no totals, or no TimescaleDB, in this database.
      if (sqlState(err) === '55P03' || sqlState(err) === '42P01') return true;
      throw err;
    }
  }

  /**
   * Compares built hours with the spans for about SPAN_TOTALS_CHECK_BUDGET_MS
   * each: first those of the last two days, then the others, longest
   * unchecked first. A piece has as many hours as the last ones took to fit
   * in what is left of the budget, and at least one.
   */
  private async checkSpanTotals(): Promise<void> {
    const s = this.schema;
    for (const recent of [true, false]) {
      const until = performance.now() + SPAN_TOTALS_CHECK_BUDGET_MS;
      do {
        const due = (await this.runQuery(hoursToCheckSql(s, recent), [SPAN_TOTALS_MAX_PIECE_HOURS])).rows.map((r) => new Date(r.hour));
        const fit = Math.floor((until - performance.now()) / Math.max(1, this.spanTotalsCheckMsPerHour));
        const piece = newestRun(due, Math.min(SPAN_TOTALS_MAX_PIECE_HOURS, Math.max(1, fit)));
        if (!piece) break;
        const at = performance.now();
        try {
          await this.lockedSpanTotals((run) => run(checkHoursSql(s), [piece.from, piece.to]));
          this.spanTotalsCheckMsPerHour = (performance.now() - at) / ((piece.to.getTime() - piece.from.getTime()) / 3_600_000);
        } catch (err) {
          if (sqlState(err) === '55P03') throw err;
          // Hours that cannot be compared cannot be trusted, and must not keep the others from being built.
          console.warn('[TimescaleEngine] Span totals not checked, building them again:', err instanceof Error ? err.message : err);
          await this.lockedSpanTotals((run) => run(forgetHoursSql(s), [piece.from, piece.to]));
        }
      } while (performance.now() < until);
    }
  }

  /** The pieces that wait after being too slow, as [project or '*', hour]. */
  private tooSlowNow(): Array<[string, Date]> {
    const now = performance.now();
    return [...this.spanTotalsTooSlow].filter(([, v]) => v.retryAt > now).map(([key]) => {
      const [project, hour] = key.split('|');
      return [project, new Date(Number(hour))];
    });
  }

  /** Builds the newest hours of the list; false without any. */
  private async buildSpanTotals(rows: Array<{ hour: string | Date }>, project?: string): Promise<boolean> {
    const s = this.schema;
    const hours = rows.map((r) => new Date(r.hour));
    const piece = newestRun(hours, this.spanTotalsPieceHours);
    if (!piece) return false;
    const at = Date.now();
    const oneProject = project !== undefined;
    try {
      await this.lockedSpanTotals(async (run) => {
        await run(buildHoursSql(s, oneProject), [piece.from, piece.to, [...NEGATED_LATENCY_BOUNDS], project ?? s]);
        await run(checkHoursSql(s, oneProject), oneProject ? [piece.from, piece.to, project] : [piece.from, piece.to]);
      });
    } catch (err) {
      if (!asQueryTimeout(err, 0, 'timescale')) throw err;
      if (piece.to.getTime() - piece.from.getTime() <= 3_600_000) {
        const key = `${project ?? '*'}|${piece.from.getTime()}`;
        const waitMs = Math.min(86_400_000, (this.spanTotalsTooSlow.get(key)?.waitMs ?? SPAN_TOTALS_SLOW_RETRY_MS / 2) * 2);
        this.spanTotalsTooSlow.set(key, { retryAt: performance.now() + waitMs, waitMs });
        console.warn(`[TimescaleEngine] Span totals of ${piece.from.toISOString()} take too long to build, read from the spans; tried again in ${waitMs / 60_000} minutes`);
      }
      this.spanTotalsPieceHours = 1;
      return true;
    }
    this.spanTotalsPieceHours = nextPieceHours(this.spanTotalsPieceHours, Date.now() - at);
    return true;
  }

  async getSpanTimeseries(params: SpanTimeseriesParams): Promise<SpanTimeseriesBucket[]> {
    // Same validation as the client, for direct engine calls.
    const normalized = normalizeSpanTimeseriesParams(params);
    if (normalized.projectIds.length === 0) return [];

    const scope = spanTotalsScope({ ...normalized, projectId: normalized.projectIds });
    const result = await this.withSpanTotals(scope, (totals) => {
      const native = spanTimeseriesSql(this.schema, normalized, totals);
      return this.runQuery(native.query as string, native.parameters ?? []);
    });

    return result.rows.map((r) => ({
      time: r.bucket_s != null ? new Date(Number(r.bucket_s) * 1000) : new Date(r.bucket as unknown as string),
      ...(normalized.groupByService ? { serviceName: String(r.service_name) } : {}),
      spanCount: Number(r.span_count ?? 0),
      errorCount: Number(r.error_count ?? 0),
      p50: r.p50 != null ? Number(r.p50) : null,
      p95: r.p95 != null ? Number(r.p95) : null,
      p99: r.p99 != null ? Number(r.p99) : null,
      ...(r.estimated ? { estimated: true as const } : {}),
    }));
  }

  async deleteSpansByTimeRange(params: DeleteSpansByTimeRangeParams): Promise<DeleteResult> {
    const start = Date.now();
    const s = this.schema;
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const services = params.serviceName === undefined || Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];

    const statement = (from: Date, to: Date) => ({
      sql: `DELETE FROM ${s}.spans WHERE project_id = ANY($1) AND time >= $2 AND time <= $3${services ? ' AND service_name = ANY($4)' : ''}`,
      values: services ? [pids, from, to, services] : [pids, from, to],
    });
    // Without `from`, the spans from the first one there is (year 1 included),
    // and the totals and summaries of every hour up to `to`.
    const first = await this.lowerBound('spans', pids, params.from, params.to);
    const totalsFrom = params.from ?? NO_LOWER_BOUND;
    const unmarked = await this.writesUnmarked();
    let deleted = 0;
    try {
      if (first) {
        deleted = await (unmarked
          ? this.deleteRange('spans', first, params.to, statement)
          : this.deleteRange('spans', first, params.to, statement, async (run, sql, values) => {
            const { rows } = await run(markedSpanDeleteSql(s, sql), values);
            return Number(rows[0]?.n ?? 0);
          }));
      }
      // Under the lock, so that no build that still saw the spans ends after this.
      await this.inTransaction(async (run) => {
        await run(this.spanTotalsWaitSql);
        await run(lockSpanTotalsSql(s));
        const totals = dropSpanTotalsSql(s, { projects: pids, from: totalsFrom, to: params.to, services });
        await run(totals.sql, totals.values);
      });
    } catch (err) {
      if (!isMissingSpanTotals(err)) throw err;
      deleted = first ? await this.deleteRange('spans', first, params.to, statement) : 0;
    }

    // Trace summaries ending in the range go with their spans, unless only some
    // services of the traces are being deleted. By time and not by looking for
    // spans left behind, which reads the spans of every project. A trace never
    // starts after it ends: the bound on start_time is there for the index.
    if (!services) {
      await this.runQuery(
        params.from
          ? `DELETE FROM ${s}.traces WHERE project_id = ANY($1) AND end_time >= $3 AND end_time <= $2 AND start_time <= $2`
          : `DELETE FROM ${s}.traces WHERE project_id = ANY($1) AND end_time <= $2 AND start_time <= $2`,
        [pids, params.to.toISOString(), ...(params.from ? [params.from.toISOString()] : [])],
      );
      await this.traceTotals().drop(pids, params.from ?? NO_LOWER_BOUND, params.to);
    }

    return { deleted, executionTimeMs: Date.now() - start };
  }

  // =========================================================================
  // Metric Operations
  // =========================================================================

  async ingestMetrics(metrics: MetricRecord[]): Promise<IngestMetricsResult> {
    if (metrics.length === 0) {
      return { ingested: 0, failed: 0, durationMs: 0 };
    }

    const start = Date.now();
    try {
      // Together with their exemplars: points alone would be stored again by a second try.
      const hasExemplars = metrics.some((m) => (m.exemplars?.length ?? 0) > 0);
      const { unstored } = await this.writeRows(metrics, metricRules, (run, part) => this.insertMetrics(run, part), hasExemplars);
      return storedExcept(metrics.length, unstored, start);
    } catch (err) {
      return notStored(metrics.length, err, start);
    }
  }

  private async insertMetrics(run: Run, metrics: MetricRecord[]): Promise<any[]> {
    const s = this.schema;

    const times: Date[] = [];
    const orgIds: string[] = [];
    const projectIds: string[] = [];
    const metricNames: (string | null)[] = [];
    const metricTypes: string[] = [];
    const values: number[] = [];
    const isMonotonics: (boolean | null)[] = [];
    const serviceNames: (string | null)[] = [];
    const attributesJsons: (string | null)[] = [];
    const resourceAttrsJsons: (string | null)[] = [];
    const histogramDataJsons: (string | null)[] = [];

    for (const m of metrics) {
      times.push(m.time);
      orgIds.push(m.organizationId);
      projectIds.push(m.projectId);
      metricNames.push(textParam(m.metricName));
      metricTypes.push(m.metricType);
      values.push(m.value);
      isMonotonics.push(m.isMonotonic ?? null);
      serviceNames.push(textParam(m.serviceName));
      attributesJsons.push(jsonParam(m.attributes));
      resourceAttrsJsons.push(jsonParam(m.resourceAttributes));
      histogramDataJsons.push(jsonParam(m.histogramData));
    }

    // Compute has_exemplars flags
    const hasExemplarsFlags: boolean[] = metrics.map(m => (m.exemplars?.length ?? 0) > 0);

    const insertResult = await run(
      `INSERT INTO ${s}.metrics (
        time, organization_id, project_id, metric_name, metric_type,
        value, is_monotonic, service_name, attributes, resource_attributes, histogram_data, has_exemplars
      )
      SELECT * FROM UNNEST(
        $1::timestamptz[], $2::uuid[], $3::uuid[], $4::text[], $5::text[],
        $6::double precision[], $7::boolean[], $8::text[], $9::jsonb[], $10::jsonb[], $11::jsonb[], $12::boolean[]
      )
      RETURNING id, time`,
      [times, orgIds, projectIds, metricNames, metricTypes,
       values, isMonotonics, serviceNames, attributesJsons, resourceAttrsJsons, histogramDataJsons, hasExemplarsFlags],
    );

    // Insert exemplars if any metrics have them
    const exemplarTimes: Date[] = [];
    const exemplarMetricIds: string[] = [];
    const exemplarOrgIds: string[] = [];
    const exemplarProjectIds: string[] = [];
    const exemplarValues: number[] = [];
    const exemplarTimesReal: (Date | null)[] = [];
    const exemplarTraceIds: (string | null)[] = [];
    const exemplarSpanIds: (string | null)[] = [];
    const exemplarAttrsJsons: (string | null)[] = [];

    for (let i = 0; i < metrics.length; i++) {
      const m = metrics[i];
      if (m.exemplars && m.exemplars.length > 0) {
        const row = insertResult.rows[i];
        const metricId = row.id as string;
        const metricTime = row.time as Date;

        for (const ex of m.exemplars) {
          exemplarTimes.push(metricTime);
          exemplarMetricIds.push(metricId);
          exemplarOrgIds.push(m.organizationId);
          exemplarProjectIds.push(m.projectId);
          exemplarValues.push(ex.exemplarValue);
          exemplarTimesReal.push(ex.exemplarTime ?? null);
          exemplarTraceIds.push(textParam(ex.traceId));
          exemplarSpanIds.push(textParam(ex.spanId));
          exemplarAttrsJsons.push(jsonParam(ex.attributes));
        }
      }
    }

    if (exemplarTimes.length > 0) {
      await run(
        `INSERT INTO ${s}.metric_exemplars (
          time, metric_id, organization_id, project_id,
          exemplar_value, exemplar_time, trace_id, span_id, attributes
        )
        SELECT * FROM UNNEST(
          $1::timestamptz[], $2::uuid[], $3::uuid[], $4::uuid[],
          $5::double precision[], $6::timestamptz[], $7::text[], $8::text[], $9::jsonb[]
        )`,
        [exemplarTimes, exemplarMetricIds, exemplarOrgIds, exemplarProjectIds,
         exemplarValues, exemplarTimesReal, exemplarTraceIds, exemplarSpanIds, exemplarAttrsJsons],
      );
    }
    return insertResult.rows;
  }

  async queryMetrics(params: MetricQueryParams): Promise<MetricQueryResult> {
    const start = Date.now();
    const s = this.schema;
    const limit = params.limit ?? 50;
    const offset = params.offset ?? 0;

    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    // Time range
    conditions.push(`m.time ${params.fromExclusive ? '>' : '>='} $${idx++}`);
    values.push(params.from);
    conditions.push(`m.time ${params.toExclusive ? '<' : '<='} $${idx++}`);
    values.push(params.to);

    // Project filter
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    conditions.push(`m.project_id = ANY($${idx++})`);
    values.push(pids);

    // Optional filters
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`m.organization_id = ANY($${idx++})`);
      values.push(oids);
    }
    if (params.metricName) {
      const names = Array.isArray(params.metricName) ? params.metricName : [params.metricName];
      conditions.push(`m.metric_name = ANY($${idx++})`);
      values.push(names);
    }
    if (params.metricType) {
      const types = Array.isArray(params.metricType) ? params.metricType : [params.metricType];
      conditions.push(`m.metric_type = ANY($${idx++})`);
      values.push(types);
    }
    if (params.serviceName) {
      const svcs = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      conditions.push(`m.service_name = ANY($${idx++})`);
      values.push(svcs);
    }
    if (params.attributes) {
      conditions.push(`m.attributes @> $${idx++}::jsonb`);
      values.push(JSON.stringify(params.attributes));
    }

    const where = `WHERE ${conditions.join(' AND ')}`;
    const sortOrder = params.sortOrder ?? 'desc';

    // Count total
    const countResult = await this.runQuery(
      `SELECT COUNT(*)::int AS count FROM ${s}.metrics m ${where}`,
      values,
    );
    const total = countResult.rows[0]?.count ?? 0;

    // Fetch rows
    const dataResult = await this.runQuery(
      `SELECT m.* FROM ${s}.metrics m ${where}
       ORDER BY m.time ${sortOrder}
       LIMIT $${idx++} OFFSET $${idx++}`,
      [...values, limit, offset],
    );

    let metricsResult = dataResult.rows.map(mapRowToStoredMetricRecord);

    // Optionally load exemplars
    if (params.includeExemplars && metricsResult.length > 0) {
      const metricIds = metricsResult.map((m) => m.id);
      const exResult = await this.runQuery(
        `SELECT * FROM ${s}.metric_exemplars WHERE metric_id = ANY($1::uuid[])`,
        [metricIds],
      );

      const exemplarsByMetricId = new Map<string, MetricExemplar[]>();
      for (const row of exResult.rows) {
        const mid = row.metric_id as string;
        if (!exemplarsByMetricId.has(mid)) {
          exemplarsByMetricId.set(mid, []);
        }
        exemplarsByMetricId.get(mid)!.push({
          exemplarValue: Number(row.exemplar_value),
          exemplarTime: row.exemplar_time ? (row.exemplar_time as Date) : undefined,
          traceId: row.trace_id as string | undefined,
          spanId: row.span_id as string | undefined,
          attributes: row.attributes as Record<string, unknown> | undefined,
        });
      }

      metricsResult = metricsResult.map((m) => ({
        ...m,
        exemplars: exemplarsByMetricId.get(m.id) ?? undefined,
        hasExemplars: exemplarsByMetricId.has(m.id),
      }));
    }

    return {
      metrics: metricsResult,
      total,
      hasMore: offset + metricsResult.length < total,
      limit,
      offset,
      executionTimeMs: Date.now() - start,
    };
  }

  async aggregateMetrics(params: MetricAggregateParams): Promise<MetricAggregateResult> {
    const start = Date.now();

    // Use pre-aggregated rollups when eligible
    if (this.canUseMetricRollup(params)) {
      return this.aggregateMetricsFromRollup(params, start);
    }

    const s = this.schema;

    const intervalSql = METRIC_INTERVAL_MAP[params.interval];
    const conditions: string[] = [];
    const values: unknown[] = [intervalSql];
    let idx = 2;

    // Time range
    conditions.push(`time >= $${idx++}`);
    values.push(params.from);
    conditions.push(`time <= $${idx++}`);
    values.push(params.to);

    // Project filter
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    conditions.push(`project_id = ANY($${idx++})`);
    values.push(pids);

    // Metric name
    conditions.push(`metric_name = $${idx++}`);
    values.push(params.metricName);

    // Optional filters
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`organization_id = ANY($${idx++})`);
      values.push(oids);
    }
    if (params.metricType) {
      conditions.push(`metric_type = $${idx++}`);
      values.push(params.metricType);
    }
    if (params.serviceName) {
      const svcs = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      conditions.push(`service_name = ANY($${idx++})`);
      values.push(svcs);
    }
    if (params.attributes) {
      conditions.push(`attributes @> $${idx++}::jsonb`);
      values.push(JSON.stringify(params.attributes));
    }

    // Build aggregation expression
    let aggExpr: string;
    switch (params.aggregation) {
      case 'avg':
        aggExpr = 'AVG(value)';
        break;
      case 'sum':
        aggExpr = 'SUM(value)';
        break;
      case 'min':
        aggExpr = 'MIN(value)';
        break;
      case 'max':
        aggExpr = 'MAX(value)';
        break;
      case 'count':
        aggExpr = 'COUNT(*)';
        break;
      case 'last':
        aggExpr = '(array_agg(value ORDER BY time DESC))[1]';
        break;
      case 'p50':
        aggExpr = 'percentile_cont(0.5) WITHIN GROUP (ORDER BY value)';
        break;
      case 'p95':
        aggExpr = 'percentile_cont(0.95) WITHIN GROUP (ORDER BY value)';
        break;
      case 'p99':
        aggExpr = 'percentile_cont(0.99) WITHIN GROUP (ORDER BY value)';
        break;
      default:
        aggExpr = 'AVG(value)';
    }

    // Build groupBy columns (keys are bound parameters, never interpolated).
    // Legacy groupBy reads metric attributes under the bare key; groupByAttrs
    // reads either scope under metricAttrLabel(ref). A missing key groups as ''.
    const sqlParams = new SqlParams(values);
    const groupLabels: string[] = [];
    const groupByColumns: string[] = [];
    const selectExtra: string[] = [];
    const addGroup = (label: string, textExpr: string) => {
      const alias = `label_${groupByColumns.length}`;
      selectExtra.push(`COALESCE(${textExpr}, '') AS ${alias}`);
      groupByColumns.push(alias);
      groupLabels.push(label);
    };
    for (const key of params.groupBy ?? []) {
      addGroup(key, metricAttrText('metric', sqlParams.add(key)));
    }
    for (const ref of params.groupByAttrs ?? []) {
      addGroup(metricAttrLabel(ref), metricAttrText(ref.scope, sqlParams.add(ref.key)));
    }
    conditions.push(...metricAttrFiltersSql(params.filters, sqlParams));

    if (params.aggregation === 'hist_last' || params.aggregation === 'hist_sum') {
      return this.aggregateMetricHistograms(params, start, conditions, sqlParams, selectExtra, groupByColumns, groupLabels);
    }

    const where = `WHERE ${conditions.join(' AND ')}`;

    const selectCols = [
      `time_bucket($1, time) AS bucket`,
      `${aggExpr} AS agg_value`,
      ...selectExtra,
    ].join(', ');

    const groupByCols = ['bucket', ...groupByColumns].join(', ');

    const result = await this.runQuery(
      `SELECT ${selectCols}
       FROM ${s}.metrics
       ${where}
       GROUP BY ${groupByCols}
       ORDER BY bucket ASC`,
      sqlParams.values,
    );

    const timeseries: MetricTimeBucket[] = result.rows.map((row: Record<string, unknown>) => {
      const bucket: MetricTimeBucket = {
        bucket: row.bucket as Date,
        value: Number(row.agg_value),
      };
      if (groupLabels.length > 0) {
        const labels: Record<string, string> = {};
        for (let i = 0; i < groupLabels.length; i++) {
          labels[groupLabels[i]] = (row[`label_${i}`] as string) ?? '';
        }
        bucket.labels = labels;
      }
      return bucket;
    });

    return {
      metricName: params.metricName,
      metricType: params.metricType ?? 'gauge',
      timeseries,
      executionTimeMs: Date.now() - start,
    };
  }

  /**
   * hist_last / hist_sum over histogram_data (explicit buckets). The pick of
   * a bucket and group is its latest valid point (DISTINCT ON); hist_sum adds
   * up bucket_counts element-wise (by ordinality), sum and count over the
   * points of the pick's merge class (h_key): identical explicit_bounds
   * (jsonb equality: same length, same values in order) or, for points stored
   * on a canonical grid (histogram_data.grid), the same grid id and
   * bucket_counts length. Points of other classes are skipped. Grid classes
   * return the grid id with empty bounds.
   */
  private async aggregateMetricHistograms(
    params: MetricAggregateParams,
    start: number,
    conditions: string[],
    sqlParams: SqlParams,
    selectExtra: string[],
    groupByColumns: string[],
    groupLabels: string[],
  ): Promise<MetricAggregateResult> {
    const s = this.schema;
    const keys = ['bucket', ...groupByColumns];
    const keyList = keys.join(', ');
    const isGrid = `(jsonb_typeof(histogram_data->'grid') = 'string' AND histogram_data->>'grid' <> '')`;
    // CASE keeps jsonb_array_length away from non-arrays (it raises on them).
    const valid = [
      `jsonb_typeof(histogram_data->'bucket_counts') = 'array'`,
      `(CASE WHEN ${isGrid} THEN jsonb_array_length(histogram_data->'bucket_counts') > 0
        WHEN jsonb_typeof(histogram_data->'explicit_bounds') = 'array'
          THEN jsonb_array_length(histogram_data->'bucket_counts') = jsonb_array_length(histogram_data->'explicit_bounds') + 1
        ELSE false END)`,
    ];
    const pts = `pts AS (
        SELECT time_bucket($1, time) AS bucket, ${[...selectExtra, ''].join(', ')}time,
          CASE WHEN ${isGrid} THEN '[]'::jsonb ELSE histogram_data->'explicit_bounds' END AS h_bounds,
          CASE WHEN ${isGrid} THEN histogram_data->>'grid' END AS h_grid,
          CASE WHEN ${isGrid}
            THEN jsonb_build_array('grid', histogram_data->'grid', jsonb_array_length(histogram_data->'bucket_counts'))
            ELSE jsonb_build_array('bounds', histogram_data->'explicit_bounds') END AS h_key,
          histogram_data->'bucket_counts' AS h_counts,
          COALESCE((histogram_data->>'sum')::float8, 0) AS h_sum,
          COALESCE((histogram_data->>'count')::float8, 0) AS h_count
        FROM ${s}.metrics
        WHERE ${[...conditions, ...valid].join(' AND ')}
      ),
      picked AS (
        SELECT DISTINCT ON (${keyList}) ${keyList}, h_bounds, h_grid, h_key, h_counts, h_sum, h_count
        FROM pts
        ORDER BY ${keyList}, time DESC
      )`;

    const query = params.aggregation === 'hist_last'
      ? `WITH ${pts}
         SELECT ${keyList}, h_bounds, h_grid, h_counts, h_sum, h_count FROM picked ORDER BY bucket ASC`
      : `WITH ${pts},
      matched AS (
        SELECT p.* FROM pts p JOIN picked k USING (${keyList})
        WHERE p.h_key = k.h_key
      ),
      elems AS (
        SELECT ${keyList}, e.ord, SUM(e.val::float8) AS v
        FROM matched CROSS JOIN LATERAL jsonb_array_elements_text(h_counts) WITH ORDINALITY AS e(val, ord)
        GROUP BY ${keyList}, e.ord
      ),
      counts AS (
        SELECT ${keyList}, array_agg(v ORDER BY ord) AS h_counts FROM elems GROUP BY ${keyList}
      ),
      totals AS (
        SELECT ${keyList}, SUM(h_sum) AS h_sum, SUM(h_count) AS h_count FROM matched GROUP BY ${keyList}
      )
      SELECT ${keyList}, k.h_bounds, k.h_grid, c.h_counts, t.h_sum, t.h_count
      FROM picked k JOIN counts c USING (${keyList}) JOIN totals t USING (${keyList})
      ORDER BY bucket ASC`;

    const result = await this.runQuery(query, sqlParams.values);
    const timeseries: MetricTimeBucket[] = result.rows.map((row: Record<string, unknown>) => {
      const histogram: MetricHistogramValue = {
        bounds: (row.h_bounds as unknown[]).map(Number),
        counts: (row.h_counts as unknown[]).map(Number),
        sum: Number(row.h_sum),
        count: Number(row.h_count),
      };
      if (typeof row.h_grid === 'string') histogram.grid = row.h_grid;
      const bucket: MetricTimeBucket = { bucket: row.bucket as Date, value: histogram.count, histogram };
      if (groupLabels.length > 0) {
        const labels: Record<string, string> = {};
        for (let i = 0; i < groupLabels.length; i++) {
          labels[groupLabels[i]] = (row[`label_${i}`] as string) ?? '';
        }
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

  private canUseMetricRollup(params: MetricAggregateParams): boolean {
    if (params.interval !== '1h' && params.interval !== '1d') return false;
    if (params.aggregation === 'hist_last' || params.aggregation === 'hist_sum') return false;
    if (params.aggregation === 'last' || params.aggregation === 'p50' || params.aggregation === 'p95' || params.aggregation === 'p99') return false;
    if (params.groupBy && params.groupBy.length > 0) return false;
    if (params.attributes && Object.keys(params.attributes).length > 0) return false;
    // 1.8: the rollups carry no attributes, so attribute groups and filters
    // always read raw points.
    if (params.groupByAttrs && params.groupByAttrs.length > 0) return false;
    if (params.filters && params.filters.length > 0) return false;
    return true;
  }

  private async aggregateMetricsFromRollup(
    params: MetricAggregateParams,
    start: number,
  ): Promise<MetricAggregateResult> {
    const s = this.schema;

    const rollupTable = params.interval === '1d'
      ? 'metrics_daily_stats'
      : 'metrics_hourly_stats';

    // One row per project and service in every bucket: add them up. An average
    // of averages weighs each row with its points.
    const aggExpr: Record<string, string> = {
      avg: 'SUM(avg_value * point_count) / NULLIF(SUM(point_count), 0)',
      sum: 'SUM(sum_value)',
      min: 'MIN(min_value)',
      max: 'MAX(max_value)',
      count: 'SUM(point_count)',
    };
    const expr = aggExpr[params.aggregation] || aggExpr.avg;

    const projectIds = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const placeholders: unknown[] = [params.from, params.to, projectIds, params.metricName];

    let serviceFilter = '';
    if (params.serviceName) {
      const services = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      placeholders.push(services);
      serviceFilter = ` AND service_name = ANY($${placeholders.length})`;
    }

    const sql = `
      SELECT bucket, ${expr} AS agg_value
      FROM ${s}.${rollupTable}
      WHERE bucket >= $1 AND bucket <= $2
        AND project_id = ANY($3)
        AND metric_name = $4
        ${serviceFilter}
      GROUP BY bucket
      ORDER BY bucket ASC
    `;

    const { rows } = await this.runQuery(sql, placeholders);

    // Resolve metric type
    let metricType = params.metricType;
    if (!metricType && rows.length > 0) {
      const typeRes = await this.runQuery(
        `SELECT metric_type FROM ${s}.${rollupTable} WHERE metric_name = $1 AND project_id = ANY($2) LIMIT 1`,
        [params.metricName, projectIds],
      );
      metricType = typeRes.rows[0]?.metric_type || 'gauge';
    }

    return {
      metricName: params.metricName,
      metricType: (metricType || 'gauge') as MetricType,
      timeseries: rows.map((r: Record<string, unknown>) => ({
        bucket: new Date(r.bucket as string),
        value: Number(r.agg_value) || 0,
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  async getMetricNames(params: MetricNamesParams): Promise<MetricNamesResult> {
    const start = Date.now();
    const s = this.schema;

    const conditions: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    // Project filter
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    conditions.push(`project_id = ANY($${idx++})`);
    values.push(pids);

    // Optional filters
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`organization_id = ANY($${idx++})`);
      values.push(oids);
    }
    if (params.metricType) {
      const types = Array.isArray(params.metricType) ? params.metricType : [params.metricType];
      conditions.push(`metric_type = ANY($${idx++})`);
      values.push(types);
    }
    if (params.from) {
      conditions.push(`time >= $${idx++}`);
      values.push(params.from);
    }
    if (params.to) {
      conditions.push(`time <= $${idx++}`);
      values.push(params.to);
    }
    // 1.8: only names with at least one point matching every filter.
    if (params.filters && params.filters.length > 0) {
      conditions.push(...metricAttrFiltersSql(params.filters, new SqlParams(values)));
      idx = values.length + 1;
    }

    const where = `WHERE ${conditions.join(' AND ')}`;
    const limitClause = params.limit ? `LIMIT $${idx++}` : '';
    const limitValues = params.limit ? [params.limit] : [];

    const result = await this.runQuery(
      `SELECT DISTINCT metric_name, metric_type
       FROM ${s}.metrics
       ${where}
       ORDER BY metric_name ASC
       ${limitClause}`,
      [...values, ...limitValues],
    );

    return {
      names: result.rows.map((row: Record<string, unknown>) => ({
        name: row.metric_name as string,
        type: row.metric_type as MetricType,
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  /**
   * Shared WHERE of the label discovery queries. With metricName '' every
   * metric counts (used with resource scope, where keys span metrics).
   */
  private metricLabelConditions(params: MetricLabelParams, sqlParams: SqlParams): string[] {
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const conditions = [`project_id = ANY(${sqlParams.add(pids)})`];
    if (params.metricName !== '') {
      conditions.push(`metric_name = ${sqlParams.add(params.metricName)}`);
    }
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`organization_id = ANY(${sqlParams.add(oids)})`);
    }
    if (params.from) {
      conditions.push(`time >= ${sqlParams.add(params.from)}`);
    }
    if (params.to) {
      conditions.push(`time <= ${sqlParams.add(params.to)}`);
    }
    return conditions;
  }

  async getMetricLabelKeys(params: MetricLabelParams): Promise<MetricLabelResult> {
    const start = Date.now();
    const s = this.schema;
    const col = metricAttrColumn(params.scope ?? 'metric');

    const sqlParams = new SqlParams();
    const conditions = this.metricLabelConditions(params, sqlParams);
    conditions.push(`${col} IS NOT NULL`);
    const limitClause = params.limit ? `LIMIT ${sqlParams.add(params.limit)}` : '';

    const result = await this.runQuery(
      // Byte order (C collation), like the other engines: the first
      // `limit` keys are the same everywhere.
      `SELECT key FROM (
         SELECT DISTINCT jsonb_object_keys(${col}) AS key
         FROM ${s}.metrics
         WHERE ${conditions.join(' AND ')}
       ) k
       ORDER BY key COLLATE "C" ASC
       ${limitClause}`,
      sqlParams.values,
    );

    return {
      keys: result.rows.map((row: Record<string, unknown>) => row.key as string),
      executionTimeMs: Date.now() - start,
    };
  }

  async getMetricLabelValues(params: MetricLabelParams, labelKey: string): Promise<MetricLabelResult> {
    const start = Date.now();
    const s = this.schema;
    const col = metricAttrColumn(params.scope ?? 'metric');

    const sqlParams = new SqlParams();
    const conditions = this.metricLabelConditions(params, sqlParams);
    const key = sqlParams.add(labelKey);
    // Must have the key, with a non-empty text form.
    conditions.push(`${col} ? ${key}`);
    conditions.push(`${col}->>${key} <> ''`);
    const limitClause = params.limit ? `LIMIT ${sqlParams.add(params.limit)}` : '';

    const result = await this.runQuery(
      `SELECT DISTINCT ${col}->>${key} AS value
       FROM ${s}.metrics
       WHERE ${conditions.join(' AND ')}
       ORDER BY value ASC
       ${limitClause}`,
      sqlParams.values,
    );

    return {
      values: result.rows
        .map((row: Record<string, unknown>) => row.value as string)
        .filter((v) => v != null && v !== ''),
      executionTimeMs: Date.now() - start,
    };
  }

  /**
   * One row per distinct non-empty value of resource_attributes[key] in the
   * window. A single pass over the metrics hypertable (chunk exclusion on
   * time, project_id = ANY), every key and prefix bound as a parameter.
   */
  async getMetricSources(params: MetricSourcesParams): Promise<MetricSourcesResult> {
    const start = Date.now();
    const s = this.schema;
    const sqlParams = new SqlParams();

    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const value = metricAttrText('resource', sqlParams.add(params.key));
    const conditions = [
      `project_id = ANY(${sqlParams.add(pids)})`,
      `time >= ${sqlParams.add(params.from)}`,
      `time <= ${sqlParams.add(params.to)}`,
      `${value} <> ''`,
    ];
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`organization_id = ANY(${sqlParams.add(oids)})`);
    }
    if (params.includeMetricPrefixes && params.includeMetricPrefixes.length > 0) {
      const patterns = params.includeMetricPrefixes.map(likePrefixPattern);
      conditions.push(`metric_name LIKE ANY(${sqlParams.add(patterns)}::text[])`);
    }
    if (params.excludeMetricPrefixes && params.excludeMetricPrefixes.length > 0) {
      const patterns = params.excludeMetricPrefixes.map(likePrefixPattern);
      conditions.push(`NOT (metric_name LIKE ANY(${sqlParams.add(patterns)}::text[]))`);
    }

    const coKeys = [...new Set(params.coKeys ?? [])];
    const coSelects = coKeys.map((coKey, i) => {
      const co = `(${metricAttrText('resource', sqlParams.add(coKey))} COLLATE "C")`;
      return `(array_agg(DISTINCT ${co} ORDER BY ${co}) FILTER (WHERE ${co} <> ''))[1:${MAX_SOURCE_CO_VALUES}] AS co_${i}`;
    });

    const limit = params.limit && params.limit > 0 ? params.limit : DEFAULT_SOURCES_LIMIT;

    const result = await this.runQuery(
      `SELECT ${value} COLLATE "C" AS value,
              array_agg(DISTINCT project_id::text ORDER BY project_id::text) AS project_ids,
              MAX(time) AS last_seen,
              COUNT(DISTINCT metric_name)::int AS metric_count,
              COUNT(*)::bigint AS point_count${coSelects.map((c) => `,
              ${c}`).join('')}
       FROM ${s}.metrics
       WHERE ${conditions.join(' AND ')}
       GROUP BY 1
       ORDER BY 1 ASC
       LIMIT ${sqlParams.add(limit)}`,
      sqlParams.values,
    );

    const sources: MetricSource[] = result.rows.map((row: Record<string, unknown>) => {
      const co: Record<string, string[]> = {};
      coKeys.forEach((coKey, i) => {
        co[coKey] = (row[`co_${i}`] as string[] | null) ?? [];
      });
      return {
        value: row.value as string,
        projectIds: row.project_ids as string[],
        lastSeen: row.last_seen as Date,
        metricCount: Number(row.metric_count),
        pointCount: Number(row.point_count),
        co,
      };
    });

    return { sources, executionTimeMs: Date.now() - start };
  }

  async getMetricSourceSeries(params: MetricSourceSeriesParams): Promise<MetricSourceSeriesResult> {
    const start = Date.now();
    const s = this.schema;
    const sqlParams = new SqlParams();
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const conditions = [
      `project_id = ANY(${sqlParams.add(pids)})`,
      `time >= ${sqlParams.add(params.from)}`,
      `time <= ${sqlParams.add(params.to)}`,
    ];
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`organization_id = ANY(${sqlParams.add(oids)})`);
    }
    const keys = [...new Set(params.keys)];
    const columns = keys.map((key, i) => `COALESCE(${metricAttrText('resource', sqlParams.add(key))}, '') AS v_${i}`);
    const result = await this.runQuery(
      `SELECT * FROM (
         SELECT project_id::text AS project_id, metric_name, ${columns.join(', ')},
                MIN(time) AS first_seen, MAX(time) AS last_seen
         FROM ${s}.metrics
         WHERE ${conditions.join(' AND ')}
         GROUP BY metrics.project_id, metric_name, ${keys.map((_, i) => i + 3).join(', ')}
       ) g
       WHERE ${keys.map((_, i) => `v_${i} <> ''`).join(' OR ')}`,
      sqlParams.values,
    );
    return {
      series: result.rows.map((row: Record<string, unknown>) => ({
        projectId: row.project_id as string,
        metricName: row.metric_name as string,
        values: Object.fromEntries(keys.map((key, i) => [key, row[`v_${i}`] as string])),
        firstSeen: row.first_seen as Date,
        lastSeen: row.last_seen as Date,
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  async deleteMetricsByTimeRange(params: DeleteMetricsByTimeRangeParams): Promise<DeleteResult> {
    const start = Date.now();
    const s = this.schema;
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];

    const conditions = ['project_id = ANY($1)', 'time >= $2', 'time <= $3'];
    const filters: unknown[] = [];
    let idx = 4;

    if (params.metricName) {
      const names = Array.isArray(params.metricName) ? params.metricName : [params.metricName];
      conditions.push(`metric_name = ANY($${idx++})`);
      filters.push(names);
    }
    if (params.serviceName) {
      const svcs = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      conditions.push(`service_name = ANY($${idx++})`);
      filters.push(svcs);
    }

    const where = conditions.join(' AND ');

    // Exemplars first: they carry the project and the time of their metric.
    const ofMetrics = filters.length > 0 ? ` AND metric_id IN (SELECT id FROM ${s}.metrics WHERE ${where})` : '';
    // Without a lower bound, each table from the first time it has.
    const firstExemplar = await this.lowerBound('metric_exemplars', pids, params.from, params.to);
    if (firstExemplar) {
      await this.deleteRange('metric_exemplars', firstExemplar, params.to, (from, to) => ({
        sql: `DELETE FROM ${s}.metric_exemplars WHERE project_id = ANY($1) AND time >= $2 AND time <= $3${ofMetrics}`,
        values: [pids, from, to, ...filters],
      }));
    }

    const firstMetric = await this.lowerBound('metrics', pids, params.from, params.to);
    const deleted = firstMetric
      ? await this.deleteRange('metrics', firstMetric, params.to, (from, to) => ({
          sql: `DELETE FROM ${s}.metrics WHERE ${where}`,
          values: [pids, from, to, ...filters],
        }))
      : 0;

    return { deleted, executionTimeMs: Date.now() - start };
  }

  async getMetricsOverview(params: MetricsOverviewParams): Promise<MetricsOverviewResult> {
    const start = Date.now();
    const s = this.schema;
    const projectIds = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const placeholders: unknown[] = [params.from, params.to, projectIds];

    let serviceFilter = '';
    if (params.serviceName) {
      placeholders.push(params.serviceName);
      serviceFilter = ` AND service_name = $${placeholders.length}`;
    }

    // Try continuous aggregate first
    let rows: Record<string, unknown>[];
    try {
      const sql = `
        SELECT
          metric_name, metric_type, service_name,
          SUM(point_count)::bigint AS point_count,
          CASE WHEN SUM(point_count) > 0
            THEN SUM(sum_value) / SUM(point_count)
            ELSE 0
          END AS avg_value,
          MIN(min_value) AS min_value,
          MAX(max_value) AS max_value
        FROM ${s}.metrics_hourly_stats
        -- The hour the range starts in counts whole: leaving it out lost its points.
        WHERE bucket >= time_bucket('1 hour', $1::timestamptz) AND bucket <= $2
          AND project_id = ANY($3)
          ${serviceFilter}
        GROUP BY metric_name, metric_type, service_name
        ORDER BY service_name, metric_name
      `;
      const result = await this.runQuery(sql, placeholders);
      rows = result.rows;
    } catch {
      // Fallback to raw metrics table
      const sql = `
        SELECT
          metric_name, metric_type, service_name,
          COUNT(*)::bigint AS point_count,
          AVG(value) AS avg_value,
          MIN(value) AS min_value,
          MAX(value) AS max_value
        FROM ${s}.metrics
        WHERE time >= $1 AND time <= $2
          AND project_id = ANY($3)
          ${serviceFilter}
        GROUP BY metric_name, metric_type, service_name
        ORDER BY service_name, metric_name
      `;
      const result = await this.runQuery(sql, placeholders);
      rows = result.rows;
    }

    // Get latest value per metric (from raw table, last 5 min)
    const latestPlaceholders: unknown[] = [new Date(Date.now() - 5 * 60 * 1000), projectIds];
    let latestServiceFilter = '';
    if (params.serviceName) {
      latestPlaceholders.push(params.serviceName);
      latestServiceFilter = ` AND service_name = $${latestPlaceholders.length}`;
    }

    let latestMap = new Map<string, number>();
    try {
      const latestSql = `
        SELECT DISTINCT ON (metric_name, service_name)
          metric_name, service_name, value AS latest_value
        FROM ${s}.metrics
        WHERE time >= $1 AND project_id = ANY($2)
          ${latestServiceFilter}
        ORDER BY metric_name, service_name, time DESC
      `;
      const { rows: latestRows } = await this.runQuery(latestSql, latestPlaceholders);
      latestMap = new Map(
        latestRows.map((r: Record<string, unknown>) => [
          `${r.metric_name}:${r.service_name}`,
          Number(r.latest_value),
        ]),
      );
    } catch {
      // If latest value query fails, just use avg from the aggregate
    }

    const serviceMap = new Map<string, MetricOverviewItem[]>();
    for (const row of rows) {
      const serviceName = row.service_name as string;
      const key = `${row.metric_name}:${serviceName}`;
      const item: MetricOverviewItem = {
        metricName: row.metric_name as string,
        metricType: (row.metric_type as MetricType) || 'gauge',
        serviceName,
        latestValue: latestMap.get(key) ?? Number(row.avg_value) ?? 0,
        avgValue: Number(row.avg_value) ?? 0,
        minValue: Number(row.min_value) ?? 0,
        maxValue: Number(row.max_value) ?? 0,
        pointCount: Number(row.point_count) ?? 0,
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
}

function mapRowToLogRecord(row: Record<string, unknown>): LogRecord {
  return {
    time: row.time as Date,
    organizationId: row.organization_id as string | undefined,
    projectId: row.project_id as string,
    service: row.service as string,
    level: row.level as LogLevel,
    message: row.message as string,
    metadata: row.metadata as Record<string, unknown> | undefined,
    traceId: row.trace_id as string | undefined,
    spanId: row.span_id as string | undefined,
    sessionId: row.session_id as string | undefined,
    hostname: row.hostname as string | undefined,
  };
}

function mapRowToStoredLogRecord(row: Record<string, unknown>): StoredLogRecord {
  return {
    id: row.id as string,
    ...mapRowToLogRecord(row),
  };
}

function mapRowToSpanRecord(row: Record<string, unknown>): SpanRecord {
  return {
    time: row.time as Date,
    spanId: row.span_id as string,
    traceId: row.trace_id as string,
    parentSpanId: row.parent_span_id as string | undefined,
    organizationId: row.organization_id as string | undefined,
    projectId: row.project_id as string,
    serviceName: row.service_name as string,
    operationName: row.operation_name as string,
    startTime: row.start_time as Date,
    endTime: row.end_time as Date,
    durationMs: readSpanDurationMs(row.duration_ms, row.duration_us),
    kind: row.kind as SpanKind | undefined,
    statusCode: row.status_code as SpanStatusCode | undefined,
    statusMessage: row.status_message as string | undefined,
    attributes: row.attributes as Record<string, unknown> | undefined,
    events: row.events as Array<Record<string, unknown>> | undefined,
    links: row.links as Array<Record<string, unknown>> | undefined,
    resourceAttributes: row.resource_attributes as Record<string, unknown> | undefined,
    scopeName: (row.scope_name as string | null) ?? undefined,
    scopeVersion: (row.scope_version as string | null) ?? undefined,
    sampleWeight: Number(row.sample_weight ?? 1),
  };
}

function mapRowToTraceRecord(row: Record<string, unknown>): TraceRecord {
  return {
    traceId: row.trace_id as string,
    organizationId: row.organization_id as string | undefined,
    projectId: row.project_id as string,
    serviceName: row.service_name as string,
    rootServiceName: row.root_service_name as string | undefined,
    rootOperationName: row.root_operation_name as string | undefined,
    startTime: row.start_time as Date,
    endTime: row.end_time as Date,
    durationMs: row.duration_ms as number,
    spanCount: row.span_count as number,
    error: row.error as boolean,
  };
}

function mapRowToStoredMetricRecord(row: Record<string, unknown>): StoredMetricRecord {
  return {
    id: row.id as string,
    time: row.time as Date,
    organizationId: row.organization_id as string,
    projectId: row.project_id as string,
    metricName: row.metric_name as string,
    metricType: row.metric_type as MetricType,
    value: Number(row.value),
    isMonotonic: row.is_monotonic as boolean | undefined,
    serviceName: row.service_name as string,
    attributes: row.attributes as Record<string, unknown> | undefined,
    resourceAttributes: row.resource_attributes as Record<string, unknown> | undefined,
    histogramData: row.histogram_data as StoredMetricRecord['histogramData'],
    hasExemplars: Boolean(row.has_exemplars),
  };
}
