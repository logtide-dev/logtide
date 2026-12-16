import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { ClickHouseEngine } from './clickhouse-engine.js';
import { TRACE_HOURS, TRACES_ARRIVED, TRACES_BY_HOUR, TRACES_SPLIT } from './traces-by-hour.js';
import type { LogRecord, SpanRecord, TraceRecord, StorageConfig, LogLevel } from '../../core/types.js';

const TEST_CONFIG: StorageConfig = {
  host: 'localhost',
  port: 18123,
  database: 'logtide_test',
  username: 'default',
  password: '',
};

const TABLE_NAME = 'test_logs';

function makeLog(overrides: Partial<LogRecord> = {}): LogRecord {
  return {
    time: new Date('2025-01-15T12:00:00Z'),
    projectId: 'proj-1',
    service: 'api',
    level: 'info',
    message: 'test log message',
    metadata: { hostname: 'server-1', env: 'test' },
    traceId: 'trace-abc',
    spanId: 'span-123',
    ...overrides,
  };
}

/** traces and the tables filled from it: a statement on traces alone does not reach them. */
async function truncateTraces(client: ClickHouseClient): Promise<void> {
  for (const table of ['traces', TRACES_BY_HOUR, TRACE_HOURS, TRACES_ARRIVED, TRACES_SPLIT]) {
    await client.command({ query: `TRUNCATE TABLE IF EXISTS ${table}` });
  }
}

