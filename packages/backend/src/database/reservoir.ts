import { clickHouseSpanTotals } from './span-totals-setting.js';
import Redis from 'ioredis';
import {
  Reservoir,
  ReservoirBuffered,
  RedisStreamTransport,
  InMemoryTransport,
  loadBufferFlushConfig,
  loadBreakerConfig,
  loadRetryConfig,
  selectTransportKind,
  loadShardCount,
  loadStreamPrefix,
  type BufferTransport,
  type IReservoir,
  type LostRecords,
} from '@logtide/reservoir';
import { pool } from './connection.js';
import { STORAGE_ENGINE, getClickHouseConfig, getMongoDBConfig, validateStorageConfig } from './storage-config.js';

/**
 * Optional ANALYTICS_TIMEOUT_MS override of the time limit on the analytics
 * reads: the span and trace lists, trace facets, volume and totals, operation
 * stats and span analytics of every engine, and the log analytics (count, histogram, facets, key
 * discovery) of ClickHouse and MongoDB. Unset keeps the engine default (30 s);
 * 0 disables the limit, on TimescaleDB the statement_timeout of the pool too.
 */
export function readAnalyticsTimeoutMs(env: NodeJS.ProcessEnv = process.env): number | undefined {
  return readMsSetting('ANALYTICS_TIMEOUT_MS', env);
}

/**
 * Optional non-negative millisecond setting; unset, empty or invalid keeps the
 * engine default.
 */
export function readMsSetting(name: string, env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : undefined;
}

/** The engine client of STORAGE_ENGINE, with the options read from the environment. */
export function createBaseReservoir(): Reservoir {
  const analyticsTimeoutMs = readAnalyticsTimeoutMs();
  // The thread that tries rules only reads what the process has set up.
  const skipInitialize = process.env.LOGTIDE_RULE_THREAD === '1';
  // Off switch of the hourly span totals (1.9.0).
  const spanTotals = process.env.SPAN_TOTALS === 'false' ? { spanTotals: false } : {};
  if (STORAGE_ENGINE === 'clickhouse') {
    // Flush windows of the async inserts (see ClickHouseEngineOptions).
    const insertFlushMs = readMsSetting('CLICKHOUSE_INSERT_FLUSH_MS');
    const traceSummaryFlushMs = readMsSetting('CLICKHOUSE_TRACE_SUMMARY_FLUSH_MS');
    return new Reservoir('clickhouse', getClickHouseConfig(), {
      tableName: 'logs',
      skipInitialize,
      ...(analyticsTimeoutMs !== undefined ? { analyticsTimeoutMs } : {}),
      spanTotals: clickHouseSpanTotals(process.env),
      ...(insertFlushMs !== undefined ? { insertFlushMs } : {}),
      ...(traceSummaryFlushMs !== undefined ? { traceSummaryFlushMs } : {}),
      // Escape hatch for the one-time move to daily partitions (1.6.3).
      ...(process.env.CLICKHOUSE_DAILY_PARTITIONS === 'false' ? { autoRepartition: false } : {}),
      // Off switch of the trace summaries by start hour (1.9.0).
      ...(process.env.CLICKHOUSE_TRACES_BY_HOUR === 'false' ? { tracesByHour: false } : {}),
    });
  }
  if (STORAGE_ENGINE === 'mongodb') {
    // Here too and not only in the server: the worker, and before anything connects.
    validateStorageConfig();
    return new Reservoir('mongodb', getMongoDBConfig(), {
      tableName: 'logs',
      skipInitialize,
      ...(analyticsTimeoutMs !== undefined ? { analyticsTimeoutMs } : {}),
      ...spanTotals,
    });
  }
  return new Reservoir(
    'timescale',
    { host: '', port: 0, database: '', username: '', password: '' },
    {
      pool,
      tableName: 'logs',
      skipInitialize: true,
      projectIdType: 'uuid',
      ...(analyticsTimeoutMs !== undefined ? { analyticsTimeoutMs } : {}),
      ...spanTotals,
    },
  );
}

let redisClient: Redis | null = null;

const SIGNALS = { log: 'logs', span: 'spans', metric: 'metrics' } as const;

