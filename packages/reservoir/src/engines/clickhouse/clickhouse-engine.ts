import type { LogRegex } from '@logtide/shared';
import { createClient, type ClickHouseClient, type ClickHouseSettings, type DataFormat, type InsertParams } from '@clickhouse/client';
import { randomUUID } from 'crypto';
import { currentOrNull } from '@logtide/shared/context';
import { StorageEngine } from '../../core/storage-engine.js';
import { findRefused, notStored, RefusedRows, storedExcept } from '../../core/ingest-outcome.js';
import { cleanJson, inspectJson, mayBeUuid } from '../../core/storable.js';

const CH_SAFE_RE = /[^a-zA-Z0-9_:-]/g;
function chSafe(v: string | null | undefined): string {
  if (!v) return '-';
  const c = v.replace(CH_SAFE_RE, '');
  return c.length > 0 ? c : '-';
}
/** How long asking about a regex before a save may take. */
const PROBE_SECONDS = 5;

function chCtxComment(): string {
  if (process.env.LOGTIDE_CONTEXT_SQL_COMMENT === 'false') return '';
  const ctx = currentOrNull();
  if (!ctx) return '';
  return `/* req=${chSafe(ctx.requestId)} origin=${chSafe(ctx.origin)} org=${chSafe(
    ctx.organizationId
  )} actor=${chSafe(ctx.actor.type)}:${chSafe(ctx.actor.id)} */ `;
}
function chQueryId(operation: string): string | undefined {
  const ctx = currentOrNull();
  if (!ctx) return undefined;
  // ClickHouse rejects a query whose query_id matches one already running, so the
  // id MUST be unique per call: two concurrent same-operation queries in one
  // request would otherwise collide ("Query with id = ... is already running").
  // Keep request id + operation as a readable, greppable prefix (the request id is
  // also mirrored in the SQL log_comment for correlation) and append a random
  // suffix for uniqueness. Cap the prefix so the suffix is never truncated away
  // (ClickHouse query_id has a 100-char limit).
  const prefix = `${chSafe(ctx.requestId)}-${chSafe(operation)}`.slice(0, 90);
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}
import type {
  LogFilterParams,
  LogRecord,
  LogLevel,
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
  AggregationInterval,
  MetricRecord,
  StoredMetricRecord,
  MetricType,
  MetricQueryParams,
  MetricQueryResult,
  MetricAggregateParams,
  MetricAggregateResult,
  MetricTimeBucket,
  MetricNamesParams,
  MetricNamesResult,
  MetricLabelParams,
  MetricLabelResult,
  IngestMetricsResult,
  DeleteMetricsByTimeRangeParams,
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
  SpanFilterParams,
} from '../../core/types.js';
import { ANALYTICS_TIMEOUT_MS, FACETS_DEFAULT_LIMIT, LATENCY_HISTOGRAM_BOUNDS_MS, TRACE_FACETS_DEFAULT_LIMIT } from '../../core/constants.js';
import { asQueryTimeout } from '../../core/errors.js';
import {
  expressionRegexes,
  guardRegexRead,
  isHyperscanUnavailable,
  isRegexCompileError,
  readLimitMs,
} from '../../core/log-expression.js';
import { CLICKHOUSE_REFUSED, toRe2, usesHyperscan } from '../../core/regex-dialect.js';
import { runLogSample, sampleScope, sampleTimeLimit, type SampleWindow } from '../../core/log-sample.js';
import {
  assertTimeRange,
  normalizeDiscoverParams,
  normalizeServiceActivity,
  normalizeFacetsParams,
  normalizeHistogramParams,
  normalizeListSessionsParams,
  normalizeSpanTimeseriesParams,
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
  type SpanAggregateScope,
} from '../../core/normalize.js';
import { attachSpanSeries, buildServiceDependencies, decodeSessionCursor } from '../../core/aggregation-helpers.js';
import { mergeTraceSummaries } from '../../core/trace-merge.js';
import { readSpanDurationMs, spanDurationUs } from '../../core/span-duration.js';
import { ClickHouseQueryTranslator, insertTime, toDateTime64 } from './query-translator.js';
import {
  assembleFacets,
  assembleHistogram,
  assembleMetadataKeys,
  assembleSessions,
  translateDiscoverKeys,
  translateServiceActivity,
  translateHasSessions,
  translateListSessions,
} from './log-analytics.js';
import {
  assembleLatencyHistogram,
  assembleOperationStats,
  CLICKHOUSE_GROUP_BY_SPILL_BYTES,
  SPAN_TWO_PHASE_MAX_LIMIT,
  buildSpanConditions,
  orderSpanRows,
  spanPageKeysSql,
  spanPageSql,
  spanRowsSql,
  buildTraceConditions,
  entryProbeSql,
  latencyHistogramSql,
  normalizeEntryParams,
  operationStatsSql,
  serviceDependenciesSql,
  serviceHealthSql,
  spanTimeseriesSql,
  spanAggregateSql,
  spanAggregateSeriesSql,
  spanSeriesPoints,
  spanHeatmapSql,
  spanDurationRankSql,
  spanAttributeKeysSql,
  traceSourceSql,
  traceStatsSql,
  assembleSpanAggregate,
  traceFacetsOneReadSql,
  traceVolumeSql,
  traceOrderSql,
  type EntryMode,
  type EntryScope,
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

import { ensureAggregatingTracesTable, ensureWideTraceDuration } from './traces-table.js';
import { TracesByHour, type TracesByHourOptions } from './traces-by-hour.js';
import { tracesOfWindowSql } from './traces-by-hour-sql.js';
import { bucketsOfHours, facetsByTotals, needsDetails, pageByTotals, statsByTotals, totalsCanAnswer, volumeByTotals, type TotalsPlan } from './trace-totals.js';
import {
  assertNotMoving,
  ensureLayout,
  isDaily,
  moveStarted,
  OLD_SPANS_SORTING_KEY,
  repartitionPending,
  type RepartitionOptions,
  type RepartitionRunner,
  type RepartitionSpec,
  SPANS_ROW_KEY,
} from './repartition.js';
import { KNOWN_LOGS_LAYOUT, KNOWN_SPANS_LAYOUT, logsTableDdl, spansTableDdl, spansTableUpgrades } from './daily-tables.js';
import {
  addSpanTotalsSql, plannedRows, SPAN_TOTALS_MIN_ROWS, SPAN_TOTALS_PROJECTION, SpanTotals, totalsHours, totalsPlansSql, totalsWin, type TotalsRange, type WholeHours,
} from './span-totals.js';
import { metricAttrLabel } from '../../core/types.js';
import type { MetricSource, MetricSourceSeriesParams, MetricSourceSeriesResult, MetricSourcesParams, MetricSourcesResult } from '../../core/types.js';
import { compileMetricAttrFilters, metricAttrColumn, metricAttrLabelExpr } from './metric-attrs.js';
import { assembleServiceActivity, isVolumeOnlyFilter, splitWholeMinutes } from '../../core/log-volume.js';
import type { NativeQuery } from '../../core/query-translator.js';

export interface ClickHouseEngineOptions {
  /** Use an existing ClickHouse client instead of creating a new one */
  client?: ClickHouseClient;
  /** Table name to use (default: 'logs') */
  tableName?: string;
  /** Skip schema initialization (use when connecting to existing DB) */
  skipInitialize?: boolean;
  /**
   * Server-side time limit of the log analytics reads (count, histogram,
   * facets, metadata key discovery), as `max_execution_time` (whole
   * seconds, rounded up), so an unbounded range stops on the server instead
   * of running on after the client gives up. Default ANALYTICS_TIMEOUT_MS;
   * 0 disables it.
   */
  analyticsTimeoutMs?: number;
  /**
   * Keep hourly span totals and read long ranges from them where that saves
   * work (see span-totals.ts). Off unless true: they pay off only for dense
   * projects (about 10 million spans a day or more) and cost insert CPU, disk
   * and delete time on every install. Off, nothing is added or built and
   * nothing is read from them; totals added while it was on stay up to date
   * until dropped by hand. A delete of spans that keeps failing is replaced
   * either way (SpanTotals.unblockDeletes).
   */
  spanTotals?: boolean;
  /** Rows of spans a read must save to use them (test seam). Default SPAN_TOTALS_MIN_ROWS; 0 always uses them. */
  spanTotalsMinSpans?: number;
  /** How long a mutation of spans may keep failing before it is replaced (test seam). Default 5 minutes. */
  spanDeletePatienceS?: number;
  /**
   * `async_insert_busy_timeout_ms` of the log, span and metric inserts, which
   * wait for the flush. Every flush is a new part and every part costs a
   * merge, so a longer window means fewer parts and far fewer bytes written
   * by background merges, at the price of that much ingest latency. Default
   * DEFAULT_INSERT_FLUSH_MS.
   */
  insertFlushMs?: number;
  /**
   * Flush window of the trace summary inserts. Summaries are derived from the
   * spans and read through FINAL, so these inserts do not wait for the flush
   * and can use a long window. Default DEFAULT_TRACE_SUMMARY_FLUSH_MS; 0
   * writes them like the spans (waiting for the flush), so a summary is
   * readable as soon as upsertTraces resolves.
   */
  traceSummaryFlushMs?: number;
  /**
   * Move logs and spans tables of an older layout (monthly partitions before
   * 1.6.3, spans sorted by trace before 1.9.2) to the current one in the
   * background after initialize() (see repartition.ts). Default true; false
   * begins no move, and finishes or removes one that was interrupted.
   */
  autoRepartition?: boolean;
  /** Tuning of that move (test seam). */
  repartitionOptions?: RepartitionOptions;
  /**
   * Keep the trace summaries by start hour too, so the reads of a time range
   * cost what the range holds and not the whole history (see
   * traces-by-hour.ts). They cover the ranges after the upgrade. false reads
   * `traces` and creates no tables; existing ones stay up to date. Default true.
   */
  tracesByHour?: boolean;
  /** Tuning of their maintenance (test seam). */
  tracesByHourOptions?: TracesByHourOptions;
}

/** Whether a CREATE TABLE statement declares the named projection. */
export function projectionDeclared(createTableQuery: string, name: string): boolean {
  return new RegExp(`\\bPROJECTION\\s+\`?${name}\`?[\\s(]`).test(createTableQuery);
}

/** Whether the hourly span totals know everything a span filter and its dimensions ask for. */
function hasTotals(params: SpanFilterParams & Pick<SpanAggregateParams, 'groupBy'>): boolean {
  return params.minDurationMs === undefined && params.maxDurationMs === undefined && !params.durationComparisons?.length
    && !params.attributeFilters?.length && !params.groupBy?.some((dim) => 'attribute' in dim);
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** How much longer than the server limit the client of the timed reads waits for the answer. */
const REQUEST_TIMEOUT_MARGIN_MS = 10_000;
/** Longest delay a Node timer takes. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Request timeout of the client of the timed reads: above the server limit
 * (`max_execution_time`, whole seconds) whatever it is, never below the
 * configured client timeout; without a server limit (0) the client adds none.
 */
export function analyticsRequestTimeoutMs(connectionTimeoutMs: number | undefined, analyticsTimeoutMs: number): number {
  if (!(analyticsTimeoutMs > 0)) return MAX_TIMER_MS;
  const server = Math.ceil(analyticsTimeoutMs / 1000) * 1000 + REQUEST_TIMEOUT_MARGIN_MS;
  return Math.min(MAX_TIMER_MS, Math.max(server, connectionTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
}

/**
 * Trace lists of ranges up to this long are read in one statement (traceWindowRows), as a live tail polls them. That
 * costs a key lookup per trace: up to TRACE_WINDOW_SHORT_MS always, up to TRACE_WINDOW_MS only when the window holds few
 * traces (the window of a quiet project grows while nothing arrives).
 */
const TRACE_WINDOW_MS = 10 * 60_000;
const TRACE_WINDOW_SHORT_MS = 30_000;
/** The columns of a trace summary that mapClickHouseRowToTraceRecord reads. */
const TRACE_COLUMNS =
  'trace_id, organization_id, project_id, service_name, root_service_name, root_operation_name, start_time, end_time, duration_ms, span_count, error';

export const DEFAULT_INSERT_FLUSH_MS = 2_000;
export const DEFAULT_TRACE_SUMMARY_FLUSH_MS = 10_000;

/**
 * Partitions (daily YYYYMMDD or monthly YYYYMM ids) of days before 1970. The
 * min_time and max_time of their parts in system.parts overflow (a 1900 row
 * reads 2042), so only the id tells their time.
 */
const BEFORE_1970_PARTITION =
  "(match(partition_id, '^[0-9]{8}$') AND toUInt32(partition_id) < 19700101 OR match(partition_id, '^[0-9]{6}$') AND toUInt32(partition_id) < 197001)";

/**
 * ClickHouse errors about the text of a row, by code: it cannot be parsed or
 * does not fit the column. Anything else is a failure of the service.
 */
const UNREADABLE_ROW = new Set([
  '6', // CANNOT_PARSE_TEXT
  '25', // CANNOT_PARSE_ESCAPE_SEQUENCE
  '26', // CANNOT_PARSE_QUOTED_STRING
  '27', // CANNOT_PARSE_INPUT_ASSERTION_FAILED
  '38', // CANNOT_PARSE_DATE
  '41', // CANNOT_PARSE_DATETIME
  '69', // ARGUMENT_OUT_OF_BOUND
  '72', // CANNOT_PARSE_NUMBER
  '117', // INCORRECT_DATA
  '321', // VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE
  '349', // CANNOT_INSERT_NULL_IN_ORDINARY_COLUMN
  '376', // CANNOT_PARSE_UUID
  '467', // CANNOT_PARSE_BOOL
]);

function isUnreadableRow(err: unknown): boolean {
  return UNREADABLE_ROW.has(String((err as { code?: unknown } | null)?.code));
}

/**
 * The rows of one insert are in more daily partitions than ClickHouse takes in
 * a block (100): old data sent late. It shares its code with a table that has
 * too many parts, which is the service.
 */
function isTooManyPartitions(err: unknown): boolean {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  return String(code) === '252' && /too many partitions/i.test(String(message));
}

/** The user may not use table functions (CREATE TEMPORARY TABLE), or may not write to them. */
function isDenied(err: unknown): boolean {
  return ['164', '497'].includes(String((err as { code?: unknown } | null)?.code));
}

/** Pieces a batch is inserted in at most: each one is a part to merge. */
const MAX_PIECES = 128;

/**
 * The search for unreadable rows where they cannot be parsed without storing
 * them: `write` inserts rows [start, end) for good, or none of them. A failure
 * of the service halfway cannot be undone, so the rows that are not in then
 * are reported one by one, unless none is.
 */
async function insertInPieces(count: number, write: (start: number, end: number) => Promise<boolean>): Promise<UnstoredRow[]> {
  const stored = new Set<number>();
  try {
    if (await write(0, count)) return [];
    return await findRefused(count, async (start, end) => {
      const ok = await write(start, end);
      if (ok) for (let i = start; i < end; i++) stored.add(i);
      return ok;
      // What is stored cannot be taken back when time runs out: only the number of pieces is limited.
    }, { maxChecks: MAX_PIECES, budgetMs: Infinity });
  } catch (err) {
    if (stored.size === 0) throw err;
    return Array.from({ length: count }, (_, index) => index).filter((i) => !stored.has(i)).map((index) => ({ index, refused: false }));
  }
}

const UINT32_MAX = 4_294_967_295;
/** duration_ms is a UInt32: 49.7 days. ClickHouse would wrap a longer one around without a word. */
const uint32 = (value: number): number => Math.max(0, Math.min(UINT32_MAX, Math.round(value)));

export class ClickHouseEngine extends StorageEngine {
  private client: ClickHouseClient | null = null;
  private analyticsClient: ClickHouseClient | null = null;
  private readonly refusedRows = new RefusedRows();
  private ownsClient: boolean;
  private translator: ClickHouseQueryTranslator;
  private options: ClickHouseEngineOptions;
  private repartitioning: Promise<void> = Promise.resolve();
  private repartitionTimer: ReturnType<typeof setTimeout> | undefined;
  private repartitionStopped = false;
  private readonly repartitionWarned = new Set<string>();
  private tracesByHour: TracesByHour | null = null;
  private tracesByHourClient: ClickHouseClient | null = null;
  private maintaining: Promise<void> = Promise.resolve();
  private spanTotals: SpanTotals | null = null;
  private wholeHourZone: Promise<boolean> | null = null;
  /** Totals or spans, per projects and range, for a minute: the reads of one page decide alike. */
  private totalsChoices = new Map<string, { until: number; use: Promise<boolean> }>();
  /** Whether the server takes replace_long_file_name_to_hash (older ones refuse a table that names it). */
  private hashNames = true;

  private get tableName(): string {
    return this.options.tableName ?? 'logs';
  }

  /** The hourly span totals are opt-in (ClickHouseEngineOptions.spanTotals). */
  private get totalsOn(): boolean {
    return this.options.spanTotals === true;
  }

  private get traceSummaryFlushMs(): number {
    return this.options.traceSummaryFlushMs ?? DEFAULT_TRACE_SUMMARY_FLUSH_MS;
  }

  constructor(config: StorageConfig, options: ClickHouseEngineOptions = {}) {
    super(config);
    this.options = options;
    this.ownsClient = !options.client;
    if (options.client) {
      this.client = options.client;
    }
    this.translator = new ClickHouseQueryTranslator(this.tableName);
  }

  async connect(): Promise<void> {
    if (this.client) return;
    this.client = this.newClient(this.config.connectionTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  }

  private newClient(requestTimeoutMs: number): ClickHouseClient {
    return createClient({
      url: `http://${this.config.host}:${this.config.port}`,
      username: this.config.username,
      password: this.config.password,
      database: this.config.database,
      max_open_connections: this.config.poolSize ?? 50,
      request_timeout: requestTimeoutMs,
      compression: { request: true, response: true },
      keep_alive: { enabled: true },
      clickhouse_settings: {
        async_insert: 1,
        wait_for_async_insert: 1,
        max_threads: 2,
      },
    });
  }

  /**
   * The client of the timed reads (runNativeTimed). The request timeout is a
   * setting of the whole client, so these get their own, opened on first use,
   * which outwaits max_execution_time: the server answers first, with a
   * timeout error. An injected client is used as it is.
   */
  private getAnalyticsClient(): ClickHouseClient {
    const client = this.getClient();
    if (!this.ownsClient) return client;
    this.analyticsClient ??= this.newClient(
      analyticsRequestTimeoutMs(this.config.connectionTimeoutMs, this.options.analyticsTimeoutMs ?? ANALYTICS_TIMEOUT_MS),
    );
    return this.analyticsClient;
  }

  async disconnect(): Promise<void> {
    this.repartitionStopped = true;
    clearTimeout(this.repartitionTimer);
    if (this.tracesByHour) {
      this.tracesByHour.stop();
      // Let a running statement finish.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.maintaining, new Promise((resolve) => { timer = setTimeout(resolve, 5_000); })]);
      clearTimeout(timer);
    }
    if (this.tracesByHourClient) {
      await this.tracesByHourClient.close();
      this.tracesByHourClient = null;
    }
    if (this.analyticsClient) {
      await this.analyticsClient.close();
      this.analyticsClient = null;
    }
    if (this.client && this.ownsClient) {
      await this.client.close();
      this.client = null;
    }
  }

  async healthCheck(): Promise<HealthStatus> {
    const start = Date.now();
    try {
      await this.runQuery({ query: 'SELECT 1', format: 'JSONEachRow' }, 'health-check');
      const responseTimeMs = Date.now() - start;
      let status: HealthStatus['status'] = 'healthy';
      if (responseTimeMs >= 200) status = 'unhealthy';
      else if (responseTimeMs >= 50) status = 'degraded';
      return { status, engine: 'clickhouse', connected: true, responseTimeMs };
    } catch (err) {
      return {
        status: 'unhealthy',
        engine: 'clickhouse',
        connected: false,
        responseTimeMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async initialize(): Promise<void> {
    if (this.options.skipInitialize) return;

    // Create database if it doesn't exist (connect without specifying database)
    const bootstrapClient = createClient({
      url: `http://${this.config.host}:${this.config.port}`,
      username: this.config.username,
      password: this.config.password,
    });
    try {
      await bootstrapClient.command({
        query: `CREATE DATABASE IF NOT EXISTS ${this.config.database}`,
      });
    } finally {
      await bootstrapClient.close();
    }

    const t = this.tableName;

    // New installs get the complete daily-partitioned layout at once; the
    // ALTERs below only bring pre-1.6.3 tables up to date (no-ops otherwise).
    await this.runCommand({ query: logsTableDdl(t, true) });

    try {
      await this.runCommand({
        query: `ALTER TABLE ${t} ADD INDEX IF NOT EXISTS idx_message_fulltext message TYPE ngrambf_v1(3, 32768, 3, 0) GRANULARITY 1`,
      });
    } catch {
      // index may already exist
    }

    // Lowercase ngram index for the case-insensitive `lowerUTF8(message) LIKE`
    // predicates of text search (phrases, and the prefilter of word terms).
    // Deliberately never MATERIALIZEd: parts written after the upgrade get it at
    // ingest, older parts are still read through the bounded primary-key scan.
    try {
      if (!(await this.chObjectExists('index', t, 'idx_message_lower_ngram'))) {
        await this.runCommand({
          query: `ALTER TABLE ${t} ADD INDEX IF NOT EXISTS idx_message_lower_ngram lowerUTF8(message) TYPE ngrambf_v1(3, 32768, 3, 0) GRANULARITY 1`,
        });
      }
    } catch {
      // index may already exist
    }

    try {
      await this.runCommand({
        query: `ALTER TABLE ${t} ADD INDEX IF NOT EXISTS idx_trace_id trace_id TYPE bloom_filter(0.01) GRANULARITY 1`,
      });
    } catch {
      // index may already exist
    }

    // Bloom filter on id - lets getByIds skip data granules that don't contain
    // any of the requested UUIDs without a full project scan.
    // MATERIALIZE rewrites every existing part, so only run it the first time the
    // index is created. Re-running it on each boot queues a full-table mutation
    // that can pin ClickHouse at 100% CPU on large tables.
    try {
      if (!(await this.chObjectExists('index', t, 'idx_id'))) {
        await this.runCommand({
          query: `ALTER TABLE ${t} ADD INDEX IF NOT EXISTS idx_id id TYPE bloom_filter(0.01) GRANULARITY 1`,
        });
        await this.runCommand({
          query: `ALTER TABLE ${t} MATERIALIZE INDEX idx_id`,
        });
      }
    } catch {
      // index may already exist
    }

    try {
      await this.runCommand({
        query: `ALTER TABLE ${t} ADD INDEX IF NOT EXISTS idx_span_id span_id TYPE bloom_filter(0.01) GRANULARITY 1`,
      });
    } catch {
      // index may already exist
    }

    // session_id: the engine writes and filters on it, so existing installs that
    // predate this column need it added. New tables already have it from CREATE.
    try {
      await this.runCommand({
        query: `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS session_id Nullable(String) DEFAULT NULL`,
      });
      await this.runCommand({
        query: `ALTER TABLE ${t} ADD INDEX IF NOT EXISTS idx_session_id session_id TYPE bloom_filter(0.01) GRANULARITY 1`,
      });
    } catch {
      // column/index may already exist
    }

    // Pre-1.6.3 tables carry proj_service_time, a full second copy of every log
    // that doubled each insert, merge and retention mutation. Dropping it only
    // removes the projection files (the rest of each part is hardlinked).
    await this.dropProjectionIfExists(t, 'proj_service_time');

    // Aggregate projection of the log volume per minute, project, level and
    // service: histograms and counts of volume-only filters read it instead
    // of the logs (0.02 s instead of 0.8 s over 36 million logs). ClickHouse
    // keeps it inside every part, so inserts, merges and ALTER DELETE
    // mutations (retention) keep it exact. The one-time MATERIALIZE of the
    // existing parts runs in the background; parts without it are read as
    // logs meanwhile, with the same result.
    // A monthly table about to move to daily partitions gets it with the new
    // layout: materializing it first would read the whole old table for nothing.
    try {
      const moving = this.options.autoRepartition !== false && !isDaily(await this.partitionKeyOf(t));
      if (!moving && !(await this.chObjectExists('projection', t, 'proj_minute_volume'))) {
        await this.runCommand({
          query: `ALTER TABLE ${t} ADD PROJECTION IF NOT EXISTS proj_minute_volume (SELECT project_id, toStartOfMinute(time), level, service, count() GROUP BY project_id, toStartOfMinute(time), level, service)`,
        });
        await this.runCommand({
          query: `ALTER TABLE ${t} MATERIALIZE PROJECTION proj_minute_volume`,
        });
      }
    } catch {
      // projection may already exist
    }

    // Materialized column for hostname - extracted from metadata JSON once at ingest time.
    // Eliminates JSONExtractString() calls on every DISTINCT/filter query row.
    // Gate the explicit MATERIALIZE so the one-time backfill of existing parts runs
    // only at creation; re-issuing it every boot queues a full-table rewrite mutation.
    // New parts get the column at ingest regardless.
    try {
      if (!(await this.chObjectExists('column', t, 'hostname'))) {
        await this.runCommand({
          query: `ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS hostname String MATERIALIZED JSONExtractString(metadata, 'hostname')`,
        });
        await this.runCommand({
          query: `ALTER TABLE ${t} MATERIALIZE COLUMN hostname`,
        });
      }
    } catch {
      // column may already exist
    }

    // Spans table
    const totals = this.totalsOn;
    try {
      await this.runCommand({ query: spansTableDdl('spans', true, { totals }) });
    } catch (err) {
      if (!/replace_long_file_name_to_hash/.test(String((err as Error)?.message))) throw err;
      this.hashNames = false;
      await this.runCommand({ query: spansTableDdl('spans', true, { totals, hashNames: false }) });
    }

    try {
      await this.runCommand({
        query: `ALTER TABLE spans ADD INDEX IF NOT EXISTS idx_spans_trace_id trace_id TYPE bloom_filter(0.01) GRANULARITY 1`,
      });
    } catch { /* index may already exist */ }

    try {
      await this.runCommand({
        query: `ALTER TABLE spans ADD INDEX IF NOT EXISTS idx_spans_parent parent_span_id TYPE bloom_filter(0.01) GRANULARITY 1`,
      });
    } catch { /* index may already exist */ }

    // Instrumentation scope, sample weight and attribute index (1.9.0): spans tables created before lack them.
    for (const query of spansTableUpgrades('spans', 'keep')) await this.runCommand({ query });

    // Hourly totals (1.9.0). Their files have long names, up to 191 bytes, and
    // some file systems (eCryptfs) take 143: those would refuse every larger
    // insert, so file names are shortened in any case (also with the totals
    // off: an earlier start may have added them). Nothing depends on the
    // totals themselves: refreshSpanTotals() adds them too.
    if (this.hashNames) {
      try {
        await this.runCommand({ query: 'ALTER TABLE spans MODIFY SETTING replace_long_file_name_to_hash = 1' });
      } catch {
        this.hashNames = false; // a server without the setting
      }
    }
    if (totals) {
      try {
        await this.runCommand({ query: addSpanTotalsSql('spans') });
      } catch (err) {
        console.warn('[ClickHouse] Could not add the hourly span totals, long ranges are read from the spans:', err);
      }
    }

    // Same full-copy projection as on logs (see above).
    await this.dropProjectionIfExists('spans', 'proj_service_time');

    // Traces table: AggregatingMergeTree of partial summaries (issue #309),
    // migrated once from the pre-1.6.1 ReplacingMergeTree under a lock.
    // Its own client: the copy and its check scan the whole table, so they get
    // no request timeout, no thread cap and no async insert.
    const createTraces = async () => {
      const migrationClient = this.longRunningClient();
      try {
        await ensureAggregatingTracesTable(this.repartitionRunner(migrationClient));
        await ensureWideTraceDuration(this.repartitionRunner(migrationClient));
      } finally {
        await migrationClient.close();
      }
    };
    // The by-hour tables behind the reads of a time range come with it.
    this.tracesByHourClient = this.longRunningClient();
    this.tracesByHour = new TracesByHour(
      this.repartitionRunner(this.getClient()), this.repartitionRunner(this.tracesByHourClient),
      { build: this.options.tracesByHour !== false, ...this.options.tracesByHourOptions },
    );
    await createTraces();
    await this.tracesByHour.dropObsolete();

    // Metrics table
    await this.runCommand({
      query: `
        CREATE TABLE IF NOT EXISTS metrics (
          time            DateTime64(3) NOT NULL,
          id              UUID DEFAULT generateUUIDv4(),
          organization_id Nullable(String) DEFAULT NULL,
          project_id      String NOT NULL,
          metric_name     LowCardinality(String) NOT NULL,
          metric_type     LowCardinality(String) NOT NULL,
          value           Float64 NOT NULL DEFAULT 0,
          is_monotonic    Nullable(UInt8) DEFAULT NULL,
          service_name    LowCardinality(String) NOT NULL DEFAULT 'unknown',
          attributes      String DEFAULT '{}',
          resource_attributes String DEFAULT '{}',
          histogram_data  Nullable(String) DEFAULT NULL,
          has_exemplars   UInt8 NOT NULL DEFAULT 0
        )
        ENGINE = MergeTree()
        PARTITION BY toYYYYMM(time)
        ORDER BY (project_id, metric_name, time)
        SETTINGS index_granularity = 8192
      `,
    });

    // Metric exemplars table
    await this.runCommand({
      query: `
        CREATE TABLE IF NOT EXISTS metric_exemplars (
          time            DateTime64(3) NOT NULL,
          id              UUID DEFAULT generateUUIDv4(),
          metric_id       String NOT NULL,
          organization_id Nullable(String) DEFAULT NULL,
          project_id      String NOT NULL,
          exemplar_value  Float64 NOT NULL,
          exemplar_time   Nullable(DateTime64(3)) DEFAULT NULL,
          trace_id        Nullable(String) DEFAULT NULL,
          span_id         Nullable(String) DEFAULT NULL,
          attributes      String DEFAULT '{}'
        )
        ENGINE = MergeTree()
        PARTITION BY toYYYYMM(time)
        ORDER BY (project_id, metric_id, time)
        SETTINGS index_granularity = 8192
      `,
    });

    // Metrics hourly rollup (target table for materialized view)
    await this.runCommand({
      query: `
        CREATE TABLE IF NOT EXISTS metrics_hourly_rollup (
          bucket DateTime NOT NULL,
          project_id String NOT NULL,
          metric_name LowCardinality(String) NOT NULL,
          metric_type LowCardinality(String) NOT NULL,
          service_name LowCardinality(String) NOT NULL,
          point_count UInt64,
          value_sum Float64,
          min_value Float64,
          max_value Float64
        )
        ENGINE = MergeTree()
        PARTITION BY toYYYYMM(bucket)
        ORDER BY (project_id, metric_name, service_name, bucket)
      `,
    });

    // Materialized view: auto-populates hourly rollup on insert to metrics
    await this.runCommand({
      query: `
        CREATE MATERIALIZED VIEW IF NOT EXISTS metrics_hourly_rollup_mv
        TO metrics_hourly_rollup AS
        SELECT
          toStartOfHour(time) AS bucket,
          project_id,
          metric_name,
          metric_type,
          service_name,
          count() AS point_count,
          sum(value) AS value_sum,
          min(value) AS min_value,
          max(value) AS max_value
        FROM metrics
        GROUP BY bucket, project_id, metric_name, metric_type, service_name
      `,
    });

    // Metrics daily rollup
    await this.runCommand({
      query: `
        CREATE TABLE IF NOT EXISTS metrics_daily_rollup (
          bucket DateTime NOT NULL,
          project_id String NOT NULL,
          metric_name LowCardinality(String) NOT NULL,
          metric_type LowCardinality(String) NOT NULL,
          service_name LowCardinality(String) NOT NULL,
          point_count UInt64,
          value_sum Float64,
          min_value Float64,
          max_value Float64
        )
        ENGINE = MergeTree()
        PARTITION BY toYYYYMM(bucket)
        ORDER BY (project_id, metric_name, service_name, bucket)
      `,
    });

    // Materialized view: auto-populates daily rollup on insert to metrics
    await this.runCommand({
      query: `
        CREATE MATERIALIZED VIEW IF NOT EXISTS metrics_daily_rollup_mv
        TO metrics_daily_rollup AS
        SELECT
          toStartOfDay(time) AS bucket,
          project_id,
          metric_name,
          metric_type,
          service_name,
          count() AS point_count,
          sum(value) AS value_sum,
          min(value) AS min_value,
          max(value) AS max_value
        FROM metrics
        GROUP BY bucket, project_id, metric_name, metric_type, service_name
      `,
    });

    // Not awaited: on a large install the copy takes a while, and the old
    // tables keep serving reads and writes meanwhile.
    clearTimeout(this.repartitionTimer);
    this.repartitionStopped = false;
    this.repartitioning = this.repartitionTables();
    this.maintaining = this.tracesByHour?.maintain() ?? Promise.resolve();
  }

  async migrate(_version: string): Promise<void> {
    // placeholder
  }

  async ingest(logs: LogRecord[]): Promise<IngestResult> {
    if (logs.length === 0) {
      return { ingested: 0, failed: 0, durationMs: 0 };
    }

    const start = Date.now();

    try {
      const values = logs.map((log) => this.toClickHouseRow(log));
      return storedExcept(logs.length, await this.insertRows(this.tableName, values, 'ingest-logs'), start);
    } catch (err) {
      return notStored(logs.length, err, start);
    }
  }

  async ingestReturning(logs: LogRecord[]): Promise<IngestReturningResult> {
    if (logs.length === 0) {
      return { ingested: 0, failed: 0, durationMs: 0, rows: [] };
    }

    const start = Date.now();

    // Use provided IDs or generate client-side since ClickHouse has no RETURNING
    const logsWithIds = logs.map((log) => ({
      id: log.id ?? randomUUID(),
      ...this.toClickHouseRow(log),
    }));

    try {
      const unstored = await this.insertRows(this.tableName, logsWithIds, 'ingest-logs-returning');

      const all: StoredLogRecord[] = logsWithIds.map((row, i) => ({
        id: row.id,
        time: logs[i].time,
        projectId: logs[i].projectId,
        service: logs[i].service,
        level: logs[i].level,
        message: logs[i].message,
        metadata: logs[i].metadata,
        traceId: logs[i].traceId,
        spanId: logs[i].spanId,
        hostname: logs[i].hostname,
      }));

      const left = new Set(unstored.map((row) => row.index));
      const rows = left.size === 0 ? all : all.filter((_, i) => !left.has(i));
      return { ...storedExcept(logs.length, unstored, start), rows };
    } catch (err) {
      return { ...notStored(logs.length, err, start), rows: [] };
    }
  }

  async query(params: QueryParams): Promise<QueryResult<StoredLogRecord>> {
    return this.regexRead(params, async (hasRegex) => {
      const start = Date.now();
      const native = this.translator.translateQuery(params);
      const limit = (native.metadata?.limit as number) ?? 50;
      const offset = params.offset ?? 0;

      const args = {
        query: native.query as string,
        query_params: (native.parameters as Record<string, unknown>[])[0],
        format: 'JSONEachRow' as const,
      };
      const resultSet = hasRegex
        ? await this.runAnalyticsQuery({ ...args, ...this.analyticsSettings(params) }, 'query')
        : await this.runQuery(args);
      const rows = await resultSet.json() as Record<string, unknown>[];
      const hasMore = rows.length > limit;
      const trimmedRows = hasMore ? rows.slice(0, limit) : rows;

      let nextCursor: string | undefined;
      if (hasMore) {
        const last = trimmedRows[trimmedRows.length - 1];
        const lastTime = parseClickHouseTime(last.time);
        const cursorStr = `${lastTime.toISOString()},${last.id}`;
        nextCursor = Buffer.from(cursorStr).toString('base64');
      }

      const logs = trimmedRows.map(mapClickHouseRowToStoredLogRecord);

      return {
        logs,
        total: trimmedRows.length,
        hasMore,
        limit,
        offset,
        nextCursor,
        executionTimeMs: Date.now() - start,
      };
    });
  }

  async aggregate(params: AggregateParams): Promise<AggregateResult> {
    const start = Date.now();
    const native = this.translator.translateAggregate(params);

    const resultSet = await this.runQuery({
      query: native.query as string,
      query_params: (native.parameters as Record<string, unknown>[])[0],
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json() as Record<string, unknown>[];

    const bucketMap = new Map<string, TimeBucket>();

    for (const row of rows) {
      const bucketTime = parseClickHouseTime(row.bucket);
      const key = bucketTime.toISOString();
      let bucket = bucketMap.get(key);
      if (!bucket) {
        bucket = { bucket: bucketTime, total: 0, byLevel: {} as Record<LogLevel, number> };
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
    const resultSet = await this.runQuery({
      query: `SELECT * FROM ${this.tableName} WHERE id = {p_id:UUID} AND project_id = {p_project_id:String} LIMIT 1`,
      query_params: { p_id: params.id, p_project_id: params.projectId },
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json() as Record<string, unknown>[];
    return rows.length > 0 ? mapClickHouseRowToStoredLogRecord(rows[0]) : null;
  }

  async getByIds(params: GetByIdsParams): Promise<StoredLogRecord[]> {
    if (params.ids.length === 0) return [];
    const range =
      (params.from ? ' AND time >= {p_from:DateTime64(3)}' : '') + (params.to ? ' AND time <= {p_to:DateTime64(3)}' : '');
    const resultSet = await this.runQuery({
      query: `SELECT * FROM ${this.tableName} WHERE id IN {p_ids:Array(UUID)} AND project_id = {p_project_id:String}${range} ORDER BY time DESC`,
      query_params: {
        p_ids: params.ids,
        p_project_id: params.projectId,
        ...(params.from && { p_from: toDateTime64(params.from) }),
        ...(params.to && { p_to: toDateTime64(params.to) }),
      },
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json() as Record<string, unknown>[];
    return rows.map(mapClickHouseRowToStoredLogRecord);
  }

  async count(params: CountParams): Promise<CountResult> {
    return this.regexRead(params, async () => {
      const start = Date.now();
      if (isVolumeOnlyFilter(params)) {
        const split = splitWholeMinutes(params);
        if (split.minutes) {
          const counts = await Promise.all([
            this.runCountQuery(this.translator.translateMinuteVolume(params, split.minutes)),
            ...split.edges.map((edge) => this.runCountQuery(this.translator.translateCount({ ...params, ...edge }))),
          ]);
          return { count: counts.reduce((sum, n) => sum + n, 0), executionTimeMs: Date.now() - start };
        }
      }
      const native = this.translator.translateCount(params);
      const resultSet = await this.runAnalyticsQuery({
        query: native.query as string,
        query_params: (native.parameters as Record<string, unknown>[])[0],
        format: 'JSONEachRow',
        ...this.analyticsSettings(params),
      }, 'count');
      const rows = await resultSet.json() as Record<string, unknown>[];
      return {
        count: Number(rows[0]?.count ?? 0),
        executionTimeMs: Date.now() - start,
      };
    });
  }

  /** JSONEachRow rows of a translated analytics read, under the analytics time limit. */
  private async runAnalyticsRows(native: NativeQuery, op: string): Promise<Record<string, unknown>[]> {
    const resultSet = await this.runAnalyticsQuery({
      query: native.query as string,
      query_params: (native.parameters as Record<string, unknown>[])[0],
      format: 'JSONEachRow',
      ...this.analyticsSettings(),
    }, op);
    return (await resultSet.json()) as Record<string, unknown>[];
  }

  private async runCountQuery(native: NativeQuery): Promise<number> {
    const resultSet = await this.runAnalyticsQuery({
      query: native.query as string,
      query_params: (native.parameters as Record<string, unknown>[])[0],
      format: 'JSONEachRow',
      ...this.analyticsSettings(),
    }, 'count');
    const rows = await resultSet.json() as Record<string, unknown>[];
    return Number(rows[0]?.count ?? 0);
  }

  async countEstimate(params: CountParams): Promise<CountResult> {
    // ClickHouse counts fast enough to be exact, without SAMPLE BY there is no cheap
    // estimate. A count that runs out of time must not fail a page whose rows are
    // ready: nothing was counted, and the caller knows the rows it has.
    const start = Date.now();
    try {
      return await this.count(params);
    } catch (err) {
      if (!asQueryTimeout(err, 0, 'clickhouse')) throw err;
      return { count: 0, accuracy: 'lowerBound', executionTimeMs: Date.now() - start };
    }
  }

  async histogram(params: LogHistogramParams): Promise<LogHistogramResult> {
    return this.regexRead(params, async () => {
      // Validate (bucket size, bucket count, time range) before any query; the
      // client already did, but the engine may be called directly.
      const normalized = normalizeHistogramParams(params);
      // Volume-only filters with minute-multiple buckets: whole minutes from
      // the proj_minute_volume projection, the partial edge minutes as logs.
      if (normalized.bucketSeconds % 60 === 0 && isVolumeOnlyFilter(normalized)) {
        const split = splitWholeMinutes(normalized);
        if (split.minutes) {
          const parts = await Promise.all([
            this.runAnalyticsRows(this.translator.translateMinuteVolume(normalized, split.minutes, normalized.bucketSeconds * 1000), 'histogram'),
            ...split.edges.map((edge) => this.runAnalyticsRows(this.translator.translateHistogram({ ...normalized, ...edge }), 'histogram')),
          ]);
          return assembleHistogram(normalized, parts.flat());
        }
      }
      const native = this.translator.translateHistogram(normalized);
      const resultSet = await this.runAnalyticsQuery(
        {
          query: native.query as string,
          query_params: (native.parameters as Record<string, unknown>[])[0],
          format: 'JSONEachRow',
          ...this.analyticsSettings(normalized),
        },
        'histogram',
      );
      const rows = (await resultSet.json()) as Record<string, unknown>[];
      return assembleHistogram(normalized, rows);
    });
  }

  async facets(params: LogFacetsParams): Promise<LogFacetsResult> {
    return this.regexRead(params, async () => {
      // Validates fields and clamps the limit before any query (the client
      // already did, but the engine may be called directly).
      const normalized = normalizeFacetsParams(params);
      const limit = normalized.limit ?? FACETS_DEFAULT_LIMIT;
      const native = this.translator.translateFacets(normalized, limit);
      const resultSet = await this.runAnalyticsQuery(
        {
          query: native.query as string,
          query_params: (native.parameters as Record<string, unknown>[])[0],
          format: 'JSONEachRow',
          ...this.analyticsSettings(normalized),
        },
        'facets',
      );
      const rows = (await resultSet.json()) as Record<string, unknown>[];
      return assembleFacets(normalized.fields, rows, limit);
    });
  }

  async sampleLogs(params: LogSampleParams): Promise<LogSampleResult> {
    const scope = sampleScope(params);
    const ms = readLimitMs(this.options.analyticsTimeoutMs, params.expression);
    const read = (windows: SampleWindow[] | undefined, limitMs: number | undefined, sample?: { size: number; seed: number }) =>
      this.runNativeTimed(this.translator.translateLogSample(params, windows, sample), 'log-sample', {
        ...this.analyticsSettings(params).clickhouse_settings,
        ...(limitMs ? { max_execution_time: Math.ceil(limitMs / 1000) } : {}),
      });
    return this.regexRead(params, () =>
      runLogSample(
        { ...params, timeoutMs: sampleTimeLimit(params.timeoutMs, ms) },
        {
          // Exact and cheap: the minute projection answers it.
          volume: async () => ({ rows: (await this.count(scope)).count, exact: true }),
          count: async (windows, limitMs) => Number((await read(windows, limitMs))[0]?.count ?? 0),
          rows: async (windows, size, seed, limitMs) =>
            (await read(windows, limitMs, { size, seed })).map((row) => ({
              id: String(row.id),
              time: new Date(Number(row.time_ms)),
              service: String(row.service),
              level: String(row.level) as LogLevel,
              message: String(row.excerpt),
            })),
        },
      ),
    );
  }

  async discoverMetadataKeys(params: DiscoverMetadataKeysParams): Promise<MetadataKeyOccurrence[]> {
    const native = translateDiscoverKeys(normalizeDiscoverParams(params), this.tableName);
    const resultSet = await this.runAnalyticsQuery(
      {
        query: native.query as string,
        query_params: (native.parameters as Record<string, unknown>[])[0],
        format: 'JSONEachRow',
        ...this.analyticsSettings(),
      },
      'discover-keys',
    );
    return assembleMetadataKeys((await resultSet.json()) as Record<string, unknown>[]);
  }

  async getServiceActivity(params: ServiceActivityParams): Promise<ServiceActivityResult> {
    const normalized = normalizeServiceActivity(params);
    const rows = await this.runAnalyticsRows(translateServiceActivity(normalized, this.tableName), 'service-activity');
    return {
      services: assembleServiceActivity(rows.map((r) => ({ service: String(r.service), minute: Number(r.minute) * 1000 })), normalized),
      complete: true,
    };
  }

  async listSessions(params: ListSessionsParams): Promise<ListSessionsResult> {
    // Validates the window, clamps the limit and rejects an invalid cursor
    // before any query (the client already did, but the engine may be called directly).
    const normalized = normalizeListSessionsParams(params);
    const cursor = normalized.cursor !== undefined ? decodeSessionCursor(normalized.cursor) : null;
    const rows = await this.runNative(translateListSessions(normalized, normalized.limit, cursor, this.tableName), 'list-sessions');
    return assembleSessions(rows, normalized.limit, normalized.projectId);
  }

  async hasSessions(params: HasSessionsParams): Promise<boolean> {
    assertTimeRange(params.from, params.to);
    return this.hasRows(translateHasSessions(params, this.tableName));
  }

  async distinct(params: DistinctParams): Promise<DistinctResult> {
    const start = Date.now();
    const native = this.translator.translateDistinct(params);
    const resultSet = await this.runQuery({
      query: native.query as string,
      query_params: (native.parameters as Record<string, unknown>[])[0],
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json() as Record<string, unknown>[];
    return {
      values: rows.map((row) => row.value as string).filter((v) => v != null && v !== ''),
      executionTimeMs: Date.now() - start,
    };
  }

  async topValues(params: TopValuesParams): Promise<TopValuesResult> {
    const start = Date.now();
    const native = this.translator.translateTopValues(params);
    const resultSet = await this.runQuery({
      query: native.query as string,
      query_params: (native.parameters as Record<string, unknown>[])[0],
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json() as Record<string, unknown>[];
    return {
      values: rows.map((row) => ({
        value: String(row.value),
        count: Number(row.count),
        // JSONEachRow serializes DateTime64 without a zone; parseClickHouseTime
        // is the same conversion the log row mapper uses. Spread so callers that
        // did not ask for it get objects without the key.
        ...(row.last_seen != null
          ? { lastSeen: parseClickHouseTime(row.last_seen).toISOString() }
          : {}),
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  async deleteByTimeRange(params: DeleteByTimeRangeParams): Promise<DeleteResult> {
    const start = Date.now();
    const { where, queryParams } = this.translator.translateDeleteCondition(params);
    // ClickHouse mutations are async - the commands return immediately
    await this.deleteInPartitions(this.tableName, where, queryParams, params.from, params.to);
    return {
      // ClickHouse async mutations don't report row count immediately
      deleted: 0,
      executionTimeMs: Date.now() - start,
    };
  }

  /**
   * Hyperscan says what it will not run only when asked to compile it: an empty
   * value is enough, and costs nothing but the compilation.
   */
  override async regexProblem(regexes: readonly LogRegex[]): Promise<string | null> {
    for (const regex of regexes.filter(usesHyperscan)) {
      try {
        const answer = await this.runQuery(
          {
            query: "SELECT multiMatchAny(materialize(''), [{p_probe:String}])",
            query_params: { p_probe: toRe2(regex) },
            format: 'JSONEachRow',
            clickhouse_settings: { reject_expensive_hyperscan_regexps: 0, max_execution_time: PROBE_SECONDS },
            abort_signal: AbortSignal.timeout(PROBE_SECONDS * 1000),
          },
          'regex-probe',
        );
        await answer.json();
      } catch (err) {
        if (isHyperscanUnavailable(err) || isRegexCompileError(err)) return CLICKHOUSE_REFUSED;
        throw err;
      }
    }
    return null;
  }

  getCapabilities(): EngineCapabilities {
    return {
      engine: 'clickhouse',
      supportsFullTextSearch: true,
      supportsAggregations: true,
      supportsStreaming: true,
      supportsTransactions: false,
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

  private getClient(): ClickHouseClient {
    if (!this.client) {
      throw new Error('Not connected. Call connect() first.');
    }
    return this.client;
  }

  /**
   * Returns true when a data-skipping index, projection, or materialized column
   * already exists on the given table.
   *
   * Gates the one-time MATERIALIZE backfills in initialize(): MATERIALIZE is NOT
   * idempotent, so re-issuing it on every initialize() (which runs on each process
   * boot) queues a fresh full-table-rewrite mutation each time and can pin
   * ClickHouse at 100% CPU on large tables. We only want to MATERIALIZE the first
   * time an object is created.
   *
   * On any introspection error we return true (assume it exists) so we never
   * trigger a surprise full-table MATERIALIZE storm; worst case the optimization
   * is not backfilled on pre-existing parts.
   */
  private async chObjectExists(
    kind: 'index' | 'projection' | 'column',
    table: string,
    name: string,
  ): Promise<boolean> {
    // system.projections only exists from ClickHouse 24.10: read the table
    // definition instead, which every version has.
    if (kind === 'projection') {
      try {
        return projectionDeclared(await this.createTableQuery(table), name);
      } catch {
        return true;
      }
    }
    const source = kind === 'index' ? 'system.data_skipping_indices' : 'system.columns';
    try {
      const resultSet = await this.runQuery(
        {
          query: `SELECT count() AS c FROM ${source} WHERE database = {db:String} AND table = {tbl:String} AND name = {name:String}`,
          query_params: { db: this.config.database, tbl: table, name },
          format: 'JSONEachRow',
        },
        'schema-introspect',
      );
      const rows = (await resultSet.json()) as { c: string | number }[];
      return rows.length > 0 && Number(rows[0].c) > 0;
    } catch {
      return true;
    }
  }

  private async createTableQuery(table: string): Promise<string> {
    const rs = await this.runQuery(
      {
        query: 'SELECT create_table_query AS q FROM system.tables WHERE database = {db:String} AND name = {tbl:String}',
        query_params: { db: this.config.database, tbl: table },
        format: 'JSONEachRow',
      },
      'schema-introspect',
    );
    const rows = (await rs.json()) as { q: string }[];
    return rows[0]?.q ?? '';
  }

  private async partitionKeyOf(table: string): Promise<string | null> {
    const rs = await this.runQuery(
      {
        query: 'SELECT partition_key AS k FROM system.tables WHERE database = {db:String} AND name = {tbl:String}',
        query_params: { db: this.config.database, tbl: table },
        format: 'JSONEachRow',
      },
      'schema-introspect',
    );
    return ((await rs.json()) as { k: string }[])[0]?.k ?? null;
  }

  private async dropProjectionIfExists(table: string, name: string): Promise<void> {
    try {
      if (!projectionDeclared(await this.createTableQuery(table), name)) return;
      await this.runCommand({ query: `ALTER TABLE ${table} DROP PROJECTION IF EXISTS ${name}` });
    } catch (err) {
      console.warn(`[ClickHouse] Could not drop projection ${name} of ${table}:`, err);
    }
  }

  /** Runner of the table moves and their checks, on a given client. */
  private repartitionRunner(client: ClickHouseClient): RepartitionRunner {
    return {
      command: async (query, params, signal, queryId) => { await client.command({ query, query_params: params, abort_signal: signal, query_id: queryId }); },
      rows: async <T>(query: string, params?: Record<string, unknown>, signal?: AbortSignal) => {
        const rs = await client.query({ query, query_params: params, format: 'JSONEachRow', abort_signal: signal });
        return (await rs.json()) as T[];
      },
    };
  }

  /** Client for long one-time jobs: no request timeout, no execution limit, no async insert. */
  private longRunningClient(): ClickHouseClient {
    return createClient({
      url: `http://${this.config.host}:${this.config.port}`,
      username: this.config.username,
      password: this.config.password,
      database: this.config.database,
      request_timeout: 6 * 60 * 60 * 1000,
      clickhouse_settings: { max_execution_time: 0, send_progress_in_http_headers: 1, http_headers_progress_interval_ms: '10000' },
    });
  }

  /**
   * Moves the logs and spans tables to their current layout in the background
   * (see repartition.ts), and looks again until both are there: soon at a move
   * that another process holds or left behind, later each time at one that
   * fails, and now and then at a table that could not be moved. Never rejects.
   * With autoRepartition off it begins no move, but ends one that was begun.
   */
  private async repartitionTables(failures = 0): Promise<void> {
    const client = this.longRunningClient();
    const run = this.repartitionRunner(client);
    const { retryMs = 60_000, skippedRetryMs = 15 * 60_000, log = (m: string) => console.warn(m), ...options } = this.options.repartitionOptions ?? {};
    const waits: number[] = [];
    let failed = false;
    const fail = (message: string, err: unknown) => {
      if (this.repartitionStopped) return;
      failed = true;
      waits.push(Math.max(retryMs, Math.min(skippedRetryMs, retryMs * 2 ** failures)));
      console.error(`[ClickHouse] ${message}; it is tried again:`, err);
    };
    try {
      // The totals move with the table: added by an earlier start, they stay until dropped by hand.
      const totals = this.totalsOn || (await this.chObjectExists('projection', 'spans', SPAN_TOTALS_PROJECTION));
      const specs: RepartitionSpec[] = [
        { table: this.tableName, ddl: (name) => logsTableDdl(name), key: 'id', known: KNOWN_LOGS_LAYOUT },
        {
          table: 'spans',
          ddl: (name) => spansTableDdl(name, false, { totals, hashNames: this.hashNames }),
          key: SPANS_ROW_KEY,
          oldSortingKeys: [OLD_SPANS_SORTING_KEY],
          known: KNOWN_SPANS_LAYOUT,
          upgrade: (name) => spansTableUpgrades(name, 'keep'),
        },
      ];
      for (const spec of specs) {
        if (this.repartitionStopped) break;
        try {
          const there = await ensureLayout(run, spec, {
            ...options,
            stopped: () => this.repartitionStopped,
            finishOnly: this.options.autoRepartition === false,
            log: (message) => {
              // The reason a table is not moved is the same every time: once is enough.
              const reason = message.replace(/[0-9.]+/g, '');
              if (/Not moving|waits for/.test(reason) && this.repartitionWarned.has(reason)) return;
              this.repartitionWarned.add(reason);
              log(message);
            },
          });
          if (!there && (await moveStarted(run, spec.table))) waits.push(retryMs);
          else if (!there && this.options.autoRepartition !== false) waits.push(skippedRetryMs);
        } catch (err) {
          fail(`Moving ${spec.table} to its new layout failed`, err);
        }
      }
    } catch (err) {
      fail('Could not look at the layout of the tables', err);
    } finally {
      await client.close().catch(() => undefined);
      if (waits.length > 0 && !this.repartitionStopped) {
        this.repartitionTimer = setTimeout(() => {
          this.repartitioning = this.repartitionTables(failed ? failures + 1 : 0);
        }, Math.min(...waits));
        this.repartitionTimer.unref();
      }
    }
  }

  /** For deletes: also on an engine that did not run initialize(). */
  private traceSummaries(): TracesByHour {
    return this.tracesByHour ?? new TracesByHour(this.repartitionRunner(this.getClient()));
  }

  /** Resolves when ranges of traces can be read by hour (tests and benchmarks: normally that starts with the next hour). */
  async tracesByHourReady(): Promise<void> {
    while (this.tracesByHour && !(await this.tracesByHour.ready())) await new Promise((resolve) => { setTimeout(resolve, 50); });
  }

  /**
   * Runs a range read of traces, by hour where that is correct and cheaper
   * (TracesByHour.read), otherwise with `floor` null on `traces`. `byTotals`
   * answers from the hourly totals where they know the filters of the read.
   */
  private readTraces<T>(
    params: TraceQueryParams,
    query: (floor: number | null) => Promise<T>,
    byTotals?: (plan: TotalsPlan) => Promise<T | undefined>,
    details = byTotals !== undefined && needsDetails(params),
  ): Promise<T> {
    if (!this.tracesByHour || this.options.tracesByHour === false) return query(null);
    return this.tracesByHour.read(this.traceRange(params), query, byTotals && totalsCanAnswer(params) ? { details, read: byTotals } : undefined);
  }

  private traceRange({ from, to, projectId }: TraceQueryParams): { from: Date; to: Date; projectIds?: string[] } {
    return { from, to, ...(projectId ? { projectIds: Array.isArray(projectId) ? projectId : [projectId] } : {}) };
  }

  /** Resolves when this process is not moving a table. A move that another one holds, or that failed, is looked at again later. */
  async repartitionSettled(): Promise<void> {
    await this.repartitioning;
  }

  /**
   * Deletes the rows of `table` matching `where`, one partition at a time:
   * only partitions whose time range overlaps [from, to] and that hold at
   * least one matching row get a mutation, scoped to that partition. With
   * daily partitions a retention day rewrites that day only, and a mutation
   * that would change nothing is never queued.
   */
  /** `from` absent: no lower bound (rows before 1970 included). */
  private async deleteInPartitions(
    table: string,
    where: string,
    params: Record<string, unknown>,
    from: Date | null | undefined,
    to: Date | null,
  ): Promise<void> {
    const run = this.repartitionRunner(this.getClient());
    await assertNotMoving(run, table);
    // The times of a part of rows before 1970 overflow (see BEFORE_1970_PARTITION):
    // without a lower bound those partitions are always candidates.
    const bounds = [
      ...(from ? ['max_time >= toDateTime({from:DateTime64(3)})'] : []),
      ...(to ? ['min_time <= toDateTime({to:DateTime64(3)})'] : []),
    ];
    const inRange = bounds.length > 0
      ? `AND (max_time = toDateTime(0) OR (${bounds.join(' AND ')})${from ? '' : ` OR ${BEFORE_1970_PARTITION}`})`
      : '';
    const partitions = await run.rows<{ partition_id: string }>(
      `SELECT partition_id FROM system.parts
       WHERE database = currentDatabase() AND table = {t:String} AND active ${inRange}
       GROUP BY partition_id ORDER BY partition_id`,
      { t: table, ...(from ? { from: toDateTime64(from) } : {}), ...(to ? { to: toDateTime64(to) } : {}) },
    );
    for (const { partition_id: pid } of partitions) {
      if (!/^[A-Za-z0-9_-]+$/.test(pid)) continue;
      const hit = await run.rows<{ one: number }>(
        `SELECT 1 AS one FROM ${table} WHERE _partition_id = {pid:String} AND (${where}) LIMIT 1`,
        { ...params, pid },
      );
      if (hit.length === 0) continue;
      // Again: the partitions before this one take time, and a move may have begun.
      await assertNotMoving(run, table);
      await this.runCommand({
        query: `ALTER TABLE ${table} DELETE IN PARTITION ID '${pid}' WHERE ${where}`,
        query_params: params,
      });
    }
  }

  private async runCommand(args: Parameters<ClickHouseClient['command']>[0], op = 'cmd') {
    const client = this.getClient();
    const final = { ...args, query: chCtxComment() + args.query, query_id: (args as any).query_id ?? chQueryId(op) };
    return client.command(final);
  }

  /**
   * A log read that may carry user regexes: under max_execution_time, which the
   * server checks between blocks (the forms that could stay long inside one
   * value are refused, see engineRegexProblem).
   */
  private regexRead<T>(params: LogFilterParams, run: (hasRegex: boolean) => Promise<T>): Promise<T> {
    return guardRegexRead('clickhouse', params.expression, readLimitMs(this.options.analyticsTimeoutMs, params.expression), run);
  }

  /**
   * Query settings of the log analytics reads: the server stops them at
   * `max_execution_time` (TIMEOUT_EXCEEDED) instead of finishing a scan the
   * client has already timed out on.
   */
  private analyticsSettings(params?: LogFilterParams): { clickhouse_settings?: ClickHouseSettings } {
    const ms = readLimitMs(this.options.analyticsTimeoutMs, params?.expression);
    const settings: ClickHouseSettings = {
      ...(ms > 0 ? { max_execution_time: Math.ceil(ms / 1000) } : {}),
      // Hyperscan refuses counted repeats of any size unless told otherwise; its state stays bounded.
      ...(expressionRegexes(params?.expression).some(usesHyperscan) ? { reject_expensive_hyperscan_regexps: 0 } : {}),
    };
    return Object.keys(settings).length > 0 ? { clickhouse_settings: settings } : {};
  }

  /**
   * A log analytics read (the ones carrying analyticsSettings) on the client
   * that outwaits max_execution_time, so the server's timeout error arrives
   * before the HTTP client gives up (see getAnalyticsClient).
   */
  private runAnalyticsQuery<Format extends DataFormat>(
    args: { query: string; format?: Format; [k: string]: unknown },
    op: string,
  ) {
    return this.runQuery(args, op, this.getAnalyticsClient());
  }

  private async runQuery<Format extends DataFormat>(
    args: { query: string; format?: Format; [k: string]: unknown },
    op = 'query',
    client = this.getClient(),
  ) {
    const final = { ...args, query: chCtxComment() + args.query, query_id: (args as any).query_id ?? chQueryId(op) };
    // The spread loses the format literal; cast via `any` to preserve the Format generic
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return client.query<Format>(final as any);
  }

  /**
   * Inserts carry the request id in query_id only, never in log_comment: the
   * server keys the async insert buffers on the query and its settings, so a
   * per-request log_comment would give every request its own buffer and its
   * own part instead of sharing one flush.
   */
  private async runInsert(args: InsertParams<import('stream').Readable>, op = 'insert') {
    const client = this.getClient();
    const queryId = chQueryId(op);
    const final: typeof args = {
      ...args,
      clickhouse_settings: {
        async_insert: 1,
        wait_for_async_insert: 1,
        async_insert_busy_timeout_ms: this.options.insertFlushMs ?? DEFAULT_INSERT_FLUSH_MS,
        ...args.clickhouse_settings,
      },
    };
    if (queryId) {
      (final as any).query_id = queryId;
    }
    return client.insert(final);
  }

  /**
   * Inserts rows and returns the ones that are left out because ClickHouse
   * cannot read them. Rejects when nothing is known to be stored.
   *
   * There is no transaction to undo a part, so the rows are not inserted in
   * pieces: the ones to leave out are found by parsing only, into the null
   * table function, and the rest goes in with one insert. Only a batch of
   * several blocks (a million rows or 256 MB) can have stored one before the
   * error: its rows are stored twice, which is better than never.
   */
  private async insertRows(
    table: string,
    rows: Record<string, unknown>[],
    op: string,
    settings: ClickHouseSettings = {},
  ): Promise<UnstoredRow[]> {
    if (rows.length === 0) return [];
    const insert = async (values: Record<string, unknown>[], extra: ClickHouseSettings = {}): Promise<void> => {
      const args = { table, values, format: 'JSONEachRow' as const, clickhouse_settings: { ...settings, ...extra } };
      try {
        await this.runInsert(args, op);
      } catch (err) {
        if (!isTooManyPartitions(err)) throw err;
        await this.runInsert({ ...args, clickhouse_settings: { ...args.clickhouse_settings, max_partitions_per_insert_block: '0' } }, op);
      }
    };
    /** Whether ClickHouse can read the rows it is given with `write`. */
    const reads = async (write: () => Promise<unknown>): Promise<boolean> => {
      try {
        await write();
        return true;
      } catch (err) {
        if (isUnreadableRow(err)) return false;
        throw err;
      }
    };
    try {
      await insert(rows);
      return [];
    } catch (err) {
      if (!isUnreadableRow(err)) throw err;
      // What is known to be unreadable, first: half an emoji, which is replaced,
      // and an id that is no UUID, the only text column with a form of its own.
      const unstored: UnstoredRow[] = [];
      const positions: number[] = [];
      const values: Record<string, unknown>[] = [];
      let changed = false;
      rows.forEach((row, index) => {
        if ((typeof row.id === 'string' && !mayBeUuid(row.id)) || this.refusedRows.has(row)) {
          unstored.push({ index, refused: true });
          return;
        }
        const unsafe = inspectJson(row) === 'unsafe';
        if (unsafe) changed = true;
        positions.push(index);
        values.push(unsafe ? cleanJson(row) : row);
      });
      changed ||= unstored.length > 0;
      const withPositions = (found: UnstoredRow[]) => [...unstored, ...found.map((row) => ({ ...row, index: positions[row.index] }))];

      let parses: (part: Record<string, unknown>[]) => Promise<boolean>;
      try {
        const into = await this.nullTableLike(table);
        parses = (part) => reads(() =>
          this.runInsert({ table: into, values: part, format: 'JSONEachRow', clickhouse_settings: { async_insert: 0 } }, 'check-rows'));
        // The rows are fine: whatever the error was about may be stored or not.
        if (await parses(rows)) throw err;
      } catch (checkErr) {
        if (!isDenied(checkErr)) throw err;
        if (values.length === 0) return unstored;
        const now = { async_insert: 0, wait_for_async_insert: 1 } as const;
        return withPositions(await insertInPieces(values.length, (start, end) => reads(() => insert(values.slice(start, end), now))));
      }
      if (values.length === 0) return unstored;
      if (changed && (await parses(values))) {
        await insert(values);
        return unstored;
      }
      const found = await findRefused(values.length, (start, end) => parses(values.slice(start, end)), {
        onRefused: (i) => this.refusedRows.add(rows[positions[i]]),
      });
      const out = new Set(found.map((row) => row.index));
      const rest = values.filter((_, i) => !out.has(i));
      if (rest.length > 0) await insert(rest);
      return withPositions(found);
    }
  }

  /** The null table function with the columns of a table: an insert into it parses the rows and stores nothing. */
  private async nullTableLike(table: string): Promise<string> {
    const result = await this.runQuery({
      query: `SELECT name, type FROM system.columns
              WHERE database = currentDatabase() AND table = {t:String} AND default_kind NOT IN ('MATERIALIZED', 'ALIAS')
              ORDER BY position`,
      query_params: { t: table },
      format: 'JSONEachRow',
    });
    const columns = (await result.json()) as Array<{ name: string; type: string }>;
    if (columns.length === 0) throw new Error(`No columns found for ${table}`);
    const structure = columns.map(({ name, type }) => `\`${name}\` ${type}`).join(', ');
    return `FUNCTION null('${structure.replace(/[\\']/g, '\\$&')}')`;
  }

  private toClickHouseRow(log: LogRecord): Record<string, unknown> {
    const row: Record<string, unknown> = {
      time: insertTime(log.time),
      project_id: log.projectId,
      service: log.service,
      level: log.level,
      message: log.message,
      metadata: log.metadata ? JSON.stringify(log.metadata) : '{}',
      trace_id: log.traceId ?? null,
      span_id: log.spanId ?? null,
      session_id: log.sessionId ?? null,
    };
    if (log.id) {
      row.id = log.id;
    }
    return row;
  }

  // =========================================================================
  // Span & Trace Operations
  // =========================================================================

  async ingestSpans(spans: SpanRecord[]): Promise<IngestSpansResult> {
    if (spans.length === 0) return { ingested: 0, failed: 0, durationMs: 0 };

    const start = Date.now();

    try {
      const ingestedAt = Date.now();
      const values = spans.map((span) => ({
        time: insertTime(span.time),
        span_id: span.spanId,
        trace_id: span.traceId,
        parent_span_id: span.parentSpanId ?? null,
        organization_id: span.organizationId ?? null,
        project_id: span.projectId,
        service_name: span.serviceName,
        operation_name: span.operationName,
        start_time: insertTime(span.startTime),
        end_time: insertTime(span.endTime),
        duration_ms: uint32(span.durationMs),
        kind: span.kind ?? null,
        status_code: span.statusCode ?? null,
        status_message: span.statusMessage ?? null,
        attributes: span.attributes ? JSON.stringify(span.attributes) : '{}',
        events: span.events ? JSON.stringify(span.events) : '[]',
        links: span.links ? JSON.stringify(span.links) : '[]',
        resource_attributes: span.resourceAttributes ? JSON.stringify(span.resourceAttributes) : '{}',
        scope_name: span.scopeName ?? null,
        scope_version: span.scopeVersion ?? null,
        sample_weight: span.sampleWeight ?? 1,
        // Left out without one: the column default reads the whole milliseconds.
        ...(spanDurationUs(span) !== undefined ? { duration_us: spanDurationUs(span) } : {}),
        ingested_at: ingestedAt,
      }));

      return storedExcept(spans.length, await this.insertRows('spans', values, 'ingest-spans'), start);
    } catch (err) {
      return notStored(spans.length, err, start);
    }
  }

  async upsertTraces(traces: TraceRecord[]): Promise<UpsertTracesResult> {
    if (traces.length === 0) return { refused: 0 };
    // One insert of partial summaries; the AggregatingMergeTree merges rows of
    // the same trace (sum, min, max, anyLast ignoring NULL) and reads use
    // FINAL. Nothing is read first, so the result does not depend on whether
    // the spans of the batch have landed yet (async buffer) or on concurrent
    // batches of the same trace. Root names stay NULL when the batch did not
    // carry the root span, which anyLast skips.
    const refused = await this.insertRows(
      'traces',
      traces.map((trace) => ({
        trace_id: trace.traceId,
        organization_id: trace.organizationId ?? null,
        project_id: trace.projectId,
        service_name: trace.serviceName,
        root_service_name: trace.rootServiceName ?? null,
        root_operation_name: trace.rootOperationName ?? null,
        start_time: insertTime(trace.startTime),
        end_time: insertTime(trace.endTime),
        span_count: trace.spanCount,
        error: trace.error ? 1 : 0,
      })),
      'upsert-traces',
      // Fire-and-forget into a long flush window: the summaries are derived
      // data (the spans are stored and acknowledged on their own), and one
      // part every few seconds instead of one per request is what keeps the
      // merges of this table from rewriting it many times a day.
      // A view on this table that fails must not fail the insert: see traces-by-hour.ts.
      {
        materialized_views_ignore_errors: 1,
        ...(this.traceSummaryFlushMs > 0
          ? { wait_for_async_insert: 0, async_insert_busy_timeout_ms: this.traceSummaryFlushMs }
          : {}),
      },
    );
    return { refused: refused.length };
  }

  /**
   * Count, then the page in two phases (spanPageKeysSql, spanRowsSql), so the
   * heavy columns are not read for every matching span; a page above
   * SPAN_TWO_PHASE_MAX_LIMIT is one read. Each read is under the analytics
   * time limit (runNativeTimed).
   */
  async querySpans(params: SpanQueryParams): Promise<SpanQueryResult> {
    const start = Date.now();
    const limit = params.limit ?? 50;
    const offset = params.offset ?? 0;

    const queryParams: Record<string, unknown> = {};
    const where = `WHERE ${buildSpanConditions(params, queryParams).join(' AND ')}`;
    const [count] = await this.runNativeTimed(
      { query: `SELECT count() AS count FROM spans ${where}`, parameters: [queryParams] },
      'span-count',
    );
    const total = Number(count?.count ?? 0);

    let returned = 0;
    let rows: Record<string, unknown>[] = [];
    if (limit > SPAN_TWO_PHASE_MAX_LIMIT) {
      rows = await this.runNativeTimed(spanPageSql(params, limit, offset), 'span-page');
      returned = rows.length;
    } else if (limit > 0) {
      const keys = await this.runNativeTimed(spanPageKeysSql(params, limit, offset), 'span-page-keys');
      returned = keys.length;
      if (keys.length > 0) rows = orderSpanRows(params, keys, await this.runNativeTimed(spanRowsSql(params, keys), 'span-page-rows'));
    }

    return {
      spans: rows.map(mapClickHouseRowToSpanRecord),
      total,
      hasMore: offset + returned < total,
      limit,
      offset,
      executionTimeMs: Date.now() - start,
    };
  }

  async refreshSpanTotals(): Promise<boolean> {
    if (!this.totalsOn) {
      await this.spanTotalsOf().unblockDeletes();
      return true;
    }
    return this.spanTotalsOf().refresh();
  }

  /** Also with the totals off: a delete that keeps failing is replaced either way (SpanTotals.unblockDeletes). */
  private spanTotalsOf(): SpanTotals {
    this.spanTotals ??= new SpanTotals(this.repartitionRunner(this.getClient()), undefined, this.options.spanDeletePatienceS);
    return this.spanTotals;
  }

  /**
   * Runs a span analytics read from the hourly totals where the range and its
   * buckets allow it and it is cheaper, otherwise with `hours` null from the
   * spans. Only a time limit of the query is passed on: after any other
   * trouble the answer comes from the spans.
   */
  private async readSpanTotals<T>(
    projectId: string | string[],
    range: TotalsRange,
    bucketSeconds: number | undefined,
    read: (hours: WholeHours | null) => Promise<T>,
  ): Promise<T> {
    const hours = this.totalsOn ? totalsHours(range, bucketSeconds) : null;
    if (!hours || !(await this.totalsWin(Array.isArray(projectId) ? projectId : [projectId], range, hours))) return read(null);
    try {
      return await read(hours);
    } catch (err) {
      if (asQueryTimeout(err, 0, 'clickhouse')) throw err;
      console.warn('[ClickHouse] Reading the hourly span totals failed, reading the spans instead:', err);
    }
    return read(null);
  }

  /**
   * Whether the totals save real work for this range, by the plans of both
   * reads (totalsPlansSql): the cut days at the ends, the projection rows, and
   * parts without totals count. Decided once a minute per projects and range,
   * so that the reads of one page agree; false when the plans cannot be had.
   */
  private totalsWin(projectIds: string[], range: TotalsRange, hours: WholeHours): Promise<boolean> {
    const minRows = this.options.spanTotalsMinSpans ?? SPAN_TOTALS_MIN_ROWS;
    if (minRows === 0) return Promise.resolve(true);
    // Rounded to 5 minutes: a range that ends now moves with every call, its choice does not.
    const round = (d?: Date) => (d ? Math.floor(d.getTime() / 300_000) : null);
    const key = JSON.stringify([[...projectIds].sort(), round(range.from), round(range.to)]);
    const now = Date.now();
    const known = this.totalsChoices.get(key);
    if (known && known.until > now) return known.use;
    if (this.totalsChoices.size > 1000) this.totalsChoices.clear();
    const plans = totalsPlansSql(range, hours, projectIds);
    const rows = async (plan: NativeQuery) => {
      const rs = await this.runQuery({ query: plan.query as string, query_params: (plan.parameters as Record<string, unknown>[])[0], format: 'TabSeparatedRaw' }, 'span-totals-plan');
      return plannedRows(await rs.text());
    };
    const use = Promise.all([rows(plans.spans), rows(plans.totals)])
      .then(([spans, totals]) => totalsWin(spans, totals, minRows))
      .catch((err) => {
        if (!this.loggedPlanError) console.warn('[ClickHouse] Could not weigh the hourly span totals, reading the spans:', err);
        this.loggedPlanError = true;
        return false;
      });
    this.totalsChoices.set(key, { until: now + 60_000, use });
    return use;
  }

  private loggedPlanError = false;

  /** Whether the hours of the server time zone, which the calendar buckets follow, begin with those of UTC. */
  private hoursAreWhole(): Promise<boolean> {
    this.wholeHourZone ??= this.runNative({ query: 'SELECT timezoneOffset(now()) % 3600 = 0 AS whole', parameters: [{}] }, 'time-zone')
      .then(([row]) => Number(row?.whole) === 1)
      .catch(() => {
        this.wholeHourZone = null;
        return false;
      });
    return this.wholeHourZone;
  }

  /** Each read is under the analytics time limit (runNativeTimed). */
  async getOperationStats(params: OperationStatsParams): Promise<OperationStat[]> {
    const scope = normalizeEntryParams(params);
    return this.readSpanTotals(scope.projectId, scope, undefined, (hours) => this.operationStats(scope, hours));
  }

  private async operationStats(scope: EntryScope, hours: WholeHours | null): Promise<OperationStat[]> {
    if (scope.allKinds) return assembleOperationStats(await this.runNativeTimed(operationStatsSql(scope, 'all', hours), 'operation-stats'));
    let rows = await this.runNativeTimed(operationStatsSql(scope, 'kinds', hours), 'operation-stats');
    // No row means no span of the entry kinds in scope: fall back to the
    // root spans unless the kinds were explicit (Wave D ruling C1).
    if (rows.length === 0 && !scope.kindsExplicit) {
      // An operation filter does not change which spans are the entry spans:
      // entry spans in scope with none for this operation is an empty answer.
      if (scope.operationExact !== undefined && (await this.runNativeTimed(entryProbeSql(scope, hours), 'probe')).length > 0) return [];
      rows = await this.runNativeTimed(operationStatsSql(scope, 'root', hours), 'operation-stats');
    }
    return assembleOperationStats(rows);
  }

  async getLatencyHistogram(params: LatencyHistogramParams): Promise<LatencyHistogramResult> {
    // The entry selection is decided for the project and service scope, before
    // the operation filter, exactly as in getOperationStats.
    const scope = normalizeEntryParams(params);
    return this.readSpanTotals(scope.projectId, scope, undefined, async (hours) => {
      const mode: EntryMode = (await this.hasRows(entryProbeSql(scope, hours))) || scope.kindsExplicit ? 'kinds' : 'root';
      return assembleLatencyHistogram(await this.runNative(latencyHistogramSql(scope, mode, hours), 'latency-histogram'));
    });
  }

  /** Runs a translated query and returns its JSONEachRow rows. */
  private async runNative(native: NativeQuery, op: string): Promise<Record<string, unknown>[]> {
    const resultSet = await this.runQuery(
      {
        query: native.query as string,
        query_params: (native.parameters as Record<string, unknown>[])[0],
        format: 'JSONEachRow',
      },
      op,
    );
    return (await resultSet.json()) as Record<string, unknown>[];
  }

  /**
   * runNative under the analytics time limit (max_execution_time), on the
   * client that outwaits it; a timeout of either rejects with
   * QueryTimeoutError. `settings` adds query settings.
   */
  private async runNativeTimed(
    native: NativeQuery,
    op: string,
    settings?: ClickHouseSettings,
  ): Promise<Record<string, unknown>[]> {
    const ms = this.options.analyticsTimeoutMs ?? ANALYTICS_TIMEOUT_MS;
    try {
      const resultSet = await this.runQuery(
        {
          query: native.query as string,
          query_params: (native.parameters as Record<string, unknown>[])[0],
          format: 'JSONEachRow',
          ...this.analyticsSettings(),
          ...(settings ? { clickhouse_settings: { ...this.analyticsSettings().clickhouse_settings, ...settings } } : {}),
        },
        op,
        this.getAnalyticsClient(),
      );
      return (await resultSet.json()) as Record<string, unknown>[];
    } catch (err) {
      throw asQueryTimeout(err, ms, 'clickhouse') ?? err;
    }
  }

  private async hasRows(native: NativeQuery): Promise<boolean> {
    return (await this.runNative(native, 'probe')).length > 0;
  }

  async getSpansByTraceId(traceId: string, projectId: string | string[], opts?: { limit?: number }): Promise<SpanRecord[]> {
    const projectIds = Array.isArray(projectId) ? projectId : [projectId];
    // A span id stored more than once (a retried export, a client that reuses
    // ids) reads once: the copy stored last, then the one that ends last.
    const resultSet = await this.runQuery({
      query: `SELECT * FROM (SELECT * FROM spans WHERE trace_id = {traceId:String} AND project_id IN {projectIds:Array(String)} ORDER BY ingested_at DESC, end_time DESC LIMIT 1 BY span_id) ORDER BY start_time ASC, span_id ASC${opts?.limit !== undefined ? ' LIMIT {limit:UInt32}' : ''}`,
      query_params: opts?.limit !== undefined ? { traceId, projectIds, limit: opts.limit } : { traceId, projectIds },
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json<Record<string, unknown>>();
    return rows.map(mapClickHouseRowToSpanRecord);
  }

  /**
   * Count then page, each under the analytics time limit (runNativeTimed).
   * With skipTotal only the page runs, one row over the limit to know
   * whether another page exists.
   */
  async queryTraces(params: TraceQueryParams): Promise<TraceQueryResult | TraceQueryResultWithoutTotal> {
    const start = Date.now();
    const limit = params.limit ?? 50;
    const offset = params.offset ?? 0;

    const { total, rows } =
      (await this.traceWindowRows(params, limit, offset)) ??
      (await this.readTraces(
        params, (floor) => this.traceListRows(params, limit, offset, floor),
        params.sortBy === 'duration' ? undefined : (plan) => pageByTotals(params, TRACE_COLUMNS, limit, offset, plan, (native, op) => this.runNativeTimed(native, op)),
      ));
    if (total === undefined || params.skipTotal) {
      // skipTotal: no total in the answer. The totals path may still know it, which makes hasMore exact.
      return {
        traces: rows.slice(0, limit).map(mapClickHouseRowToTraceRecord),
        hasMore: total === undefined ? rows.length > limit : offset + Math.min(rows.length, limit) < total,
        limit,
        offset,
        executionTimeMs: Date.now() - start,
      };
    }
    return {
      traces: rows.map(mapClickHouseRowToTraceRecord),
      total,
      hasMore: offset + rows.length < total,
      limit,
      offset,
      executionTimeMs: Date.now() - start,
    };
  }

  /** First page and total of a range of minutes in one read, for the live tail, which polls every second; undefined when that is not possible. */
  private async traceWindowRows(params: TraceQueryParams, limit: number, offset: number): Promise<{ total: number; rows: Record<string, unknown>[] } | undefined> {
    const ms = params.to.getTime() - params.from.getTime();
    if (!this.tracesByHour || this.options.tracesByHour === false || !params.projectId || offset > 0 || limit < 1 || ms < 0 || ms > TRACE_WINDOW_MS) return undefined;
    return this.tracesByHour.readWindow(this.traceRange(params), async () => {
      const queryParams: Record<string, unknown> = { p_limit: limit };
      const source = tracesOfWindowSql(params, queryParams);
      const where = buildTraceConditions(params, queryParams).join(' AND ');
      const rows = await this.runNativeTimed(
        { query: `SELECT ${TRACE_COLUMNS}, count() OVER () AS total FROM ${source} WHERE ${where} ${traceOrderSql(params)} LIMIT {p_limit:UInt32}`, parameters: [queryParams] },
        'trace-window',
      );
      return { total: Number(rows[0]?.total ?? 0), rows };
    }, ms > TRACE_WINDOW_SHORT_MS);
  }

  private async traceListRows(
    params: TraceQueryParams, limit: number, offset: number, floor: number | null,
  ): Promise<{ total: number | undefined; rows: Record<string, unknown>[] }> {
    const queryParams: Record<string, unknown> = {};
    const source = traceSourceSql(params, queryParams, floor);
    const where = `WHERE ${buildTraceConditions(params, queryParams).join(' AND ')}`;

    // The source merges the partial summaries before WHERE runs; duration_ms
    // is computed from the merged window (an ALIAS in traces, not part of *).
    let total: number | undefined;
    if (!params.skipTotal) {
      const [count] = await this.runNativeTimed(
        { query: `SELECT count() AS count FROM ${source} ${where}`, parameters: [queryParams] },
        'trace-count',
      );
      total = Number(count?.count ?? 0);
    }

    const rows = await this.runNativeTimed(
      {
        query: `SELECT ${TRACE_COLUMNS} FROM ${source} ${where} ${traceOrderSql(params)} LIMIT {p_limit:UInt32} OFFSET {p_offset:UInt32}`,
        parameters: [{ ...queryParams, p_limit: params.skipTotal ? limit + 1 : limit, p_offset: offset }],
      },
      'trace-page',
    );
    return { total, rows };
  }

  /** One read under the analytics time limit (runNativeTimed). */
  async getTraceFacets(params: TraceFacetParams): Promise<TraceFacets> {
    const limit = params.limit ?? TRACE_FACETS_DEFAULT_LIMIT;
    const rows = await this.readTraces(
      params, (floor) => this.runNativeTimed(traceFacetsOneReadSql(params, limit, floor), 'trace-facets'),
      (plan) => facetsByTotals(params, limit, plan, (native, op) => this.runNativeTimed(native, op)), true,
    );
    const counts = (facet: string) =>
      rows.filter((r) => r.facet === facet).map((r) => ({ value: String(r.value), count: Number(r.n) }));
    const status = new Map(counts('s').map((r) => [r.value, r.count]));
    return {
      status: { error: status.get('1') ?? 0, ok: status.get('0') ?? 0 },
      services: counts('v').slice(0, limit),
      operations: counts('o').slice(0, limit),
    };
  }

  /**
   * Top groups and the group count in parallel, then the series, each under
   * the analytics time limit (runNativeTimed) and free to spill to disk.
   */
  async aggregateSpans(params: SpanAggregateParams): Promise<SpanAggregateResult> {
    const normalized = normalizeSpanAggregateParams(params);
    const read = (hours: WholeHours | null) => this.spanAggregate(normalized, hours);
    return hasTotals(normalized) ? this.readSpanTotals(normalized.projectId, normalized, normalized.bucketSeconds, read) : read(null);
  }

  private async spanAggregate(normalized: SpanAggregateScope, hours: WholeHours | null): Promise<SpanAggregateResult> {
    const { top, total } = spanAggregateSql(normalized, hours);
    const spill = { max_bytes_before_external_group_by: String(CLICKHOUSE_GROUP_BY_SPILL_BYTES) };
    const [topRows, totalRows] = await Promise.all([
      this.runNativeTimed(top, 'span-aggregate', spill),
      total ? this.runNativeTimed(total, 'span-aggregate-total', spill) : Promise.resolve(null),
    ]);
    const result = assembleSpanAggregate(topRows, totalRows, normalized.groupBy.length, hours !== null);
    if (normalized.bucketSeconds === undefined || result.groups.length === 0) return result;
    // Only the top groups get a series: one query restricted to their values.
    const series = spanAggregateSeriesSql({ ...normalized, bucketSeconds: normalized.bucketSeconds }, result.groups.map((g) => g.values), hours);
    const seriesRows = await this.runNativeTimed(series, 'span-aggregate-series', spill);
    return { ...result, groups: attachSpanSeries(result.groups, spanSeriesPoints(seriesRows, normalized.groupBy.length)) };
  }

  /** The page and the group count in parallel under the analytics time limit (runNativeTimed), free to spill to disk; filters on `time`. */
  async getSpanConversations(params: SpanConversationsParams): Promise<SpanConversationsResult> {
    const scope = normalizeSpanConversationsParams(params);
    const { list, total } = spanConversationsSql(scope);
    const spill = { max_bytes_before_external_group_by: String(CLICKHOUSE_GROUP_BY_SPILL_BYTES) };
    const [rows, [count]] = await Promise.all([
      this.runNativeTimed(list, 'span-conversations', spill),
      this.runNativeTimed(total, 'span-conversations-total', spill),
    ]);
    return { conversations: rows.map((row) => toSpanConversation(row, scope.projectId)), total: Number(count?.n ?? 0) };
  }

  async getSpanConversationOpenings(params: SpanConversationOpeningsParams): Promise<SpanConversationOpening[]> {
    return (await this.runNativeTimed(spanConversationOpeningsSql(params), 'span-conversation-openings')).map(toSpanConversationOpening);
  }

  async getSpanTokenUsage(params: SpanTokenUsageParams): Promise<SpanTokenUsage[]> {
    const scope = normalizeSpanTokenUsageParams(params);
    if (scope.conversationIds.length === 0) return [];
    const spill = { max_bytes_before_external_group_by: String(CLICKHOUSE_GROUP_BY_SPILL_BYTES) };
    return (await this.runNativeTimed(spanTokenUsageSql(scope), 'span-token-usage', spill)).map(toSpanTokenUsage);
  }

  async getSpanModels(params: SpanModelsParams): Promise<SpanModel[]> {
    return (await this.runNativeTimed(spanModelsSql(normalizeSpanModelsParams(params)), 'span-models')).map(toSpanModel);
  }

  /** The turns of one conversation and their count in parallel under the analytics time limit (runNativeTimed); filters on `time`. */
  async getSpanConversationTurns(params: SpanConversationTurnsParams): Promise<SpanConversationTurnsResult> {
    const scope = normalizeSpanConversationTurnsParams(params);
    const { turns, total } = spanConversationTurnsSql(scope);
    const [rows, [row]] = await Promise.all([
      this.runNativeTimed(turns, 'span-conversation-turns'),
      this.runNativeTimed(total, 'span-conversation-summary'),
    ]);
    const summary = toSpanConversationSummary(row);
    return { turns: rows.map((r) => toSpanConversationTurn(r, scope.projectId)), total: summary?.turns ?? 0, summary };
  }

  /** Heatmap cells under the analytics time limit (runNativeTimed); filters on `time`. */
  async getSpanHeatmap(params: SpanHeatmapParams): Promise<SpanHeatmap> {
    const normalized = normalizeSpanHeatmapParams(params);
    const read = (hours: WholeHours | null) => this.runNativeTimed(spanHeatmapSql(normalized, hours), 'span-heatmap');
    const rows = await (hasTotals(normalized) ? this.readSpanTotals(normalized.projectId, normalized, normalized.bucketSeconds, read) : read(null));
    return {
      bounds: [...LATENCY_HISTOGRAM_BOUNDS_MS],
      cells: rows.map((r) => ({
        time: new Date(Number(r.bucket_ms)),
        bucket: Number(r.idx),
        count: Number(r.n),
        errorCount: Number(r.e),
      })),
      estimated: rows.some((r) => Number(r.estimated) === 1),
    };
  }

  /** Rank counts under the analytics time limit (runNativeTimed); filters on `time`. */
  async getSpanDurationRank(params: SpanDurationRankParams): Promise<SpanDurationRank> {
    const [row] = await this.runNativeTimed(spanDurationRankSql(normalizeSpanDurationRankParams(params)), 'span-rank');
    return { below: Number(row.below), equal: Number(row.equal), total: Number(row.total) };
  }

  /** Keys of the newest spans under the analytics time limit (runNativeTimed); filters on `time`. */
  async getSpanAttributeKeys(params: SpanAttributeKeysParams): Promise<SpanAttributeKey[]> {
    const rows = await this.runNativeTimed(spanAttributeKeysSql(normalizeSpanAttributeKeysParams(params)), 'span-attribute-keys');
    return rows.map((r) => ({ key: String(r.key), source: Number(r.src) === 1 ? 'resource' : 'span', count: Number(r.n) }));
  }

  /** Trace totals under the analytics time limit (runNativeTimed). */
  async getTraceStats(params: TraceStatsParams): Promise<TraceStatsResult> {
    const normalized = normalizeTraceStatsParams(params);
    const [row] = await this.readTraces(
      normalized, (floor) => this.runNativeTimed(traceStatsSql(normalized, floor), 'trace-stats'),
      (plan) => statsByTotals(normalized, plan, (native, op) => this.runNativeTimed(native, op)),
    );
    // avg() over no row is NaN.
    if (Number(row.total) === 0) return { total: 0, errorCount: 0, spanCount: 0, avgDurationMs: 0, maxDurationMs: 0 };
    return {
      total: Number(row.total),
      errorCount: Number(row.errors),
      spanCount: Number(row.spans),
      avgDurationMs: Number(row.avg_ms),
      maxDurationMs: Number(row.max_ms),
    };
  }

  /** Trace counts per bucket under the analytics time limit (runNativeTimed). */
  async getTraceVolume(params: TraceVolumeParams): Promise<TraceVolumeBucket[]> {
    const normalized = normalizeTraceVolumeParams(params);
    const rows = await this.readTraces(
      normalized, (floor) => this.runNativeTimed(traceVolumeSql(normalized, floor), 'trace-volume'),
      bucketsOfHours(normalized.bucketSeconds) ? (plan) => volumeByTotals(normalized, plan, (native, op) => this.runNativeTimed(native, op)) : undefined,
    );
    return rows.map((r) => ({ time: new Date(Number(r.bucket_s) * 1000), total: Number(r.n), errors: Number(r.e) }));
  }

  async getTraceById(traceId: string, projectId: string | string[]): Promise<TraceRecord | null> {
    const projectIds = Array.isArray(projectId) ? projectId : [projectId];
    const resultSet = await this.runQuery({
      query: `SELECT *, duration_ms FROM traces FINAL WHERE trace_id = {traceId:String} AND project_id IN {projectIds:Array(String)}`,
      query_params: { traceId, projectIds },
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json<Record<string, unknown>>();
    return mergeTraceSummaries(rows.map(mapClickHouseRowToTraceRecord));
  }

  async getTraceServices(projectId: string | string[], from?: Date, to?: Date): Promise<string[]> {
    const read = async (source: string, where: string, queryParams: Record<string, unknown>) => {
      const resultSet = await this.runQuery({
        query: `SELECT DISTINCT service_name FROM ${source} WHERE ${where} ORDER BY service_name`,
        query_params: queryParams,
        format: 'JSONEachRow',
      });
      return resultSet.json<{ service_name: string }>();
    };
    let rows: { service_name: string }[];
    if (from) {
      const range = { projectId, from, to: to ?? new Date(Date.UTC(2299, 11, 31)) };
      rows = await this.readTraces(range, (floor) => {
        const queryParams: Record<string, unknown> = {};
        const source = traceSourceSql(range, queryParams, floor);
        // Without an end the fixed one, the last day ClickHouse can store, only picks the hours.
        const conditions = buildTraceConditions(range, queryParams).filter((c) => to || floor !== null || !c.startsWith('start_time <='));
        return read(source, conditions.join(' AND '), queryParams);
      });
    } else {
      const many = Array.isArray(projectId);
      rows = await read(
        'traces FINAL', `${many ? 'project_id IN {p_pids:Array(String)}' : 'project_id = {p_pid:String}'}${to ? ' AND start_time <= {p_to:DateTime64(3)}' : ''}`,
        { ...(many ? { p_pids: [...projectId] } : { p_pid: projectId }), ...(to ? { p_to: toDateTime64(to) } : {}) },
      );
    }
    return rows.map((r) => r.service_name).filter((s) => s != null && s !== '');
  }

  async getServiceDependencies(
    projectId: string | string[],
    from?: Date,
    to?: Date,
  ): Promise<ServiceDependencyResult> {
    const rows = await this.runNative(serviceDependenciesSql(projectId, from, to), 'service-dependencies');
    return buildServiceDependencies(rows.map((row) => ({
      source: String(row.source_service),
      target: String(row.target_service),
      callCount: Number(row.call_count),
      estimated: Number(row.estimated) === 1,
    })));
  }

  async getServiceHealthStats(
    projectId: string | string[],
    from?: Date,
    to?: Date,
  ): Promise<ServiceHealthStat[]> {
    const rows = await this.readSpanTotals(projectId, { from, to }, undefined, (hours) => this.runNative(serviceHealthSql(projectId, from, to, hours), 'service-health'));
    return rows.map((r) => ({
      serviceName: String(r.service_name),
      totalCalls: Number(r.total_calls),
      totalErrors: Number(r.total_errors),
      avgLatencyMs: Number(r.avg_latency_ms),
      p95LatencyMs: r.p95_latency_ms != null ? Number(r.p95_latency_ms) : null,
      ...(Number(r.estimated) === 1 ? { estimated: true as const } : {}),
    }));
  }

  async getSpanTimeseries(params: SpanTimeseriesParams): Promise<SpanTimeseriesBucket[]> {
    // Same validation as the client: bucketSeconds is bound, but a direct
    // engine call must not get past the bucket and kind rules either.
    const normalized = normalizeSpanTimeseriesParams(params);
    if (normalized.projectIds.length === 0) return [];

    const read = (hours: WholeHours | null) => this.runNative(spanTimeseriesSql(normalized, hours), 'span-timeseries');
    const fromTotals = !normalized.attributeFilters && totalsHours(normalized, normalized.bucketSeconds) !== null
      && (normalized.bucketSeconds !== undefined || (await this.hoursAreWhole()));
    const rows = await (fromTotals ? this.readSpanTotals(normalized.projectIds, normalized, normalized.bucketSeconds, read) : read(null));

    return rows.map((r) => ({
      time: r.bucket_ms !== undefined ? new Date(Number(r.bucket_ms)) : parseClickHouseTime(r.bucket),
      ...(normalized.groupByService ? { serviceName: String(r.service_name) } : {}),
      spanCount: Number(r.span_count ?? 0),
      errorCount: Number(r.error_count ?? 0),
      p50: r.p50 != null ? Number(r.p50) : null,
      p95: r.p95 != null ? Number(r.p95) : null,
      p99: r.p99 != null ? Number(r.p99) : null,
      ...(Number(r.estimated) === 1 ? { estimated: true as const } : {}),
    }));
  }

  async deleteSpansByTimeRange(params: DeleteSpansByTimeRangeParams): Promise<DeleteResult> {
    const start = Date.now();
    // A delete queued behind one that keeps failing would never run.
    await this.spanTotalsOf().unblockDeletes();
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];

    // Without `from` no lower bound: the time parameters stop at 1970, rows before it go too.
    const conditions = [
      `project_id IN {p_pids:Array(String)}`,
      ...(params.from ? [`time >= {p_from:DateTime64(3)}`] : []),
      `time <= {p_to:DateTime64(3)}`,
    ];
    const queryParams: Record<string, unknown> = {
      p_pids: pids,
      ...(params.from ? { p_from: toDateTime64(params.from) } : {}),
      p_to: toDateTime64(params.to),
    };

    if (params.serviceName) {
      const svc = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      conditions.push(`service_name IN {p_svc:Array(String)}`);
      queryParams.p_svc = svc;
    }

    // ClickHouse mutations are async
    await this.deleteInPartitions('spans', conditions.join(' AND '), queryParams, params.from, params.to);

    // Trace summaries ending in the range go with their spans, unless only some
    // services of the traces are being deleted.
    if (!params.serviceName) await this.traceSummaries().delete({ projectIds: pids, from: params.from, to: params.to });

    return { deleted: 0, executionTimeMs: Date.now() - start };
  }

  async purgeProject(projectId: string): Promise<DeleteResult> {
    const start = Date.now();
    // No time condition: the time parameters stop at 1970 (toDateTime64), and
    // stored times are saturated to 1900..2299, so a range would miss some.
    // One mutation per table, not one per partition: an organization purge
    // runs this for every project in a row, and a table refuses deletes for
    // everyone past 1,000 unfinished mutations (number_of_mutations_to_throw).
    const where = 'project_id IN {p_pids:Array(String)}';
    const params = { p_pids: [projectId] };
    // A delete queued behind one that keeps failing (a span totals build) would never run.
    await this.spanTotalsOf().unblockDeletes();
    const run = this.repartitionRunner(this.getClient());
    for (const table of [this.tableName, 'spans', 'metrics', 'metric_exemplars', 'metrics_hourly_rollup', 'metrics_daily_rollup']) {
      if (table === this.tableName || table === 'spans') await assertNotMoving(run, table);
      await this.runCommand({ query: `ALTER TABLE ${table} DELETE WHERE ${where}`, query_params: params });
    }
    // Summaries end before the last time ClickHouse can hold.
    await this.traceSummaries().delete({ projectIds: [projectId], to: new Date('2299-12-31T23:59:59.999Z') });
    return { deleted: 0, executionTimeMs: Date.now() - start };
  }

  async dropOlderThan(cutoff: Date): Promise<DeleteResult> {
    const start = Date.now();
    const run = this.repartitionRunner(this.getClient());
    // Whole partitions only (no mutation, nothing rewritten): on daily
    // partitions that is exact to the day, on pre-1.6.3 monthly ones data
    // lives on until its whole month is past the cutoff.
    const skipped: string[] = [];
    for (const table of [this.tableName, 'spans', 'metrics', 'metric_exemplars']) {
      if (await repartitionPending(run, table)) { // the old table is still being copied
        skipped.push(table);
        continue;
      }
      const expired = await run.rows<{ partition_id: string }>(
        `SELECT partition_id FROM system.parts
         WHERE database = currentDatabase() AND table = {t:String} AND active
         GROUP BY partition_id
         HAVING max(max_time) > toDateTime(0) AND max(max_time) < toDateTime({cutoff:DateTime64(3)})`,
        { t: table, cutoff: toDateTime64(cutoff) },
      );
      for (const { partition_id: pid } of expired) {
        if (!/^[A-Za-z0-9_-]+$/.test(pid)) continue;
        await this.runCommand({ query: `ALTER TABLE ${table} DROP PARTITION ID '${pid}'` });
      }
      // Rows before 1970 (a zero time from a client: year 1 is stored as
      // 1900) overflow min_time and max_time in system.parts (2042 for 1900),
      // so the drop above never sees their partitions. Their id still names
      // the day or month, wholly before any cutoff: drop them by it.
      const early = await run.rows<{ partition_id: string }>(
        `SELECT partition_id FROM system.parts
         WHERE database = currentDatabase() AND table = {t:String} AND active AND ${BEFORE_1970_PARTITION}
         GROUP BY partition_id`,
        { t: table },
      );
      for (const { partition_id: pid } of early) {
        if (!/^[0-9]+$/.test(pid)) continue;
        await this.runCommand({ query: `ALTER TABLE ${table} DROP PARTITION ID '${pid}'` });
      }
    }
    await this.traceSummaries().delete({ to: cutoff });
    // Once a night, by the process that runs the retention. The drop itself is done.
    await this.traceSummaries().verifyTonight().catch((err) => console.warn('[ClickHouse] Checking the trace summaries by hour failed:', err));
    if (skipped.length > 0) {
      throw new Error(`[ClickHouse] Nothing was dropped from ${skipped.join(', ')} while moving to a new layout; everything else was. The next run drops it.`);
    }
    return { deleted: 0, executionTimeMs: Date.now() - start };
  }

  // =========================================================================
  // Metric Operations
  // =========================================================================

  async ingestMetrics(metrics: MetricRecord[]): Promise<IngestMetricsResult> {
    if (metrics.length === 0) return { ingested: 0, failed: 0, durationMs: 0 };

    const start = Date.now();

    try {
      const metricRows: Record<string, unknown>[] = [];
      const exemplarRows: Record<string, unknown>[] = [];
      /** The metric of each exemplar row. */
      const exemplarOf: number[] = [];

      for (const [index, metric] of metrics.entries()) {
        const metricId = randomUUID();
        const hasExemplars = (metric.exemplars?.length ?? 0) > 0;

        metricRows.push({
          time: insertTime(metric.time),
          id: metricId,
          organization_id: metric.organizationId ?? null,
          project_id: metric.projectId,
          metric_name: metric.metricName,
          metric_type: metric.metricType,
          value: metric.value,
          is_monotonic: metric.isMonotonic != null ? (metric.isMonotonic ? 1 : 0) : null,
          service_name: metric.serviceName || 'unknown',
          attributes: metric.attributes ? JSON.stringify(metric.attributes) : '{}',
          resource_attributes: metric.resourceAttributes ? JSON.stringify(metric.resourceAttributes) : '{}',
          histogram_data: metric.histogramData ? JSON.stringify(metric.histogramData) : null,
          has_exemplars: hasExemplars ? 1 : 0,
        });

        if (hasExemplars && metric.exemplars) {
          for (const ex of metric.exemplars) {
            exemplarOf.push(index);
            exemplarRows.push({
              time: insertTime(metric.time),
              metric_id: metricId,
              organization_id: metric.organizationId ?? null,
              project_id: metric.projectId,
              exemplar_value: ex.exemplarValue,
              exemplar_time: ex.exemplarTime ? insertTime(ex.exemplarTime) : null,
              trace_id: ex.traceId ?? null,
              span_id: ex.spanId ?? null,
              attributes: ex.attributes ? JSON.stringify(ex.attributes) : '{}',
            });
          }
        }
      }

      // Exemplars first: when they fail no point is stored yet, and a second
      // try stores each point once. Exemplars without a point are never read.
      const unstored = new Map<number, UnstoredRow>();
      for (const row of await this.insertRows('metric_exemplars', exemplarRows, 'ingest-metric-exemplars')) {
        const index = exemplarOf[row.index];
        if (row.refused || !unstored.has(index)) unstored.set(index, { ...row, index });
      }
      const kept = metricRows.map((_, i) => i).filter((i) => !unstored.has(i));
      for (const row of await this.insertRows('metrics', kept.map((i) => metricRows[i]), 'ingest-metrics')) {
        unstored.set(kept[row.index], { ...row, index: kept[row.index] });
      }

      return storedExcept(metrics.length, [...unstored.values()], start);
    } catch (err) {
      return notStored(metrics.length, err, start);
    }
  }

  async queryMetrics(params: MetricQueryParams): Promise<MetricQueryResult> {
    const start = Date.now();
    const limit = params.limit ?? 50;
    const offset = params.offset ?? 0;

    const conditions: string[] = [];
    const queryParams: Record<string, unknown> = {};

    // Project ID (required)
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    conditions.push(`project_id IN {p_pids:Array(String)}`);
    queryParams.p_pids = pids;

    // Time range
    conditions.push(`time ${params.fromExclusive ? '>' : '>='} {p_from:DateTime64(3)}`);
    queryParams.p_from = toDateTime64(params.from);
    conditions.push(`time ${params.toExclusive ? '<' : '<='} {p_to:DateTime64(3)}`);
    queryParams.p_to = toDateTime64(params.to);

    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`organization_id IN {p_oids:Array(String)}`);
      queryParams.p_oids = oids;
    }
    if (params.metricName) {
      const names = Array.isArray(params.metricName) ? params.metricName : [params.metricName];
      conditions.push(`metric_name IN {p_names:Array(String)}`);
      queryParams.p_names = names;
    }
    if (params.metricType) {
      const types = Array.isArray(params.metricType) ? params.metricType : [params.metricType];
      conditions.push(`metric_type IN {p_types:Array(String)}`);
      queryParams.p_types = types;
    }
    if (params.serviceName) {
      const svc = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      conditions.push(`service_name IN {p_svc:Array(String)}`);
      queryParams.p_svc = svc;
    }

    // Attribute label filtering
    if (params.attributes) {
      let attrIdx = 0;
      for (const [key, val] of Object.entries(params.attributes)) {
        const keyParam = `p_attr_key_${attrIdx}`;
        const valParam = `p_attr_val_${attrIdx}`;
        conditions.push(`JSONExtractString(attributes, {${keyParam}:String}) = {${valParam}:String}`);
        queryParams[keyParam] = key;
        queryParams[valParam] = val;
        attrIdx++;
      }
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sortOrder = params.sortOrder ?? 'desc';

    // Count total
    const countResult = await this.runQuery({
      query: `SELECT count() AS count FROM metrics ${where}`,
      query_params: queryParams,
      format: 'JSONEachRow',
    });
    const total = Number((await countResult.json<{ count: string }>())[0]?.count ?? 0);

    // Fetch rows
    const resultSet = await this.runQuery({
      query: `SELECT * FROM metrics ${where} ORDER BY time ${sortOrder} LIMIT ${limit} OFFSET ${offset}`,
      query_params: queryParams,
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json<Record<string, unknown>>();

    let metricsResult = rows.map(mapClickHouseRowToMetricRecord);

    // Fetch exemplars if requested
    if (params.includeExemplars) {
      const metricIds = metricsResult.filter(m => m.hasExemplars).map(m => m.id);
      if (metricIds.length > 0) {
        const exemplarResult = await this.runQuery({
          query: `SELECT * FROM metric_exemplars WHERE metric_id IN {p_mids:Array(String)} ORDER BY time ASC`,
          query_params: { p_mids: metricIds },
          format: 'JSONEachRow',
        });
        const exemplarRows = await exemplarResult.json<Record<string, unknown>>();

        const exemplarsByMetricId = new Map<string, MetricExemplar[]>();
        for (const row of exemplarRows) {
          const metricId = String(row.metric_id);
          if (!exemplarsByMetricId.has(metricId)) {
            exemplarsByMetricId.set(metricId, []);
          }
          exemplarsByMetricId.get(metricId)!.push({
            exemplarValue: Number(row.exemplar_value),
            exemplarTime: row.exemplar_time ? parseClickHouseTime(row.exemplar_time) : undefined,
            traceId: row.trace_id ? String(row.trace_id) : undefined,
            spanId: row.span_id ? String(row.span_id) : undefined,
            attributes: parseJsonField(row.attributes) as Record<string, unknown> | undefined,
          });
        }

        metricsResult = metricsResult.map(m => ({
          ...m,
          exemplars: exemplarsByMetricId.get(m.id) ?? m.exemplars,
        }));
      }
    }

    return {
      metrics: metricsResult,
      total,
      hasMore: offset + rows.length < total,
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

    const intervalMap: Record<AggregationInterval, string> = {
      '1m': '1 MINUTE',
      '5m': '5 MINUTE',
      '15m': '15 MINUTE',
      '1h': '1 HOUR',
      '6h': '6 HOUR',
      '1d': '1 DAY',
      '1w': '1 WEEK',
    };
    const interval = intervalMap[params.interval];

    const aggFnMap: Record<string, string> = {
      avg: 'avg(value)',
      sum: 'sum(value)',
      min: 'min(value)',
      max: 'max(value)',
      count: 'count()',
      last: 'argMax(value, time)',
      p50: 'quantile(0.5)(value)',
      p95: 'quantile(0.95)(value)',
      p99: 'quantile(0.99)(value)',
    };
    const aggExpr = aggFnMap[params.aggregation] ?? 'avg(value)';

    const conditions: string[] = [];
    const queryParams: Record<string, unknown> = {};

    // Project and window (primary key prefix and partition) go to PREWHERE.
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const prewhere = [
      `project_id IN {p_pids:Array(String)}`,
      `time >= {p_from:DateTime64(3)}`,
      `time <= {p_to:DateTime64(3)}`,
    ];
    queryParams.p_pids = pids;
    queryParams.p_from = toDateTime64(params.from);
    queryParams.p_to = toDateTime64(params.to);

    conditions.push(`metric_name = {p_name:String}`);
    queryParams.p_name = params.metricName;

    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`organization_id IN {p_oids:Array(String)}`);
      queryParams.p_oids = oids;
    }
    if (params.metricType) {
      conditions.push(`metric_type = {p_type:String}`);
      queryParams.p_type = params.metricType;
    }
    if (params.serviceName) {
      const svc = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      conditions.push(`service_name IN {p_svc:Array(String)}`);
      queryParams.p_svc = svc;
    }

    // Attribute label filtering
    if (params.attributes) {
      let attrIdx = 0;
      for (const [key, val] of Object.entries(params.attributes)) {
        const keyParam = `p_attr_key_${attrIdx}`;
        const valParam = `p_attr_val_${attrIdx}`;
        conditions.push(`JSONExtractString(attributes, {${keyParam}:String}) = {${valParam}:String}`);
        queryParams[keyParam] = key;
        queryParams[valParam] = val;
        attrIdx++;
      }
    }

    // 1.8 attribute filters (metric or resource scope), all ANDed
    if (params.filters && params.filters.length > 0) {
      conditions.push(...compileMetricAttrFilters(params.filters, queryParams, 'p_mf'));
    }

    const where = `PREWHERE ${prewhere.join(' AND ')} WHERE ${conditions.join(' AND ')}`;

    // Build GROUP BY columns for groupBy label keys
    const groupByColumns = ['bucket'];
    const selectExtra: string[] = [];
    if (params.groupBy && params.groupBy.length > 0) {
      for (let i = 0; i < params.groupBy.length; i++) {
        const labelKey = params.groupBy[i];
        const alias = `label_${i}`;
        const keyParam = `p_gb_key_${i}`;
        selectExtra.push(`JSONExtractString(attributes, {${keyParam}:String}) AS ${alias}`);
        queryParams[keyParam] = labelKey;
        groupByColumns.push(alias);
      }
    }
    const attrRefs = params.groupByAttrs ?? [];
    for (let i = 0; i < attrRefs.length; i++) {
      const alias = `label_attr_${i}`;
      selectExtra.push(`${metricAttrLabelExpr(attrRefs[i], `p_gba_key_${i}`, queryParams)} AS ${alias}`);
      groupByColumns.push(alias);
    }

    const histogram = params.aggregation === 'hist_last' || params.aggregation === 'hist_sum';
    let query: string;
    if (histogram) {
      // hist_last / hist_sum: points with buckets only. The inner level
      // aggregates per bucket, group and merge class (element-wise
      // sumForEach for hist_sum, argMax by time for hist_last): a class is
      // the points whose explicit_bounds are identical or, for points stored
      // on a canonical grid (histogram_data.grid), the same grid id and
      // bucket_counts length (bounds []). The outer level keeps the class of
      // the latest point (the pick); points of other classes, even of the
      // same length, are never added together.
      // histogram_data is Nullable(String); arrays cannot be Nullable.
      const hd = `ifNull(histogram_data, '')`;
      const counts = `JSONExtract(${hd}, 'bucket_counts', 'Array(Float64)')`;
      const bounds = `JSONExtract(${hd}, 'explicit_bounds', 'Array(Float64)')`;
      // '' when missing or not a string.
      const grid = `JSONExtractString(${hd}, 'grid')`;
      const valid = [
        `JSONHas(${hd}, 'bucket_counts')`,
        `length(${counts}) > 0`,
        `(${grid} != '' OR (JSONHas(${hd}, 'explicit_bounds') AND length(${counts}) = length(${bounds}) + 1))`,
      ];
      const histWhere = `${where} AND ${valid.join(' AND ')}`;
      const keys = groupByColumns.join(', ');
      const labelCols = groupByColumns.slice(1);
      const inner = [
        `toStartOfInterval(time, INTERVAL ${interval}) AS bucket`,
        ...selectExtra,
        'time',
        `${grid} AS h_grid`,
        `if(h_grid != '', emptyArrayFloat64(), ${bounds}) AS h_bounds`,
        `${counts} AS h_counts`,
        `JSONExtract(${hd}, 'sum', 'Float64') AS h_sum`,
        `JSONExtract(${hd}, 'count', 'Float64') AS h_count`,
      ].join(', ');
      const classValue = params.aggregation === 'hist_last'
        ? 'argMax(tuple(h_bounds, h_counts, h_sum, h_count, h_grid), time)'
        : 'tuple(any(h_bounds), sumForEach(h_counts), sum(h_sum), sum(h_count), any(h_grid))';
      query = `SELECT ${['bucket', ...labelCols].join(', ')},
          argMax(h_class, last_t) AS picked,
          tupleElement(picked, 1) AS h_bounds,
          tupleElement(picked, 2) AS h_counts,
          tupleElement(picked, 3) AS h_sum,
          tupleElement(picked, 4) AS h_count,
          tupleElement(picked, 5) AS h_grid
        FROM (
          SELECT ${keys}, max(time) AS last_t, ${classValue} AS h_class
          FROM (SELECT ${inner} FROM metrics ${histWhere})
          GROUP BY ${keys}, h_grid, h_bounds, length(h_counts)
        )
        GROUP BY ${keys}
        ORDER BY bucket ASC`;
    } else {
      const selectCols = [
        `toStartOfInterval(time, INTERVAL ${interval}) AS bucket`,
        `${aggExpr} AS agg_value`,
        ...selectExtra,
      ].join(', ');
      query = `SELECT ${selectCols} FROM metrics ${where} GROUP BY ${groupByColumns.join(', ')} ORDER BY bucket ASC`;
    }

    const resultSet = await this.runQuery({
      query,
      query_params: queryParams,
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json<Record<string, unknown>>();

    const timeseries = rows.map(row => {
      const bucket: MetricTimeBucket = {
        bucket: parseClickHouseTime(row.bucket),
        value: Number(row.agg_value),
      };
      if (histogram) {
        bucket.histogram = {
          bounds: (row.h_bounds as unknown[]).map(Number),
          counts: (row.h_counts as unknown[]).map(Number),
          sum: Number(row.h_sum),
          count: Number(row.h_count),
        };
        if (typeof row.h_grid === 'string' && row.h_grid !== '') bucket.histogram.grid = row.h_grid;
        bucket.value = bucket.histogram.count;
      }

      if (params.groupBy && params.groupBy.length > 0) {
        const labels: Record<string, string> = {};
        for (let i = 0; i < params.groupBy.length; i++) {
          labels[params.groupBy[i]] = String(row[`label_${i}`] ?? '');
        }
        bucket.labels = labels;
      }
      if (attrRefs.length > 0) {
        const labels: Record<string, string> = bucket.labels ?? {};
        for (let i = 0; i < attrRefs.length; i++) {
          labels[metricAttrLabel(attrRefs[i])] = String(row[`label_attr_${i}`] ?? '');
        }
        bucket.labels = labels;
      }

      return bucket;
    });

    // Determine metricType: use param or query DB
    let metricType: MetricType = params.metricType ?? 'gauge';
    if (!params.metricType) {
      const typeResult = await this.runQuery({
        query: `SELECT metric_type FROM metrics WHERE metric_name = {p_name:String} AND project_id IN {p_pids:Array(String)} LIMIT 1`,
        query_params: { p_name: params.metricName, p_pids: pids },
        format: 'JSONEachRow',
      });
      const typeRows = await typeResult.json<{ metric_type: string }>();
      if (typeRows.length > 0) {
        metricType = typeRows[0].metric_type as MetricType;
      }
    }

    return {
      metricName: params.metricName,
      metricType,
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
    if (params.groupByAttrs && params.groupByAttrs.length > 0) return false;
    if (params.filters && params.filters.length > 0) return false;
    return true;
  }

  private async aggregateMetricsFromRollup(
    params: MetricAggregateParams,
    start: number,
  ): Promise<MetricAggregateResult> {
    const rollupTable = params.interval === '1d'
      ? 'metrics_daily_rollup'
      : 'metrics_hourly_rollup';

    // Re-aggregate from rollup (handles partial rows)
    const aggExpr: Record<string, string> = {
      avg: 'sum(value_sum) / sum(point_count)',
      sum: 'sum(value_sum)',
      min: 'min(min_value)',
      max: 'max(max_value)',
      count: 'sum(point_count)',
    };
    const expr = aggExpr[params.aggregation] || aggExpr.avg;

    const projectIds = Array.isArray(params.projectId) ? params.projectId : [params.projectId];

    const queryParams: Record<string, unknown> = {
      p_pids: projectIds,
      p_from: toDateTime64(params.from),
      p_to: toDateTime64(params.to),
      p_name: params.metricName,
    };

    let serviceFilter = '';
    if (params.serviceName) {
      const services = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      queryParams.p_services = services;
      serviceFilter = ' AND service_name IN {p_services:Array(String)}';
    }

    const sql = `
      SELECT
        bucket,
        ${expr} AS agg_value,
        any(metric_type) AS metric_type
      FROM ${rollupTable}
      WHERE project_id IN {p_pids:Array(String)}
        AND bucket >= {p_from:DateTime64(3)}
        AND bucket <= {p_to:DateTime64(3)}
        AND metric_name = {p_name:String}
        ${serviceFilter}
      GROUP BY bucket
      ORDER BY bucket ASC
    `;

    const result = await this.runQuery({
      query: sql,
      query_params: queryParams,
      format: 'JSONEachRow',
    });
    const rows = await result.json<{ bucket: string; agg_value: number; metric_type?: string }>();

    const metricType = params.metricType || rows[0]?.metric_type || 'gauge';

    return {
      metricName: params.metricName,
      metricType: metricType as MetricType,
      timeseries: rows.map(r => ({
        bucket: new Date(r.bucket),
        value: Number(r.agg_value) || 0,
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  async getMetricNames(params: MetricNamesParams): Promise<MetricNamesResult> {
    const start = Date.now();
    const limit = params.limit ?? 1000;

    const conditions: string[] = [];
    const queryParams: Record<string, unknown> = {};

    // Project and window go to PREWHERE; the rest to WHERE.
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const prewhere = [`project_id IN {p_pids:Array(String)}`];
    queryParams.p_pids = pids;
    if (params.from) {
      prewhere.push(`time >= {p_from:DateTime64(3)}`);
      queryParams.p_from = toDateTime64(params.from);
    }
    if (params.to) {
      prewhere.push(`time <= {p_to:DateTime64(3)}`);
      queryParams.p_to = toDateTime64(params.to);
    }

    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`organization_id IN {p_oids:Array(String)}`);
      queryParams.p_oids = oids;
    }
    if (params.metricType) {
      const types = Array.isArray(params.metricType) ? params.metricType : [params.metricType];
      conditions.push(`metric_type IN {p_types:Array(String)}`);
      queryParams.p_types = types;
    }
    // 1.8: names with at least one point matching every attribute filter
    if (params.filters && params.filters.length > 0) {
      conditions.push(...compileMetricAttrFilters(params.filters, queryParams, 'p_mf'));
    }

    const where = `PREWHERE ${prewhere.join(' AND ')}${conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''}`;

    const resultSet = await this.runQuery({
      query: `SELECT metric_name, metric_type FROM metrics ${where} GROUP BY metric_name, metric_type ORDER BY metric_name ASC LIMIT ${limit}`,
      query_params: queryParams,
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json<{ metric_name: string; metric_type: string }>();

    return {
      names: rows.map(row => ({
        name: row.metric_name,
        type: row.metric_type as MetricType,
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  /**
   * PREWHERE (project, window) and WHERE (metric name, organization) of the
   * label queries. An empty metric name means every metric (either scope).
   */
  private metricLabelClauses(params: MetricLabelParams, queryParams: Record<string, unknown>): string {
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const prewhere = [`project_id IN {p_pids:Array(String)}`];
    queryParams.p_pids = pids;
    if (params.from) {
      prewhere.push(`time >= {p_from:DateTime64(3)}`);
      queryParams.p_from = toDateTime64(params.from);
    }
    if (params.to) {
      prewhere.push(`time <= {p_to:DateTime64(3)}`);
      queryParams.p_to = toDateTime64(params.to);
    }

    const conditions: string[] = [];
    if (params.metricName !== '') {
      conditions.push(`metric_name = {p_name:String}`);
      queryParams.p_name = params.metricName;
    }
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`organization_id IN {p_oids:Array(String)}`);
      queryParams.p_oids = oids;
    }
    return `PREWHERE ${prewhere.join(' AND ')}${conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : ''}`;
  }

  async getMetricLabelKeys(params: MetricLabelParams): Promise<MetricLabelResult> {
    const start = Date.now();
    const limit = Math.max(0, Math.floor(params.limit ?? 100));
    const queryParams: Record<string, unknown> = {};
    const clauses = this.metricLabelClauses(params, queryParams);
    const column = metricAttrColumn(params.scope ?? 'metric');

    const resultSet = await this.runQuery({
      // Byte order, like the other engines: the first `limit` keys are the same everywhere.
      query: `SELECT DISTINCT arrayJoin(JSONExtractKeys(${column})) AS key FROM metrics ${clauses} ORDER BY key ASC LIMIT ${limit}`,
      query_params: queryParams,
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json<{ key: string }>();

    return {
      keys: rows.map(r => r.key),
      executionTimeMs: Date.now() - start,
    };
  }

  async getMetricLabelValues(params: MetricLabelParams, labelKey: string): Promise<MetricLabelResult> {
    const start = Date.now();
    const limit = Math.max(0, Math.floor(params.limit ?? 100));
    const queryParams: Record<string, unknown> = {};
    const clauses = this.metricLabelClauses(params, queryParams);
    // Values are the scalar text of the attribute (numbers and booleans as JSON text),
    // the same form attribute filters compare against.
    const valueExpr = metricAttrLabelExpr({ scope: params.scope ?? 'metric', key: labelKey }, 'p_label_key', queryParams);

    const resultSet = await this.runQuery({
      query: `SELECT DISTINCT ${valueExpr} AS val FROM metrics ${clauses} HAVING val != '' LIMIT ${limit}`,
      query_params: queryParams,
      format: 'JSONEachRow',
    });
    const rows = await resultSet.json<{ val: string }>();

    return {
      values: rows.map(r => r.val),
      executionTimeMs: Date.now() - start,
    };
  }

  /**
   * 1.8: one row per distinct non-empty value of `resource_attributes[key]`,
   * in one query grouped by that value. Bounded by project and window
   * (PREWHERE), the prefix of the metrics table sort key.
   */
  async getMetricSources(params: MetricSourcesParams): Promise<MetricSourcesResult> {
    const start = Date.now();
    const limit = Math.max(0, Math.floor(params.limit ?? 500));
    const queryParams: Record<string, unknown> = {};

    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    queryParams.p_pids = pids;
    queryParams.p_from = toDateTime64(params.from);
    queryParams.p_to = toDateTime64(params.to);
    const prewhere = [
      `project_id IN {p_pids:Array(String)}`,
      `time >= {p_from:DateTime64(3)}`,
      `time <= {p_to:DateTime64(3)}`,
    ];

    const sourceExpr = metricAttrLabelExpr({ scope: 'resource', key: params.key }, 'p_src_key', queryParams);
    const conditions = [`${sourceExpr} != ''`];
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      conditions.push(`organization_id IN {p_oids:Array(String)}`);
      queryParams.p_oids = oids;
    }
    const include = params.includeMetricPrefixes ?? [];
    if (include.length > 0) {
      const ors = include.map((prefix, i) => {
        queryParams[`p_inc_${i}`] = prefix;
        return `startsWith(metric_name, {p_inc_${i}:String})`;
      });
      conditions.push(`(${ors.join(' OR ')})`);
    }
    (params.excludeMetricPrefixes ?? []).forEach((prefix, i) => {
      queryParams[`p_exc_${i}`] = prefix;
      conditions.push(`NOT startsWith(metric_name, {p_exc_${i}:String})`);
    });

    const coKeys = params.coKeys ?? [];
    const coSelects = coKeys.map((key, i) => {
      const expr = metricAttrLabelExpr({ scope: 'resource', key }, `p_co_key_${i}`, queryParams);
      return `arraySort(groupUniqArrayIf(20)(${expr}, ${expr} != '')) AS co_${i}`;
    });

    queryParams.p_limit = limit;
    const query = [
      `SELECT ${sourceExpr} AS source,`,
      `arraySort(groupUniqArray(project_id)) AS project_ids,`,
      `max(time) AS last_seen,`,
      `uniqExact(metric_name) AS metric_count,`,
      `count() AS point_count${coSelects.length > 0 ? ',' : ''}`,
      coSelects.join(', '),
      `FROM metrics PREWHERE ${prewhere.join(' AND ')}`,
      `WHERE ${conditions.join(' AND ')}`,
      `GROUP BY source ORDER BY source ASC LIMIT {p_limit:UInt32}`,
    ].filter(part => part !== '').join(' ');

    const resultSet = await this.runQuery({ query, query_params: queryParams, format: 'JSONEachRow' }, 'metric-sources');
    const rows = await resultSet.json<Record<string, unknown>>();

    const sources: MetricSource[] = rows.map(row => {
      const co: Record<string, string[]> = {};
      coKeys.forEach((key, i) => {
        co[key] = ((row[`co_${i}`] as unknown[] | undefined) ?? []).map(String);
      });
      return {
        value: String(row.source),
        projectIds: ((row.project_ids as unknown[] | undefined) ?? []).map(String),
        lastSeen: parseClickHouseTime(row.last_seen),
        metricCount: Number(row.metric_count),
        pointCount: Number(row.point_count),
        co,
      };
    });

    return { sources, executionTimeMs: Date.now() - start };
  }

  async getMetricSourceSeries(params: MetricSourceSeriesParams): Promise<MetricSourceSeriesResult> {
    const start = Date.now();
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const queryParams: Record<string, unknown> = {
      p_pids: pids,
      p_from: toDateTime64(params.from),
      p_to: toDateTime64(params.to),
    };
    let where = '';
    if (params.organizationId) {
      const oids = Array.isArray(params.organizationId) ? params.organizationId : [params.organizationId];
      where = ' WHERE organization_id IN {p_oids:Array(String)}';
      queryParams.p_oids = oids;
    }
    const keys = [...new Set(params.keys)];
    const columns = keys.map(
      (key, i) => `${metricAttrLabelExpr({ scope: 'resource', key }, `p_key_${i}`, queryParams)} AS v_${i}`,
    );
    const query =
      `SELECT project_id, metric_name, ${columns.join(', ')}, min(time) AS first_seen, max(time) AS last_seen ` +
      `FROM metrics PREWHERE project_id IN {p_pids:Array(String)} AND time >= {p_from:DateTime64(3)} AND time <= {p_to:DateTime64(3)}${where} ` +
      `GROUP BY project_id, metric_name, ${keys.map((_, i) => `v_${i}`).join(', ')} ` +
      `HAVING ${keys.map((_, i) => `v_${i} != ''`).join(' OR ')}`;
    const resultSet = await this.runQuery({ query, query_params: queryParams, format: 'JSONEachRow' }, 'metric-source-series');
    const rows = await resultSet.json<Record<string, unknown>>();
    return {
      series: rows.map((row) => ({
        projectId: String(row.project_id),
        metricName: String(row.metric_name),
        values: Object.fromEntries(keys.map((key, i) => [key, String(row[`v_${i}`])])),
        firstSeen: parseClickHouseTime(row.first_seen),
        lastSeen: parseClickHouseTime(row.last_seen),
      })),
      executionTimeMs: Date.now() - start,
    };
  }

  async deleteMetricsByTimeRange(params: DeleteMetricsByTimeRangeParams): Promise<DeleteResult> {
    const start = Date.now();
    const pids = Array.isArray(params.projectId) ? params.projectId : [params.projectId];

    // Without `from` no lower bound: the time parameters stop at 1970, rows before it go too.
    const lower = params.from ? [`time >= {p_from:DateTime64(3)}`] : [];
    const conditions = [`project_id IN {p_pids:Array(String)}`, ...lower, `time <= {p_to:DateTime64(3)}`];
    const queryParams: Record<string, unknown> = {
      p_pids: pids,
      ...(params.from ? { p_from: toDateTime64(params.from) } : {}),
      p_to: toDateTime64(params.to),
    };

    if (params.metricName) {
      const names = Array.isArray(params.metricName) ? params.metricName : [params.metricName];
      conditions.push(`metric_name IN {p_names:Array(String)}`);
      queryParams.p_names = names;
    }
    if (params.serviceName) {
      const svc = Array.isArray(params.serviceName) ? params.serviceName : [params.serviceName];
      conditions.push(`service_name IN {p_svc:Array(String)}`);
      queryParams.p_svc = svc;
    }

    // Delete from metrics table (async mutation)
    await this.runCommand({
      query: `ALTER TABLE metrics DELETE WHERE ${conditions.join(' AND ')}`,
      query_params: queryParams,
    });

    // Also delete exemplars for the same time range / project
    const exemplarConditions = [`project_id IN {p_pids:Array(String)}`, ...lower, `time <= {p_to:DateTime64(3)}`];
    await this.runCommand({
      query: `ALTER TABLE metric_exemplars DELETE WHERE ${exemplarConditions.join(' AND ')}`,
      query_params: {
        p_pids: pids,
        ...(params.from ? { p_from: toDateTime64(params.from) } : {}),
        p_to: toDateTime64(params.to),
      },
    });

    // The rollups are fed by views on insert, so a delete of points leaves
    // them be. Buckets wholly inside the range go too; the two edge buckets of
    // a partial range keep their counts (all of them go on a project purge).
    const rollupConditions = conditions.filter((c) => !c.startsWith('time '));
    // The end of a bucket by the calendar (addHours / addDays), so a 25-hour
    // day of a server not on UTC is not cut short.
    for (const [table, end] of [['metrics_hourly_rollup', 'addHours(bucket, 1)'], ['metrics_daily_rollup', 'addDays(bucket, 1)']] as const) {
      await this.runCommand({
        query: `ALTER TABLE ${table} DELETE WHERE ${[
          ...rollupConditions,
          ...(params.from ? ['bucket >= {p_from:DateTime64(3)}'] : []),
          `${end} <= {p_to:DateTime64(3)}`,
        ].join(' AND ')}`,
        query_params: queryParams,
      });
    }

    return { deleted: 0, executionTimeMs: Date.now() - start };
  }

  async getMetricsOverview(params: MetricsOverviewParams): Promise<MetricsOverviewResult> {
    const start = Date.now();
    const projectIds = Array.isArray(params.projectId) ? params.projectId : [params.projectId];
    const queryParams: Record<string, unknown> = {
      p_pids: projectIds,
      p_from: toDateTime64(params.from),
      p_to: toDateTime64(params.to),
    };

    let serviceFilter = '';
    if (params.serviceName) {
      queryParams.p_service = params.serviceName;
      serviceFilter = ' AND service_name = {p_service:String}';
    }

    // Aggregates come from the hourly rollup. The rollup has no last-value column,
    // so the true latest value is computed separately from the raw metrics table
    // via argMax(value, time) instead of mislabeling the average as the latest.
    // DateTime64(3) params match the fractional-second values from toDateTime64.
    const sql = `
      SELECT
        metric_name,
        any(metric_type) AS mt,
        service_name,
        sum(point_count) AS total_points,
        sum(value_sum) / sum(point_count) AS avg_val,
        min(min_value) AS mn,
        max(max_value) AS mx
      FROM metrics_hourly_rollup
      WHERE project_id IN {p_pids:Array(String)}
        -- The hour the range starts in counts whole: leaving it out lost its points.
        AND bucket >= toStartOfHour({p_from:DateTime64(3)})
        AND bucket <= {p_to:DateTime64(3)}
        ${serviceFilter}
      GROUP BY metric_name, service_name
      ORDER BY service_name, metric_name
    `;

    const latestSql = `
      SELECT metric_name, service_name, argMax(value, time) AS latest_val
      FROM metrics
      WHERE project_id IN {p_pids:Array(String)}
        AND time >= {p_from:DateTime64(3)}
        AND time <= {p_to:DateTime64(3)}
        ${serviceFilter}
      GROUP BY metric_name, service_name
    `;

    const [result, latestResult] = await Promise.all([
      this.runQuery({ query: sql, query_params: queryParams, format: 'JSONEachRow' }),
      this.runQuery({ query: latestSql, query_params: queryParams, format: 'JSONEachRow' }),
    ]);
    const rows = await result.json<Record<string, unknown>>();
    const latestRows = await latestResult.json<Record<string, unknown>>();

    const latestMap = new Map<string, number>();
    for (const lr of latestRows) {
      latestMap.set(`${lr.metric_name as string}|${lr.service_name as string}`, Number(lr.latest_val));
    }

    const serviceMap = new Map<string, MetricOverviewItem[]>();
    // `Number(x) ?? 0` does not catch NaN (Number() returns NaN, not nullish), so
    // coerce explicitly and fall back to 0 for non-finite values.
    const safeNum = (v: unknown): number => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };

    for (const row of rows) {
      const serviceName = row.service_name as string;
      const latestKey = `${row.metric_name as string}|${serviceName}`;
      const item: MetricOverviewItem = {
        metricName: row.metric_name as string,
        metricType: (row.mt as MetricType) || 'gauge',
        serviceName,
        latestValue: latestMap.has(latestKey) ? safeNum(latestMap.get(latestKey)) : safeNum(row.avg_val),
        avgValue: safeNum(row.avg_val),
        minValue: safeNum(row.mn),
        maxValue: safeNum(row.mx),
        pointCount: safeNum(row.total_points),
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

function parseClickHouseTime(value: unknown): Date {
  if (value instanceof Date) return value;
  const str = String(value);
  // ClickHouse DateTime64(3) can return as epoch seconds (number) or ISO string
  const num = Number(str);
  if (!isNaN(num) && str.trim() !== '') {
    // If it looks like epoch seconds (< year 10000), convert
    return num < 1e12 ? new Date(num * 1000) : new Date(num);
  }
  // A space-separated ClickHouse datetime like "2025-01-15 12:00:00.000" carries
  // no timezone and would be parsed as LOCAL time by Date. Treat the zone-less
  // form as UTC by normalizing it to an ISO string with a 'Z' suffix.
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str)) {
    return new Date(`${str.replace(' ', 'T')}Z`);
  }
  return new Date(str);
}

function mapClickHouseRowToStoredLogRecord(row: Record<string, unknown>): StoredLogRecord {
  let metadata: Record<string, unknown> | undefined;
  if (row.metadata && typeof row.metadata === 'string' && row.metadata !== '{}') {
    try {
      metadata = JSON.parse(row.metadata as string);
    } catch {
      metadata = undefined;
    }
  } else if (row.metadata && typeof row.metadata === 'object') {
    metadata = row.metadata as Record<string, unknown>;
  }

  return {
    id: String(row.id),
    time: parseClickHouseTime(row.time),
    projectId: String(row.project_id),
    service: String(row.service),
    level: String(row.level) as LogLevel,
    message: String(row.message),
    metadata,
    traceId: row.trace_id ? String(row.trace_id) : undefined,
    spanId: row.span_id ? String(row.span_id) : undefined,
    sessionId: row.session_id ? String(row.session_id) : undefined,
  };
}

function parseJsonField(value: unknown): Record<string, unknown> | undefined {
  if (!value) return undefined;
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === 'string') {
    if (value === '{}' || value === '[]' || value === '') return undefined;
    try { return JSON.parse(value); } catch { return undefined; }
  }
  return undefined;
}

function parseJsonArrayField(value: unknown): Array<Record<string, unknown>> | undefined {
  if (!value) return undefined;
  if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
  if (typeof value === 'string') {
    if (value === '[]' || value === '') return undefined;
    try { return JSON.parse(value); } catch { return undefined; }
  }
  return undefined;
}

/**
 * duration_ms of spans is a stored UInt32: a longer span than 49.7 days is
 * stored as the most it holds, and up to 1.9 was cut to its low 32 bits. Its
 * start and end still tell.
 */
function spanRowDurationMs(row: Record<string, unknown>): number {
  const stored = Number(row.duration_ms);
  const elapsed = parseClickHouseTime(row.end_time).getTime() - parseClickHouseTime(row.start_time).getTime();
  if (stored === UINT32_MAX && elapsed > stored) return elapsed;
  const wraps = Math.round((elapsed - stored) / 2 ** 32);
  // The sender's duration may differ from end minus start by its rounding.
  if (wraps > 0 && Math.abs(elapsed - stored - wraps * 2 ** 32) <= 1) return wraps * 2 ** 32 + stored;
  return readSpanDurationMs(row.duration_ms, row.duration_us);
}

function mapClickHouseRowToSpanRecord(row: Record<string, unknown>): SpanRecord {
  return {
    time: parseClickHouseTime(row.time),
    spanId: String(row.span_id),
    traceId: String(row.trace_id),
    parentSpanId: row.parent_span_id ? String(row.parent_span_id) : undefined,
    organizationId: row.organization_id ? String(row.organization_id) : undefined,
    projectId: String(row.project_id),
    serviceName: String(row.service_name),
    operationName: String(row.operation_name),
    startTime: parseClickHouseTime(row.start_time),
    endTime: parseClickHouseTime(row.end_time),
    durationMs: spanRowDurationMs(row),
    kind: row.kind ? String(row.kind) as SpanKind : undefined,
    statusCode: row.status_code ? String(row.status_code) as SpanStatusCode : undefined,
    statusMessage: row.status_message ? String(row.status_message) : undefined,
    attributes: parseJsonField(row.attributes),
    events: parseJsonArrayField(row.events),
    links: parseJsonArrayField(row.links),
    resourceAttributes: parseJsonField(row.resource_attributes),
    scopeName: row.scope_name ? String(row.scope_name) : undefined,
    scopeVersion: row.scope_version ? String(row.scope_version) : undefined,
    sampleWeight: Number(row.sample_weight ?? 1),
  };
}

function mapClickHouseRowToTraceRecord(row: Record<string, unknown>): TraceRecord {
  return {
    traceId: String(row.trace_id),
    organizationId: row.organization_id ? String(row.organization_id) : undefined,
    projectId: String(row.project_id),
    serviceName: String(row.service_name),
    rootServiceName: row.root_service_name ? String(row.root_service_name) : undefined,
    rootOperationName: row.root_operation_name ? String(row.root_operation_name) : undefined,
    startTime: parseClickHouseTime(row.start_time),
    endTime: parseClickHouseTime(row.end_time),
    durationMs: Number(row.duration_ms),
    spanCount: Number(row.span_count),
    error: !!Number(row.error),
  };
}

function mapClickHouseRowToMetricRecord(row: Record<string, unknown>): StoredMetricRecord {
  let histogramData: MetricRecord['histogramData'];
  if (row.histogram_data && typeof row.histogram_data === 'string' && row.histogram_data !== 'null') {
    try {
      histogramData = JSON.parse(row.histogram_data as string);
    } catch {
      histogramData = undefined;
    }
  }

  return {
    id: String(row.id),
    time: parseClickHouseTime(row.time),
    organizationId: row.organization_id ? String(row.organization_id) : '',
    projectId: String(row.project_id),
    metricName: String(row.metric_name),
    metricType: String(row.metric_type) as MetricType,
    value: Number(row.value),
    isMonotonic: row.is_monotonic != null ? !!Number(row.is_monotonic) : undefined,
    serviceName: String(row.service_name),
    attributes: parseJsonField(row.attributes) as Record<string, unknown> | undefined,
    resourceAttributes: parseJsonField(row.resource_attributes) as Record<string, unknown> | undefined,
    histogramData,
    hasExemplars: !!Number(row.has_exemplars),
  };
}
