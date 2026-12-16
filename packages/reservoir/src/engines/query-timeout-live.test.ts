// A real time limit on every engine: the span analytics helpers must reject
// with QueryTimeoutError when the server stops a query, and on ClickHouse also
// when the HTTP client gives up before the server answers. Skipped when the
// engine is not running, unless RESERVOIR_CONFORMANCE_REQUIRED is set.

import { createClient } from '@clickhouse/client';
import { MongoClient } from 'mongodb';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { isConformanceRequired, probeConformanceTarget, resolveConformanceTarget } from '../conformance/targets.js';
import { QueryTimeoutError } from '../core/errors.js';
import type { EngineType, StorageConfig } from '../core/types.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { MongoDBEngine } from './mongodb/mongodb-engine.js';
import { TimescaleEngine } from './timescale/timescale-engine.js';

/** Minutes of work on one thread, stopped at the limit. */
const CLICKHOUSE_SCAN = 'SELECT sum(cityHash64(number, toString(number))) AS s FROM numbers(100000000000)';

async function target(engine: EngineType, skip: () => void): Promise<StorageConfig> {
  const resolved = resolveConformanceTarget(engine);
  try {
    await probeConformanceTarget(resolved);
  } catch (err) {
    if (isConformanceRequired()) throw err;
    skip();
  }
  return resolved.config;
}

async function timeoutOf(run: () => Promise<unknown>): Promise<{ err: unknown; ms: number }> {
  const start = Date.now();
  const err = await run().then(() => new Error('the query finished'), (e: unknown) => e);
  return { err, ms: Date.now() - start };
}

function expectTimeout({ err, ms }: { err: unknown; ms: number }, limitMs: number, withinMs: number): void {
  expect(err).toBeInstanceOf(QueryTimeoutError);
  expect((err as QueryTimeoutError).timeoutMs).toBe(limitMs);
  expect(ms).toBeLessThan(withinMs);
}