/**
 * Counts the records the buffer could not store: their senders were told long
 * ago that they were accepted. Never fails. Metering is loaded when it is
 * needed, because it reads the storage too.
 */
async function recordLost({ kind, projectId, count, reason }: LostRecords): Promise<void> {
  try {
    const [{ db }, { recordNotStored }] = await Promise.all([
      import('./connection.js'),
      import('../modules/ingestion/storage-write.js'),
    ]);
    const project = await db.selectFrom('projects').select(['organization_id']).where('id', '=', projectId).executeTakeFirst();
    recordNotStored(
      { signal: SIGNALS[kind], organizationId: project?.organization_id, projectId },
      count,
      reason === 'unsearched' ? 'partial' : reason,
    );
  } catch (err) {
    console.error(`[Reservoir] ${count} ${SIGNALS[kind]} of project ${projectId} lost, and not counted:`, err instanceof Error ? err.name : err);
  }
}

function createBufferTransport(): BufferTransport {
  const kind = selectTransportKind(process.env);
  const shards = loadShardCount(process.env);

  if (kind === 'redis') {
    if (!process.env.REDIS_URL) {
      console.warn('[Reservoir] RESERVOIR_BUFFER_TRANSPORT=redis but REDIS_URL missing, falling back to memory');
      return new InMemoryTransport({ shards });
    }
    redisClient = new Redis(process.env.REDIS_URL);
    return new RedisStreamTransport({
      redis: redisClient,
      streamPrefix: loadStreamPrefix(process.env),
      shards,
      consumerGroup: 'logtide-flush',
      consumerName: `backend-${process.pid}`,
    });
  }

  console.warn('[Reservoir] Using in-memory buffer transport (single-instance only, not crash-safe)');
  return new InMemoryTransport({ shards });
}

const baseReservoir = createBaseReservoir();

// The passthrough transport is no buffer at all: writing directly is the same,
// and tells the caller which records are not stored.
const bufferEnabled =
  process.env.RESERVOIR_BUFFER_ENABLED === 'true' && selectTransportKind(process.env) !== 'passthrough';

if (bufferEnabled && STORAGE_ENGINE !== 'timescale') {
  console.warn(
    `[Reservoir] WARNING: RESERVOIR_BUFFER_ENABLED=true on STORAGE_ENGINE=${STORAGE_ENGINE}. ` +
    `Benchmarks show the buffer regresses p95 latency on ${STORAGE_ENGINE} under saturation ` +
    `(see https://logtide.dev/docs/async-buffer/). Consider disabling the buffer unless you ` +
    `have measured a benefit on your specific workload.`,
  );
}

const bufferTransport: BufferTransport | null = bufferEnabled ? createBufferTransport() : null;

/** How long the oldest buffered record has been waiting, 0 without a buffer. */
export async function bufferBacklogMs(): Promise<number> {
  return bufferTransport ? (await bufferTransport.getStats()).oldestPendingAgeMs : 0;
}

export const reservoir: IReservoir = bufferTransport
  ? new ReservoirBuffered(baseReservoir, {
      transport: bufferTransport,
      flush: loadBufferFlushConfig(process.env),
      circuitBreaker: loadBreakerConfig(process.env),
      retry: loadRetryConfig(process.env),
      onLost: (lost) => void recordLost(lost),
    })
  : baseReservoir;

const buffered: ReservoirBuffered | null = bufferEnabled ? (reservoir as ReservoirBuffered) : null;

// Initialize (and start buffered consumer pool if applicable)
export const reservoirReady = (async () => {
  try {
    await reservoir.initialize();
    if (buffered) await buffered.start();
    console.log(`[Reservoir] Ready (buffer=${bufferEnabled ? 'enabled' : 'disabled'})`);
  } catch (err) {
    if (bufferEnabled) {
      console.error('[Reservoir] CRITICAL: buffer start failed, ingestions will be lost until restart:', err);
      process.exit(1);
    }
    console.error('[Reservoir] Failed to initialize:', err);
    throw err;
  }
})();

export async function shutdownReservoir(): Promise<void> {
  if (buffered) {
    await buffered.stop();
  }
  if (redisClient) {
    await redisClient.quit().catch((err) => {
      console.error('[Reservoir] Error quitting Redis client during shutdown:', err);
    });
    redisClient = null;
  }
}