describe('ClickHouseEngine (integration)', () => {
  let engine: ClickHouseEngine;
  let client: ClickHouseClient;
  let available = false;

  beforeAll(async () => {
    // Probe ClickHouse availability
    const setupClient = createClient({
      url: `http://${TEST_CONFIG.host}:${TEST_CONFIG.port}`,
      username: TEST_CONFIG.username,
      password: TEST_CONFIG.password,
    });

    try {
      await setupClient.query({ query: 'SELECT 1', format: 'JSONEachRow' });
    } catch {
      console.warn('ClickHouse not available at localhost:18123 - skipping integration tests');
      await setupClient.close();
      return;
    }

    // Create test database if it doesn't exist
    await setupClient.command({ query: `CREATE DATABASE IF NOT EXISTS ${TEST_CONFIG.database}` });
    await setupClient.close();

    // Now connect to the test database
    client = createClient({
      url: `http://${TEST_CONFIG.host}:${TEST_CONFIG.port}`,
      username: TEST_CONFIG.username,
      password: TEST_CONFIG.password,
      database: TEST_CONFIG.database,
    });

    engine = new ClickHouseEngine(TEST_CONFIG, {
      tableName: TABLE_NAME, insertFlushMs: 50, traceSummaryFlushMs: 0,
      // The database outlives a run: a leftover traces table is brought up to date like an existing install.
      tracesByHourOptions: { staleMs: 1_000, heartbeatMs: 200, cutDelayMs: 500, settleMs: 200, retryMs: 100, log: () => undefined },
    });
    await engine.connect();
    await engine.initialize();
    await engine.tracesByHourSettled();
    available = true;
  }, 30_000);

  afterAll(async () => {
    if (!available) return;
    try {
      await client.command({ query: `DROP TABLE IF EXISTS ${TABLE_NAME}` });
    } catch { /* ignore */ }
    await engine.disconnect();
    await client.close();
  });

  beforeEach(async ({ skip }) => {
    if (!available) return skip();
    // Truncate table before each test
    await client.command({ query: `TRUNCATE TABLE IF EXISTS ${TABLE_NAME}` });
  });

  describe('healthCheck', () => {
    it('returns healthy status', async () => {
      const health = await engine.healthCheck();
      expect(health.status).toBe('healthy');
      expect(health.engine).toBe('clickhouse');
      expect(health.connected).toBe(true);
    });
  });

  describe('initialize idempotency', () => {
    // Regression: MATERIALIZE is not idempotent. initialize() runs on every process
    // boot, so re-issuing ALTER TABLE ... MATERIALIZE each time queued a fresh
    // full-table-rewrite mutation per boot and could pin ClickHouse at 100% CPU.
    // Repeated initialize() must not queue any new MATERIALIZE mutation.
    const countMaterializeMutations = async (table: string) => {
      const resultSet = await client.query({
        query: `SELECT count() AS c FROM system.mutations WHERE database = {db:String} AND table = {tbl:String} AND command LIKE '%MATERIALIZE%'`,
        query_params: { db: TEST_CONFIG.database, tbl: table },
        format: 'JSONEachRow',
      });
      const rows = (await resultSet.json()) as { c: string }[];
      return Number(rows[0]?.c ?? 0);
    };

    it('does not queue new MATERIALIZE mutations on repeated initialize()', async () => {
      const logsBefore = await countMaterializeMutations(TABLE_NAME);
      const spansBefore = await countMaterializeMutations('spans');

      await engine.initialize();
      await engine.initialize();

      expect(await countMaterializeMutations(TABLE_NAME)).toBe(logsBefore);
      expect(await countMaterializeMutations('spans')).toBe(spansBefore);
    });
  });

  describe('ingest', () => {
    it('ingests a batch of logs', async () => {
      const logs = [makeLog(), makeLog({ service: 'worker', level: 'error' })];
      const result = await engine.ingest(logs);

      expect(result.ingested).toBe(2);
      expect(result.failed).toBe(0);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('returns empty result for empty batch', async () => {
      const result = await engine.ingest([]);
      expect(result.ingested).toBe(0);
      expect(result.failed).toBe(0);
    });
  });

  describe('ingestReturning', () => {
    it('ingests and returns records with client-generated IDs', async () => {
      const logs = [makeLog(), makeLog({ message: 'second log' })];
      const result = await engine.ingestReturning(logs);

      expect(result.ingested).toBe(2);
      expect(result.rows).toHaveLength(2);
      expect(result.rows[0].id).toBeTruthy();
      expect(result.rows[1].id).toBeTruthy();
      expect(result.rows[0].id).not.toBe(result.rows[1].id);
      expect(result.rows[0].service).toBe('api');
      expect(result.rows[1].message).toBe('second log');
    });

    it('returns empty rows for empty batch', async () => {
      const result = await engine.ingestReturning([]);
      expect(result.rows).toHaveLength(0);
    });
  });

  describe('query', () => {
    beforeEach(async () => {
      const logs = [
        makeLog({ time: new Date('2025-01-15T10:00:00Z'), service: 'api', level: 'info', message: 'request started' }),
        makeLog({ time: new Date('2025-01-15T11:00:00Z'), service: 'api', level: 'error', message: 'request failed with timeout' }),
        makeLog({ time: new Date('2025-01-15T12:00:00Z'), service: 'worker', level: 'warn', message: 'queue backlog growing' }),
        makeLog({ time: new Date('2025-01-15T13:00:00Z'), service: 'api', level: 'info', message: 'request completed' }),
        makeLog({ time: new Date('2025-01-15T14:00:00Z'), service: 'worker', level: 'error', message: 'worker crashed unexpectedly', projectId: 'proj-2' }),
      ];
      await engine.ingest(logs);
    });

    it('queries all logs within time range', async () => {
      const result = await engine.query({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.logs).toHaveLength(4);
      expect(result.hasMore).toBe(false);
    });

    it('filters by service', async () => {
      const result = await engine.query({
        projectId: 'proj-1',
        service: 'worker',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.logs).toHaveLength(1);
      expect(result.logs[0].service).toBe('worker');
    });

    it('filters by level', async () => {
      const result = await engine.query({
        projectId: 'proj-1',
        level: 'error',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.logs).toHaveLength(1);
      expect(result.logs[0].level).toBe('error');
    });

    it('filters by project', async () => {
      const result = await engine.query({
        projectId: 'proj-2',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.logs).toHaveLength(1);
      expect(result.logs[0].projectId).toBe('proj-2');
    });

    it('orders by time DESC by default', async () => {
      const result = await engine.query({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      const times = result.logs.map((l) => l.time.getTime());
      for (let i = 1; i < times.length; i++) {
        expect(times[i]).toBeLessThanOrEqual(times[i - 1]);
      }
    });

    it('supports limit and hasMore', async () => {
      const result = await engine.query({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
        limit: 2,
      });

      expect(result.logs).toHaveLength(2);
      expect(result.hasMore).toBe(true);
      expect(result.nextCursor).toBeTruthy();
    });

    it('supports substring search', async () => {
      const result = await engine.query({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
        search: 'timeout',
        searchMode: 'substring',
      });

      expect(result.logs).toHaveLength(1);
      expect(result.logs[0].message).toContain('timeout');
    });
  });

  describe('aggregate', () => {
    beforeEach(async () => {
      const logs = [
        makeLog({ time: new Date('2025-01-15T10:00:00Z'), level: 'info' }),
        makeLog({ time: new Date('2025-01-15T10:30:00Z'), level: 'error' }),
        makeLog({ time: new Date('2025-01-15T11:00:00Z'), level: 'info' }),
        makeLog({ time: new Date('2025-01-15T11:30:00Z'), level: 'warn' }),
      ];
      await engine.ingest(logs);

    });

    it('aggregates by hour with byLevel', async () => {
      const result = await engine.aggregate({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
        interval: '1h',
      });

      expect(result.timeseries.length).toBeGreaterThan(0);
      expect(result.total).toBe(4);
      // Each bucket should have byLevel
      for (const bucket of result.timeseries) {
        expect(bucket.byLevel).toBeDefined();
      }
    });
  });

  describe('getById', () => {
    it('returns log by ID', async () => {
      const ingestResult = await engine.ingestReturning([makeLog()]);


      const log = await engine.getById({
        id: ingestResult.rows[0].id,
        projectId: 'proj-1',
      });

      expect(log).not.toBeNull();
      expect(log!.id).toBe(ingestResult.rows[0].id);
      expect(log!.service).toBe('api');
    });

    it('returns null for non-existent ID', async () => {
      const log = await engine.getById({
        id: '00000000-0000-0000-0000-000000000000',
        projectId: 'proj-1',
      });

      expect(log).toBeNull();
    });

    it('returns null for wrong project', async () => {
      const ingestResult = await engine.ingestReturning([makeLog()]);


      const log = await engine.getById({
        id: ingestResult.rows[0].id,
        projectId: 'wrong-project',
      });

      expect(log).toBeNull();
    });
  });

  describe('getByIds', () => {
    it('returns multiple logs by IDs', async () => {
      const ingestResult = await engine.ingestReturning([
        makeLog({ message: 'first' }),
        makeLog({ message: 'second' }),
        makeLog({ message: 'third' }),
      ]);


      const ids = ingestResult.rows.map((r) => r.id);
      const logs = await engine.getByIds({ ids: ids.slice(0, 2), projectId: 'proj-1' });

      expect(logs).toHaveLength(2);
    });

    it('returns empty array for empty ids', async () => {
      const logs = await engine.getByIds({ ids: [], projectId: 'proj-1' });
      expect(logs).toHaveLength(0);
    });
  });

  describe('count', () => {
    beforeEach(async () => {
      const logs = [
        makeLog({ level: 'info', service: 'api' }),
        makeLog({ level: 'error', service: 'api' }),
        makeLog({ level: 'error', service: 'worker' }),
        makeLog({ level: 'info', service: 'worker', projectId: 'proj-2' }),
      ];
      await engine.ingest(logs);

    });

    it('counts all logs for a project', async () => {
      const result = await engine.count({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.count).toBe(3);
    });

    it('counts with level filter', async () => {
      const result = await engine.count({
        projectId: 'proj-1',
        level: 'error',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.count).toBe(2);
    });

    it('counts with service filter', async () => {
      const result = await engine.count({
        projectId: 'proj-1',
        service: 'api',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.count).toBe(2);
    });
  });

  describe('distinct', () => {
    beforeEach(async () => {
      const logs = [
        makeLog({ service: 'api', metadata: { hostname: 'server-1' } }),
        makeLog({ service: 'worker', metadata: { hostname: 'server-2' } }),
        makeLog({ service: 'api', metadata: { hostname: 'server-1' } }),
        makeLog({ service: 'scheduler', metadata: { hostname: 'server-3' } }),
      ];
      await engine.ingest(logs);

    });

    it('gets distinct services', async () => {
      const result = await engine.distinct({
        field: 'service',
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.values).toHaveLength(3);
      expect(result.values.sort()).toEqual(['api', 'scheduler', 'worker']);
    });

    it('gets distinct hostnames from metadata', async () => {
      const result = await engine.distinct({
        field: 'metadata.hostname',
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.values).toHaveLength(3);
      expect(result.values.sort()).toEqual(['server-1', 'server-2', 'server-3']);
    });

    it('respects limit', async () => {
      const result = await engine.distinct({
        field: 'service',
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
        limit: 2,
      });

      expect(result.values).toHaveLength(2);
    });
  });

  describe('topValues', () => {
    beforeEach(async () => {
      const logs = [
        makeLog({ service: 'api', level: 'info' }),
        makeLog({ service: 'api', level: 'error' }),
        makeLog({ service: 'api', level: 'error' }),
        makeLog({ service: 'worker', level: 'info' }),
        makeLog({ service: 'scheduler', level: 'warn', projectId: 'proj-2' }),
      ];
      await engine.ingest(logs);

    });

    it('returns top values by count', async () => {
      const result = await engine.topValues({
        field: 'service',
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.values.length).toBeGreaterThanOrEqual(2);
      // api has 3 logs, worker has 1
      const apiEntry = result.values.find(v => v.value === 'api');
      expect(apiEntry).toBeDefined();
      expect(apiEntry!.count).toBe(3);

      const workerEntry = result.values.find(v => v.value === 'worker');
      expect(workerEntry).toBeDefined();
      expect(workerEntry!.count).toBe(1);
    });

    it('filters by level', async () => {
      const result = await engine.topValues({
        field: 'service',
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
        level: 'error',
      });

      expect(result.values).toHaveLength(1);
      expect(result.values[0].value).toBe('api');
      expect(result.values[0].count).toBe(2);
    });

    it('returns top values for level field', async () => {
      const result = await engine.topValues({
        field: 'level',
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      const levels = result.values.map(v => v.value).sort();
      expect(levels).toContain('info');
      expect(levels).toContain('error');
    });

    it('respects limit', async () => {
      const result = await engine.topValues({
        field: 'service',
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
        limit: 1,
      });

      expect(result.values).toHaveLength(1);
      expect(result.values[0].value).toBe('api'); // highest count
    });

    it('respects project filter', async () => {
      const result = await engine.topValues({
        field: 'service',
        projectId: 'proj-2',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.values).toHaveLength(1);
      expect(result.values[0].value).toBe('scheduler');
    });

    it('returns lastSeen per value when requested', async () => {
      // The seed logs all sit at 12:00:00Z; this later api log makes MAX(time)
      // a real aggregate rather than the single seeded timestamp.
      await engine.ingest([
        makeLog({ service: 'api', level: 'info', time: new Date('2025-01-15T15:30:00Z') }),
      ]);

      const result = await engine.topValues({
        field: 'service',
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
        includeLastSeen: true,
        limit: 5,
      });

      expect(result.values.length).toBeGreaterThan(0);
      for (const v of result.values) {
        expect(v.lastSeen).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      }

      const apiEntry = result.values.find((v) => v.value === 'api');
      expect(apiEntry!.lastSeen).toBe('2025-01-15T15:30:00.000Z');
      const workerEntry = result.values.find((v) => v.value === 'worker');
      expect(workerEntry!.lastSeen).toBe('2025-01-15T12:00:00.000Z');
    });

    it('omits lastSeen when not requested', async () => {
      const result = await engine.topValues({
        field: 'service',
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.values.length).toBeGreaterThan(0);
      for (const v of result.values) {
        expect('lastSeen' in v).toBe(false);
      }
    });
  });

  describe('query with exclusive bounds', () => {
    beforeEach(async () => {
      const logs = [
        makeLog({ time: new Date('2025-01-15T10:00:00.000Z'), message: 'at-start' }),
        makeLog({ time: new Date('2025-01-15T11:00:00.000Z'), message: 'middle' }),
        makeLog({ time: new Date('2025-01-15T12:00:00.000Z'), message: 'at-end' }),
      ];
      await engine.ingest(logs);

    });

    it('fromExclusive excludes exact from time', async () => {
      const result = await engine.query({
        projectId: 'proj-1',
        from: new Date('2025-01-15T10:00:00.000Z'),
        fromExclusive: true,
        to: new Date('2025-01-16T00:00:00Z'),
      });

      // Should exclude the log at exactly 10:00:00
      expect(result.logs).toHaveLength(2);
      expect(result.logs.every(l => l.message !== 'at-start')).toBe(true);
    });

    it('toExclusive excludes exact to time', async () => {
      const result = await engine.query({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-15T12:00:00.000Z'),
        toExclusive: true,
      });

      // Should exclude the log at exactly 12:00:00
      expect(result.logs).toHaveLength(2);
      expect(result.logs.every(l => l.message !== 'at-end')).toBe(true);
    });

    it('sortOrder asc works', async () => {
      const result = await engine.query({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
        sortOrder: 'asc',
      });

      expect(result.logs).toHaveLength(3);
      const times = result.logs.map(l => l.time.getTime());
      for (let i = 1; i < times.length; i++) {
        expect(times[i]).toBeGreaterThanOrEqual(times[i - 1]);
      }
    });
  });

  describe('deleteByTimeRange', () => {
    it('issues delete mutation', async () => {
      await engine.ingest([
        makeLog({ time: new Date('2025-01-10T12:00:00Z') }),
        makeLog({ time: new Date('2025-01-15T12:00:00Z') }),
      ]);


      // ClickHouse DELETE is async - it returns immediately
      const result = await engine.deleteByTimeRange({
        projectId: 'proj-1',
        from: new Date('2025-01-01T00:00:00Z'),
        to: new Date('2025-01-12T00:00:00Z'),
      });

      // ClickHouse mutations are async, deleted count may be 0
      expect(result.executionTimeMs).toBeGreaterThanOrEqual(0);

      // Wait for mutation to complete
      await new Promise((r) => setTimeout(r, 2000));

      // Verify the old log was deleted
      const remaining = await engine.count({
        projectId: 'proj-1',
        from: new Date('2025-01-01T00:00:00Z'),
        to: new Date('2025-01-20T00:00:00Z'),
      });

      expect(remaining.count).toBe(1);
    });
  });

  describe('getCapabilities', () => {
    it('returns clickhouse capabilities', () => {
      const caps = engine.getCapabilities();
      expect(caps.engine).toBe('clickhouse');
      expect(caps.supportsFullTextSearch).toBe(true);
      expect(caps.supportsTransactions).toBe(false);
      expect(caps.maxBatchSize).toBe(100_000);
    });
  });

  // =========================================================================
  // Span & Trace Operations
  // =========================================================================

  function makeSpan(overrides: Partial<SpanRecord> = {}): SpanRecord {
    return {
      time: new Date('2025-01-15T12:00:00Z'),
      spanId: `span-${Math.random().toString(36).slice(2, 10)}`,
      traceId: 'trace-abc',
      projectId: 'proj-1',
      serviceName: 'api',
      operationName: 'GET /users',
      startTime: new Date('2025-01-15T12:00:00Z'),
      endTime: new Date('2025-01-15T12:00:01Z'),
      durationMs: 1000,
      ...overrides,
    };
  }

  function makeTrace(overrides: Partial<TraceRecord> = {}): TraceRecord {
    return {
      traceId: 'trace-abc',
      projectId: 'proj-1',
      serviceName: 'api',
      startTime: new Date('2025-01-15T12:00:00Z'),
      endTime: new Date('2025-01-15T12:00:05Z'),
      durationMs: 5000,
      spanCount: 3,
      error: false,
      ...overrides,
    };
  }

  describe('ingestSpans', () => {
    beforeEach(async () => {
      await client.command({ query: 'TRUNCATE TABLE IF EXISTS spans' });
      await truncateTraces(client);
    });

    it('ingests a batch of spans', async () => {
      const spans = [
        makeSpan({ spanId: 'span-1' }),
        makeSpan({ spanId: 'span-2', operationName: 'POST /orders' }),
      ];
      const result = await engine.ingestSpans(spans);

      expect(result.ingested).toBe(2);
      expect(result.failed).toBe(0);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('returns empty result for empty batch', async () => {
      const result = await engine.ingestSpans([]);
      expect(result.ingested).toBe(0);
      expect(result.failed).toBe(0);
    });

    it('ingests spans with all optional fields', async () => {
      const span = makeSpan({
        spanId: 'span-full',
        parentSpanId: 'span-parent',
        kind: 'server',
        statusCode: 'ok',
        statusMessage: 'all good',
        attributes: { 'http.method': 'GET' },
        events: [{ name: 'exception', timestamp: '2025-01-15T12:00:00.500Z' }],
        links: [{ traceId: 'other-trace', spanId: 'other-span' }],
        resourceAttributes: { 'service.version': '1.0.0' },
      });
      const result = await engine.ingestSpans([span]);
      expect(result.ingested).toBe(1);



      const spans = await engine.getSpansByTraceId('trace-abc', 'proj-1');
      expect(spans).toHaveLength(1);
      expect(spans[0].kind).toBe('server');
      expect(spans[0].statusCode).toBe('ok');
      expect(spans[0].parentSpanId).toBe('span-parent');
      expect(spans[0].attributes).toEqual({ 'http.method': 'GET' });
    });
  });

  describe('upsertTrace', () => {
    beforeEach(async () => {
      await client.command({ query: 'TRUNCATE TABLE IF EXISTS spans' });
      await truncateTraces(client);
    });

    it('inserts a new trace', async () => {
      await engine.upsertTrace(makeTrace({ traceId: 'trace-new' }));


      const trace = await engine.getTraceById('trace-new', 'proj-1');
      expect(trace).not.toBeNull();
      expect(trace!.traceId).toBe('trace-new');
      expect(trace!.spanCount).toBe(3);
      expect(trace!.error).toBe(false);
    });

    it('merges times and span count from spans on update', async () => {
      // Spans arrive in two batches and each batch upserts its partial summary;
      // the final summary must reflect ALL spans (count and the widest range).
      await engine.ingestSpans([
        makeSpan({ spanId: 'm1', traceId: 'trace-merge', startTime: new Date('2025-01-15T12:00:01Z'), endTime: new Date('2025-01-15T12:00:03Z') }),
        makeSpan({ spanId: 'm2', traceId: 'trace-merge', startTime: new Date('2025-01-15T12:00:02Z'), endTime: new Date('2025-01-15T12:00:04Z') }),
      ]);
      await engine.upsertTrace(makeTrace({
        traceId: 'trace-merge',
        startTime: new Date('2025-01-15T12:00:01Z'),
        endTime: new Date('2025-01-15T12:00:04Z'),
        spanCount: 2,
      }));

      await engine.ingestSpans([
        makeSpan({ spanId: 'm3', traceId: 'trace-merge', startTime: new Date('2025-01-15T12:00:00Z'), endTime: new Date('2025-01-15T12:00:05Z') }),
      ]);
      await engine.upsertTrace(makeTrace({
        traceId: 'trace-merge',
        startTime: new Date('2025-01-15T12:00:00Z'),
        endTime: new Date('2025-01-15T12:00:05Z'),
        spanCount: 1,
      }));

      const trace = await engine.getTraceById('trace-merge', 'proj-1');
      expect(trace).not.toBeNull();
      expect(trace!.spanCount).toBe(3);
      // Duration should cover the wider range (00 -> 05 = 5s)
      expect(trace!.durationMs).toBeGreaterThanOrEqual(4000);
    });

    it('is correct when the summaries land before their spans (async buffer, #309)', async () => {
      await engine.upsertTrace(makeTrace({
        traceId: 'trace-early', spanCount: 2, error: true,
        startTime: new Date('2025-01-15T12:00:01Z'), endTime: new Date('2025-01-15T12:00:02Z'),
      }));
      await engine.upsertTrace(makeTrace({
        traceId: 'trace-early', spanCount: 3, error: false,
        startTime: new Date('2025-01-15T12:00:00Z'), endTime: new Date('2025-01-15T12:00:04Z'),
      }));

      const trace = await engine.getTraceById('trace-early', 'proj-1');
      expect(trace).toMatchObject({ spanCount: 5, durationMs: 4000, error: true });
    });
  });

  describe('querySpans', () => {
    beforeEach(async () => {
      await client.command({ query: 'TRUNCATE TABLE IF EXISTS spans' });
      await truncateTraces(client);

      const spans = [
        makeSpan({ spanId: 'span-q1', time: new Date('2025-01-15T10:00:00Z'), startTime: new Date('2025-01-15T10:00:00Z'), serviceName: 'api', kind: 'server' }),
        makeSpan({ spanId: 'span-q2', time: new Date('2025-01-15T11:00:00Z'), startTime: new Date('2025-01-15T11:00:00Z'), serviceName: 'db', kind: 'client' }),
        makeSpan({ spanId: 'span-q3', time: new Date('2025-01-15T12:00:00Z'), startTime: new Date('2025-01-15T12:00:00Z'), serviceName: 'api', kind: 'server', projectId: 'proj-2' }),
      ];
      await engine.ingestSpans(spans);

    });

    it('queries all spans for a project', async () => {
      const result = await engine.querySpans({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.spans).toHaveLength(2);
      expect(result.total).toBe(2);
    });

    it('filters by service name', async () => {
      const result = await engine.querySpans({
        projectId: 'proj-1',
        serviceName: 'db',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.spans).toHaveLength(1);
      expect(result.spans[0].serviceName).toBe('db');
    });

    it('filters by kind', async () => {
      const result = await engine.querySpans({
        projectId: 'proj-1',
        kind: 'server',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.spans).toHaveLength(1);
      expect(result.spans[0].kind).toBe('server');
    });

    it('supports limit and hasMore', async () => {
      const result = await engine.querySpans({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
        limit: 1,
      });

      expect(result.spans).toHaveLength(1);
      expect(result.hasMore).toBe(true);
    });
  });

  describe('getSpansByTraceId', () => {
    beforeEach(async () => {
      await client.command({ query: 'TRUNCATE TABLE IF EXISTS spans' });

      await engine.ingestSpans([
        makeSpan({ spanId: 'root', traceId: 'trace-t1', startTime: new Date('2025-01-15T12:00:00Z') }),
        makeSpan({ spanId: 'child', traceId: 'trace-t1', parentSpanId: 'root', startTime: new Date('2025-01-15T12:00:00.500Z') }),
        makeSpan({ spanId: 'other', traceId: 'trace-t2' }),
      ]);

    });

    it('returns spans for specific trace ordered by start_time', async () => {
      const spans = await engine.getSpansByTraceId('trace-t1', 'proj-1');

      expect(spans).toHaveLength(2);
      expect(spans[0].spanId).toBe('root');
      expect(spans[1].spanId).toBe('child');
      // Ordered by start_time ASC
      expect(spans[0].startTime.getTime()).toBeLessThanOrEqual(spans[1].startTime.getTime());
    });

    it('returns empty for non-existent trace', async () => {
      const spans = await engine.getSpansByTraceId('nonexistent', 'proj-1');
      expect(spans).toHaveLength(0);
    });
  });

  describe('queryTraces', () => {
    beforeEach(async () => {
      await truncateTraces(client);

      await engine.upsertTrace(makeTrace({
        traceId: 'trace-qt1',
        startTime: new Date('2025-01-15T12:00:00Z'),
        endTime: new Date('2025-01-15T12:00:01Z'),
        durationMs: 1000,
        error: false,
      }));
      await engine.upsertTrace(makeTrace({
        traceId: 'trace-qt2',
        startTime: new Date('2025-01-15T12:00:00Z'),
        endTime: new Date('2025-01-15T12:00:05Z'),
        durationMs: 5000,
        error: true,
      }));
      await engine.upsertTrace(makeTrace({
        traceId: 'trace-qt3',
        startTime: new Date('2025-01-15T12:00:00Z'),
        endTime: new Date('2025-01-15T12:00:00.200Z'),
        durationMs: 200,
        error: false,
        projectId: 'proj-2',
      }));

    });

    it('queries traces for a project', async () => {
      const result = await engine.queryTraces({
        projectId: 'proj-1',
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.traces).toHaveLength(2);
      expect(result.total).toBe(2);
    });

    it('filters by error status', async () => {
      const result = await engine.queryTraces({
        projectId: 'proj-1',
        error: true,
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.traces).toHaveLength(1);
      expect(result.traces[0].traceId).toBe('trace-qt2');
      expect(result.traces[0].error).toBe(true);
    });

    it('filters by minimum duration', async () => {
      const result = await engine.queryTraces({
        projectId: 'proj-1',
        minDurationMs: 2000,
        from: new Date('2025-01-15T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });

      expect(result.traces).toHaveLength(1);
      expect(result.traces[0].durationMs).toBeGreaterThanOrEqual(2000);
    });
  });

  describe('getTraceById', () => {
    beforeEach(async () => {
      await truncateTraces(client);

      await engine.upsertTrace(makeTrace({ traceId: 'trace-get1' }));

    });

    it('returns trace when found', async () => {
      const trace = await engine.getTraceById('trace-get1', 'proj-1');

      expect(trace).not.toBeNull();
      expect(trace!.traceId).toBe('trace-get1');
      expect(trace!.serviceName).toBe('api');
    });

    it('returns null for non-existent trace', async () => {
      const trace = await engine.getTraceById('nonexistent', 'proj-1');
      expect(trace).toBeNull();
    });

    it('returns null for wrong project', async () => {
      const trace = await engine.getTraceById('trace-get1', 'wrong-project');
      expect(trace).toBeNull();
    });
  });

  describe('getTraceServices', () => {
    beforeEach(async () => {
      await truncateTraces(client);
      await engine.upsertTrace(makeTrace({ traceId: 't-svc-1', serviceName: 'api' }));
      await engine.upsertTrace(makeTrace({ traceId: 't-svc-2', serviceName: 'worker' }));
      await engine.upsertTrace(makeTrace({ traceId: 't-svc-3', serviceName: 'api' }));
    });

    it('returns distinct service names across all traces', async () => {
      const services = await engine.getTraceServices('proj-1');
      expect(services.sort()).toEqual(['api', 'worker']);
    });

    it('scopes by project', async () => {
      const services = await engine.getTraceServices('other-project');
      expect(services).toEqual([]);
    });
  });

  describe('getServiceDependencies', () => {
    beforeEach(async () => {
      await client.command({ query: 'TRUNCATE TABLE IF EXISTS spans' });

      // api -> db (parent -> child)
      await engine.ingestSpans([
        makeSpan({ spanId: 'parent-1', traceId: 'trace-dep', serviceName: 'api', startTime: new Date('2025-01-15T12:00:00Z') }),
        makeSpan({ spanId: 'child-1', traceId: 'trace-dep', parentSpanId: 'parent-1', serviceName: 'db', startTime: new Date('2025-01-15T12:00:00.100Z') }),
        makeSpan({ spanId: 'child-2', traceId: 'trace-dep', parentSpanId: 'parent-1', serviceName: 'cache', startTime: new Date('2025-01-15T12:00:00.200Z') }),
      ]);

    });

    it('returns service dependency graph', async () => {
      const result = await engine.getServiceDependencies(
        'proj-1',
        new Date('2025-01-15T00:00:00Z'),
        new Date('2025-01-16T00:00:00Z'),
      );

      expect(result.edges).toHaveLength(2);

      const dbEdge = result.edges.find(e => e.target === 'db');
      expect(dbEdge).toBeDefined();
      expect(dbEdge!.source).toBe('api');
      expect(dbEdge!.callCount).toBe(1);

      const cacheEdge = result.edges.find(e => e.target === 'cache');
      expect(cacheEdge).toBeDefined();
      expect(cacheEdge!.source).toBe('api');

      expect(result.nodes.length).toBeGreaterThanOrEqual(2);
    });

    it('returns empty when no cross-service calls', async () => {
      await client.command({ query: 'TRUNCATE TABLE IF EXISTS spans' });
      // Spans from same service (no cross-service calls)
      await engine.ingestSpans([
        makeSpan({ spanId: 'p1', traceId: 'trace-same', serviceName: 'api' }),
        makeSpan({ spanId: 'c1', traceId: 'trace-same', parentSpanId: 'p1', serviceName: 'api' }),
      ]);


      const result = await engine.getServiceDependencies('proj-1');
      expect(result.edges).toHaveLength(0);
      expect(result.nodes).toHaveLength(0);
    });
  });

  describe('getServiceHealthStats', () => {
    beforeEach(async () => {
      await client.command({ query: 'TRUNCATE TABLE IF EXISTS spans' });
      const spans = [];
      for (let i = 1; i <= 100; i++) {
        spans.push(
          makeSpan({
            spanId: `health-${i}`,
            traceId: 'trace-health',
            serviceName: 'api',
            startTime: new Date('2025-03-01T10:00:00Z'),
            durationMs: i,
            statusCode: i <= 10 ? 'ERROR' : 'OK',
          }),
        );
      }
      await engine.ingestSpans(spans);
    });

    it('computes a true window p95 from raw spans', async () => {
      const stats = await engine.getServiceHealthStats(
        'proj-1',
        new Date('2025-03-01T00:00:00Z'),
        new Date('2025-03-02T00:00:00Z'),
      );

      const api = stats.find((s) => s.serviceName === 'api');
      expect(api).toBeDefined();
      expect(api!.totalCalls).toBe(100);
      expect(api!.totalErrors).toBe(10);
      expect(api!.avgLatencyMs).toBeGreaterThan(45);
      expect(api!.avgLatencyMs).toBeLessThan(56);
      // True window p95 over durations 1..100 is ~95, not the MAX (=100).
      expect(api!.p95LatencyMs!).toBeGreaterThanOrEqual(90);
      expect(api!.p95LatencyMs!).toBeLessThanOrEqual(100);
    });

    it('returns no rows outside the window', async () => {
      const stats = await engine.getServiceHealthStats(
        'proj-1',
        new Date('2030-01-01T00:00:00Z'),
        new Date('2030-01-02T00:00:00Z'),
      );
      expect(stats).toHaveLength(0);
    });
  });

  describe('deleteSpansByTimeRange', () => {
    beforeEach(async () => {
      await client.command({ query: 'TRUNCATE TABLE IF EXISTS spans' });

      await engine.ingestSpans([
        makeSpan({ spanId: 'old-span', time: new Date('2025-01-10T12:00:00Z'), startTime: new Date('2025-01-10T12:00:00Z') }),
        makeSpan({ spanId: 'new-span', time: new Date('2025-01-15T12:00:00Z'), startTime: new Date('2025-01-15T12:00:00Z') }),
      ]);

    });

    it('issues delete mutation for spans', async () => {
      const result = await engine.deleteSpansByTimeRange({
        projectId: 'proj-1',
        from: new Date('2025-01-01T00:00:00Z'),
        to: new Date('2025-01-12T00:00:00Z'),
      });

      // ClickHouse mutations are async
      expect(result.executionTimeMs).toBeGreaterThanOrEqual(0);

      await new Promise((r) => setTimeout(r, 2000));

      // Verify old span deleted, new span remains
      const remaining = await engine.querySpans({
        projectId: 'proj-1',
        from: new Date('2025-01-01T00:00:00Z'),
        to: new Date('2025-01-20T00:00:00Z'),
      });

      expect(remaining.spans).toHaveLength(1);
      expect(remaining.spans[0].spanId).toBe('new-span');
    });
  });

  describe('retention (daily partitions)', () => {
    const scalar = async (query: string, params: Record<string, unknown> = {}) => {
      const rs = await client.query({ query, query_params: params, format: 'JSONEachRow' });
      const rows = (await rs.json()) as { n: string | number }[];
      return Number(rows[0]?.n ?? 0);
    };
    const mutations = (table: string) =>
      scalar('SELECT count() AS n FROM system.mutations WHERE database = currentDatabase() AND table = {t:String}', { t: table });
    const settle = async () => {
      for (let i = 0; i < 100; i++) {
        if ((await scalar('SELECT count() AS n FROM system.mutations WHERE database = currentDatabase() AND NOT is_done')) === 0) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('mutations did not finish');
    };
    const logCount = () => scalar(`SELECT count() AS n FROM ${TABLE_NAME}`);

    beforeEach(async () => {
      await settle();
      await client.command({ query: 'TRUNCATE TABLE IF EXISTS spans' });
      await truncateTraces(client);
      await engine.ingest([
        makeLog({ time: new Date('2025-01-10T12:00:00Z') }),
        makeLog({ time: new Date('2025-01-11T12:00:00Z') }),
        makeLog({ time: new Date('2025-01-12T12:00:00Z') }),
        makeLog({ time: new Date('2025-01-12T13:00:00Z'), projectId: 'proj-2' }),
      ]);
    });

    it('creates the logs and spans tables partitioned by day', async () => {
      for (const t of [TABLE_NAME, 'spans']) {
        const rs = await client.query({
          query: 'SELECT partition_key AS k FROM system.tables WHERE database = currentDatabase() AND name = {t:String}',
          query_params: { t },
          format: 'JSONEachRow',
        });
        expect(((await rs.json()) as { k: string }[])[0].k).toBe('toYYYYMMDD(time)');
      }
    });

    it('queues one mutation per partition that holds matching rows, scoped to that partition', async () => {
      const before = await mutations(TABLE_NAME);
      await engine.deleteByTimeRange({
        projectId: 'proj-1',
        from: new Date('2025-01-01T00:00:00Z'),
        to: new Date('2025-01-11T00:00:00Z'),
      });
      expect(await mutations(TABLE_NAME)).toBe(before + 1);
      await settle();
      expect(await logCount()).toBe(3);
    });

    it('queues no mutation when nothing matches', async () => {
      const before = await mutations(TABLE_NAME);
      await engine.deleteByTimeRange({
        projectId: 'proj-1',
        from: new Date('2024-01-01T00:00:00Z'),
        to: new Date('2024-02-01T00:00:00Z'),
      });
      expect(await mutations(TABLE_NAME)).toBe(before);
    });

    it('drops whole day partitions older than the cutoff without a mutation', async () => {
      const before = await mutations(TABLE_NAME);
      await engine.dropOlderThan(new Date('2025-01-12T00:00:00Z'));
      expect(await mutations(TABLE_NAME)).toBe(before);
      expect(await logCount()).toBe(2);
    });

    it('deletes trace summaries with their spans and on dropOlderThan', async () => {
      await engine.ingestSpans([makeSpan({ traceId: 't-old' }), makeSpan({ traceId: 't-new', time: new Date('2025-01-20T12:00:00Z') })]);
      await engine.upsertTraces([
        makeTrace({ traceId: 't-old' }),
        makeTrace({ traceId: 't-new', startTime: new Date('2025-01-20T12:00:00Z'), endTime: new Date('2025-01-20T12:00:01Z') }),
        makeTrace({ traceId: 't-other', projectId: 'proj-2' }),
      ]);

      await engine.deleteSpansByTimeRange({
        projectId: 'proj-1',
        from: new Date('2025-01-01T00:00:00Z'),
        to: new Date('2025-01-16T00:00:00Z'),
      });
      await settle();
      expect(await scalar('SELECT count() AS n FROM spans')).toBe(1);
      const left = await client.query({ query: 'SELECT trace_id FROM traces FINAL ORDER BY trace_id', format: 'JSONEachRow' });
      expect(await left.json()).toEqual([{ trace_id: 't-new' }, { trace_id: 't-other' }]);

      await engine.dropOlderThan(new Date('2025-01-16T00:00:00Z'));
      await settle();
      const after = await client.query({ query: 'SELECT trace_id FROM traces FINAL', format: 'JSONEachRow' });
      expect(await after.json()).toEqual([{ trace_id: 't-new' }]);
    });

    it('refuses row deletes while the table is moving to daily partitions', async () => {
      await client.command({ query: `CREATE TABLE ${TABLE_NAME}_repartition_lock (owner String, beat_at DateTime64(3)) ENGINE = MergeTree ORDER BY beat_at` });
      try {
        await expect(
          engine.deleteByTimeRange({ projectId: 'proj-1', from: new Date(0), to: new Date('2100-01-01T00:00:00Z') }),
        ).rejects.toThrow(/paused/);
        // The max-retention drop skips that table instead of failing.
        await engine.dropOlderThan(new Date('2025-01-12T00:00:00Z'));
        expect(await logCount()).toBe(4);
      } finally {
        await client.command({ query: `DROP TABLE IF EXISTS ${TABLE_NAME}_repartition_lock` });
      }
    });
  });
});