const SCOPE = { projectId: 'p', from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-01-02T00:00:00Z') };
const LIVE_NAMESPACE = 'logtide_query_timeout_live';

/** The span list and the operation stats both stop at the limit. */
async function expectSpanReadsTimeOut(engine: TimescaleEngine | ClickHouseEngine | MongoDBEngine, limitMs: number): Promise<void> {
  expectTimeout(await timeoutOf(() => engine.querySpans({ ...SCOPE, limit: 50 })), limitMs, 10_000);
  expectTimeout(await timeoutOf(() => engine.getOperationStats({ ...SCOPE, kinds: 'all' })), limitMs, 10_000);
}

/** The trace list, facets and volume all stop at the limit. */
async function expectTraceReadsTimeOut(engine: TimescaleEngine | ClickHouseEngine | MongoDBEngine, limitMs: number): Promise<void> {
  expectTimeout(await timeoutOf(() => engine.queryTraces({ ...SCOPE, limit: 50 })), limitMs, 10_000);
  // With an operation the traces are found through their spans.
  expectTimeout(await timeoutOf(() => engine.queryTraces({ ...SCOPE, operation: 'o', limit: 50 })), limitMs, 10_000);
  expectTimeout(await timeoutOf(() => engine.getTraceFacets(SCOPE)), limitMs, 10_000);
  expectTimeout(await timeoutOf(() => engine.getTraceVolume({ ...SCOPE, bucketSeconds: 3600 })), limitMs, 10_000);
}

// `spans` and `traces` are views that take minutes to read, in a namespace of their own.
describe('the span and trace lists, the operation stats, trace facets and volume stop at the limit', () => {
  it('timescale', async ({ skip }) => {
    const config = { ...(await target('timescale', skip)), schema: LIVE_NAMESPACE };
    const admin = new pg.Client({ host: config.host, port: config.port, database: config.database, user: config.username, password: config.password });
    await admin.connect();
    const engine = new TimescaleEngine({ ...config, poolSize: 1 }, { skipInitialize: true, analyticsTimeoutMs: 300 });
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${LIVE_NAMESPACE} CASCADE`);
      await admin.query(`CREATE SCHEMA ${LIVE_NAMESPACE}`);
      await admin.query(
        `CREATE VIEW ${LIVE_NAMESPACE}.spans AS SELECT '2026-01-01T10:00:00Z'::timestamptz AS time, 'p'::text AS project_id, 's'::text AS span_id,
           't'::text AS trace_id, 'a'::text AS service_name, 'o'::text AS operation_name, '2026-01-01T10:00:00Z'::timestamptz AS start_time,
           1 AS duration_ms, 'SERVER'::text AS kind, 'OK'::text AS status_code, NULL::float8 AS sample_weight FROM pg_sleep(60)`,
      );
      await admin.query(
        `CREATE VIEW ${LIVE_NAMESPACE}.traces AS SELECT 'p'::text AS project_id, 't'::text AS trace_id, 'a'::text AS service_name,
           'a'::text AS root_service_name, 'o'::text AS root_operation_name, '2026-01-01T10:00:00Z'::timestamptz AS start_time,
           1 AS duration_ms, 1 AS span_count, false AS error FROM pg_sleep(60)`,
      );
      await engine.connect();
      await expectSpanReadsTimeOut(engine, 300);
      await expectTraceReadsTimeOut(engine, 300);
    } finally {
      await engine.disconnect();
      await admin.query(`DROP SCHEMA IF EXISTS ${LIVE_NAMESPACE} CASCADE`);
      await admin.end();
    }
  }, 40_000);

  it('clickhouse', async ({ skip }) => {
    const config = await target('clickhouse', skip);
    const admin = createClient({ url: `http://${config.host}:${config.port}`, username: config.username, password: config.password });
    const engine = new ClickHouseEngine({ ...config, database: LIVE_NAMESPACE }, { skipInitialize: true, analyticsTimeoutMs: 1000 });
    try {
      await admin.command({ query: `DROP DATABASE IF EXISTS ${LIVE_NAMESPACE}` });
      await admin.command({ query: `CREATE DATABASE ${LIVE_NAMESPACE}` });
      await admin.command({
        query: `CREATE VIEW ${LIVE_NAMESPACE}.spans AS SELECT fromUnixTimestamp64Milli(toInt64(1767261600000 + number % 1000)) AS time, 'p' AS project_id,
          toString(cityHash64(number)) AS span_id, 't' AS trace_id, 'a' AS service_name, 'o' AS operation_name, time AS start_time,
          toUInt32(number % 500) AS duration_ms, 'SERVER' AS kind, 'OK' AS status_code, toFloat64(1) AS sample_weight FROM numbers(100000000000)`,
      });
      await admin.command({
        query: `CREATE VIEW ${LIVE_NAMESPACE}.traces AS SELECT 'p' AS project_id, toString(cityHash64(number)) AS trace_id, 'a' AS service_name,
          'a' AS root_service_name, 'o' AS root_operation_name, fromUnixTimestamp64Milli(toInt64(1767261600000 + number % 1000)) AS start_time,
          toUInt32(number % 500) AS duration_ms, 1 AS span_count, toUInt8(0) AS error FROM numbers(100000000000)`,
      });
      await engine.connect();
      await expectSpanReadsTimeOut(engine, 1000);
      await expectTraceReadsTimeOut(engine, 1000);
    } finally {
      await engine.disconnect();
      await admin.command({ query: `DROP DATABASE IF EXISTS ${LIVE_NAMESPACE}` });
      await admin.close();
    }
  }, 40_000);

  it('mongodb', async ({ skip }) => {
    const config = await target('mongodb', skip);
    const auth = config.username ? `${encodeURIComponent(config.username)}:${encodeURIComponent(config.password)}@` : '';
    const admin = new MongoClient(`mongodb://${auth}${config.host}:${config.port}`);
    const engine = new MongoDBEngine({ ...config, database: LIVE_NAMESPACE }, { skipInitialize: true, analyticsTimeoutMs: 300 });
    try {
      await admin.connect();
      const db = admin.db(LIVE_NAMESPACE);
      await db.dropDatabase();
      const numbers = { $range: [0, 100_000] };
      const time = new Date('2026-01-01T10:00:00Z');
      await db.collection('one').insertOne({
        time, start_time: time, project_id: 'p', trace_id: 't', service_name: 'a', operation_name: 'o', kind: 'SERVER', status_code: 'OK', duration_ms: 1,
      });
      const many = [{ $set: { a: numbers } }, { $unwind: '$a' }, { $set: { b: numbers } }, { $unwind: '$b' }];
      await db.createCollection('spans', { viewOn: 'one', pipeline: [...many, { $set: { span_id: { $toString: '$b' } } }] });
      await db.createCollection('traces', {
        viewOn: 'one',
        pipeline: [...many, { $set: { trace_id: { $toString: '$b' }, root_service_name: 'a', root_operation_name: 'o', error: false, span_count: 1 } }],
      });
      await engine.connect();
      await expectSpanReadsTimeOut(engine, 300);
      await expectTraceReadsTimeOut(engine, 300);
    } finally {
      await engine.disconnect();
      await admin.db(LIVE_NAMESPACE).dropDatabase();
      await admin.close();
    }
  }, 40_000);
});

describe('real query timeouts', () => {
  it('timescale: a limit of 0 lifts the statement_timeout of the pool', async ({ skip }) => {
    const config = await target('timescale', skip);
    const pool = new pg.Pool({
      host: config.host, port: config.port, database: config.database, user: config.username, password: config.password, max: 1, statement_timeout: 200,
    });
    const engine = new TimescaleEngine(config, { pool, skipInitialize: true, analyticsTimeoutMs: 0 });
    await engine.connect();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((await (engine as any).runTimed('SELECT 1 AS ok FROM pg_sleep(0.6)', [])).rows).toEqual([{ ok: 1 }]);
      // Only inside the transaction: the pool keeps its own limit.
      expect((await pool.query('SHOW statement_timeout')).rows).toEqual([{ statement_timeout: '200ms' }]);
    } finally {
      await engine.disconnect();
      await pool.end();
    }
  }, 30_000);

  it('timescale: statement_timeout, and the pooled client is usable again', async ({ skip }) => {
    const config = await target('timescale', skip);
    const engine = new TimescaleEngine({ ...config, poolSize: 1 }, { skipInitialize: true, analyticsTimeoutMs: 200 });
    await engine.connect();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const timed = (sql: string) => (engine as any).runTimed(sql, []);
      expectTimeout(await timeoutOf(() => timed('SELECT pg_sleep(20)')), 200, 10_000);
      expect((await timed('SELECT 1 AS ok')).rows).toEqual([{ ok: 1 }]);
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  it.each([
    ['the client timeout is far above the limit', 60_000, 1000],
    ['both are equal, as with the defaults', 1000, 1000],
    ['the client timeout is below the limit', 500, 2000],
  ])('clickhouse: max_execution_time when %s', async (_label, connectionTimeoutMs, analyticsTimeoutMs) => {
    const resolved = resolveConformanceTarget('clickhouse');
    const engine = new ClickHouseEngine({ ...resolved.config, database: 'default', connectionTimeoutMs }, { skipInitialize: true, analyticsTimeoutMs });
    let available = true;
    await probeConformanceTarget(resolved).catch((err) => {
      if (isConformanceRequired()) throw err;
      available = false;
    });
    if (!available) return;
    await engine.connect();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await timeoutOf(() => (engine as any).runNativeTimed({ query: CLICKHOUSE_SCAN, parameters: [{}] }, 'timeout-test'));
      expectTimeout(result, analyticsTimeoutMs, 15_000);
      // The server stopped the query: the client did not give up first.
      expect((result.err as Error).cause).toMatchObject({ type: 'TIMEOUT_EXCEEDED' });
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  it.each([
    ['the client timeout is below the limit', 500, 2000],
    ['both are equal, as with the defaults', 1000, 1000],
  ])('clickhouse log analytics reads: the server stops them when %s', async (_label, connectionTimeoutMs, analyticsTimeoutMs) => {
    const resolved = resolveConformanceTarget('clickhouse');
    const engine = new ClickHouseEngine({ ...resolved.config, database: 'default', connectionTimeoutMs }, { skipInitialize: true, analyticsTimeoutMs });
    let available = true;
    await probeConformanceTarget(resolved).catch((err) => {
      if (isConformanceRequired()) throw err;
      available = false;
    });
    if (!available) return;
    await engine.connect();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await timeoutOf(() => (engine as any).runAnalyticsRows({ query: CLICKHOUSE_SCAN, parameters: [{}] }, 'timeout-test'));
      expect(result.ms).toBeLessThan(15_000);
      // The server's own timeout (which the backend maps to 503), not the HTTP client's.
      expect(result.err).toMatchObject({ type: 'TIMEOUT_EXCEEDED' });
    } finally {
      await engine.disconnect();
    }
  }, 30_000);

  it('mongodb: maxTimeMS', async ({ skip }) => {
    const config = await target('mongodb', skip);
    const engine = new MongoDBEngine({ ...config, database: 'admin' }, { skipInitialize: true, analyticsTimeoutMs: 200 });
    await engine.connect();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internals = engine as any;
      const numbers = { $range: [0, 100_000] };
      const pipeline = [
        { $documents: [{ a: numbers }] },
        { $unwind: '$a' },
        { $set: { b: numbers } },
        { $unwind: '$b' },
        { $group: { _id: null, n: { $sum: 1 } } },
      ];
      expectTimeout(
        await timeoutOf(() => internals.runTimed(() => internals.getDb().aggregate(pipeline, internals.timedOpts()).toArray())), 200, 10_000,
      );
    } finally {
      await engine.disconnect();
    }
  }, 30_000);
});
