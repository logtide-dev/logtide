// ============================================================================
// What it costs to know the fields of a quiet service, in rows read
// ============================================================================
// A week of logs, nearly all of one busy service, and quiet services that
// wrote a handful of times. Asking for the newest logs of a quiet one makes an
// engine that orders by time go through the logs of the busy one for the whole
// week. getServiceActivity says in which minutes each service wrote, from what
// the engine keeps for that, and the sample is then read from those minutes.
//
// Counted, not timed: rows read (ClickHouse, from its query log), rows and
// index entries visited (TimescaleDB, EXPLAIN ANALYZE), buckets and count rows
// examined (MongoDB, executionStats).
//
//   RESERVOIR_CONFORMANCE_REQUIRED=1 npx vitest run src/engines/service-activity-plans.test.ts

import pg from 'pg';
import { createClient } from '@clickhouse/client';
import { Collection, MongoClient, type Document } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import { CONFORMANCE_NAMESPACE_PATTERN, isConformanceRequired, probeConformanceTarget, resolveConformanceTarget } from '../conformance/targets.js';
import type { EngineType, LogRecord } from '../core/types.js';
import type { StorageEngine } from '../core/storage-engine.js';
import { ClickHouseEngine } from './clickhouse/clickhouse-engine.js';
import { MongoDBEngine } from './mongodb/mongodb-engine.js';
import { TimescaleEngine } from './timescale/timescale-engine.js';

const SCHEMA = 'reservoir_service_activity_plans';
const PROJECT = '00000000-0000-4000-8000-0000000b2b01';
const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;
/** Recent, because the MongoDB counts follow the clock of the server; away from the minutes they leave to the logs. */
const END = Math.floor((Date.now() - 30 * MINUTE) / MINUTE) * MINUTE;
const RANGE = { projectId: PROJECT, from: new Date(END - WEEK), to: new Date(END) };
const QUIET = Array.from({ length: 20 }, (_, i) => `quiet-${String(i).padStart(2, '0')}`);
/** Each quiet service writes this often: 28 logs in the week. */
const QUIET_EVERY = 6 * 60 * MINUTE;
const QUIET_LOGS = WEEK / QUIET_EVERY;
const MINUTES = 10;
const SAMPLE = { service: QUIET[0], sampleSize: 200, depth: 5 };

const quietLogs = (): LogRecord[] =>
  QUIET.flatMap((service, s) =>
    Array.from({ length: QUIET_LOGS }, (_, i) => ({
      time: new Date(END - (i + 1) * QUIET_EVERY + s * 7 * MINUTE + 1_000),
      projectId: PROJECT, service, level: 'info' as const, message: 'tick', metadata: { [`only_${service}`]: i },
    })));

async function reachable(engine: EngineType, skip: (note?: string) => void) {
  const target = resolveConformanceTarget(engine);
  try {
    await probeConformanceTarget(target);
  } catch (err) {
    if (isConformanceRequired()) throw err;
    skip(`${engine} is not reachable`);
  }
  return target;
}

/** The three reads: as before, when it wrote, and the sample of those minutes. */
async function readAll(engine: StorageEngine, measured: <T>(read: () => Promise<T>) => Promise<{ value: T; read: number }>) {
  const before = await measured(() => engine.discoverMetadataKeys({ ...RANGE, ...SAMPLE }));
  const activity = await measured(() => engine.getServiceActivity({ ...RANGE, minutes: MINUTES }));
  expect(activity.value.complete).toBe(true);
  expect(activity.value.services.map((s) => s.service).sort()).toEqual(['busy', ...QUIET]);
  const { minutes } = activity.value.services.find((s) => s.service === SAMPLE.service)!;
  expect(minutes).toHaveLength(MINUTES);
  const sample = await measured(() => engine.discoverMetadataKeys({ ...RANGE, ...SAMPLE, minutes }));
  expect(before.value).toEqual([{ key: `only_${SAMPLE.service}`, occurrences: QUIET_LOGS }]);
  expect(sample.value).toEqual([{ key: `only_${SAMPLE.service}`, occurrences: MINUTES }]);
  return { before: before.read, activity: activity.read, sample: sample.read };
}

const report = (engine: string, total: number, unit: string, r: Awaited<ReturnType<typeof readAll>>) =>
  console.log(`[rows read] ${engine}: ${total} logs. One quiet service before ${r.before} ${unit}; now ${r.sample}, plus ${r.activity} once for all the services`);

describe('a quiet service is not looked for in the whole week', () => {
  it('timescale', async ({ skip }) => {
    const { config } = await reachable('timescale', skip);
    const pool = new pg.Pool({ host: config.host, port: config.port, database: config.database, user: config.username, password: config.password, max: 2 });
    const engine = new TimescaleEngine({ ...config, schema: SCHEMA }, { pool });
    try {
      await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await engine.connect();
      await engine.initialize();
      // The index of migration 004.
      await pool.query(`CREATE INDEX IF NOT EXISTS activity_project_service_time ON ${SCHEMA}.logs (project_id, service, time DESC)`);
      const busy = 200_000;
      await pool.query(
        `INSERT INTO ${SCHEMA}.logs (time, project_id, service, level, message, metadata)
         SELECT to_timestamp($1::bigint / 1000.0) - n * interval '1 millisecond' * $2::float8, $3, 'busy', 'info', 'request', '{"status": 200}'
         FROM generate_series(1, $4::int) n`,
        [END, WEEK / busy, PROJECT, busy],
      );
      await engine.ingest(quietLogs());
      await pool.query(`ANALYZE ${SCHEMA}.logs`);
      const total = busy + QUIET.length * QUIET_LOGS;

      const measured = async <T>(read: () => Promise<T>) => {
        const query = vi.spyOn(pool, 'query');
        const value = await read();
        const calls = query.mock.calls.map((call) => call as unknown as [string, unknown[]]);
        query.mockRestore();
        let visited = 0;
        const walk = (node: Record<string, any>): void => {
          if (node['Relation Name']) visited += (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'];
          for (const child of node.Plans ?? []) walk(child);
        };
        for (const [sql, params] of calls) {
          const { rows } = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
          walk(rows[0]['QUERY PLAN'][0].Plan);
        }
        return { value, read: Math.round(visited) };
      };
      const r = await readAll(engine, measured);
      report('timescale', total, 'rows', r);
      // The index already found a quiet service here; it must stay so.
      expect(r.sample).toBeLessThanOrEqual(QUIET_LOGS * 2);
      // A probe per service and per minute given, a few chunks each.
      expect(r.activity).toBeLessThan((QUIET.length + 1) * (MINUTES + 1) * 10);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await engine.disconnect();
      await pool.end().catch(() => undefined);
    }
  }, 180_000);

  it('clickhouse', async ({ skip }) => {
    const { config } = await reachable('clickhouse', skip);
    const database = `${process.env.RESERVOIR_CH_DATABASE ?? 'ux16_rch'}_activity`;
    expect(database).toMatch(CONFORMANCE_NAMESPACE_PATTERN);
    const url = `http://${config.host}:${config.port}`;
    const login = { username: config.username, password: config.password };
    const admin = createClient({ url, ...login });
    const client = createClient({ url, ...login, database });
    const engine = new ClickHouseEngine({ ...config, database }, { client, traceSummaryFlushMs: 0 });
    try {
      await admin.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
      await engine.connect();
      await engine.initialize();
      // A log every 300 ms: 200 a minute, 24 granules an hour and a half.
      const busy = 2_016_000;
      await client.command({
        query: `INSERT INTO logs (time, project_id, service, level, message, metadata)
                SELECT fromUnixTimestamp64Milli(toInt64(${END} - (number + 1) * ${WEEK / busy})), '${PROJECT}', 'busy', 'info', 'request', '{"status":200}'
                FROM numbers(${busy})`,
      });
      await engine.ingest(quietLogs());
      await client.command({ query: 'OPTIMIZE TABLE logs FINAL' });
      const total = busy + QUIET.length * QUIET_LOGS;

      const measured = async <T>(read: () => Promise<T>) => {
        const spy = vi.spyOn(client, 'query');
        const value = await read();
        const ids = await Promise.all(spy.mock.results.map(async (r) => ((await r.value) as { query_id: string }).query_id));
        spy.mockRestore();
        await admin.command({ query: 'SYSTEM FLUSH LOGS' });
        const rows = await (await admin.query({
          query: `SELECT sum(read_rows) AS n, count() AS q FROM system.query_log WHERE type = 'QueryFinish' AND query_id IN {ids:Array(String)}`,
          query_params: { ids }, format: 'JSONEachRow',
        })).json<{ n: string; q: string }>();
        expect(Number(rows[0].q)).toBe(ids.length);
        return { value, read: Number(rows[0].n) };
      };
      const r = await readAll(engine, measured);
      report('clickhouse', total, 'rows', r);
      expect(r.before).toBeGreaterThan(total * 0.9);
      // One or two granules per minute, the smallest read there is.
      expect(r.sample).toBeLessThanOrEqual(MINUTES * 2 * 8192);
      expect(r.sample).toBeLessThan(r.before / 10);
      // A row per service and minute, whole granules of the projection.
      expect(r.activity).toBeLessThan(WEEK / MINUTE + QUIET.length * QUIET_LOGS + 8 * 8192);
    } finally {
      await engine.disconnect().catch(() => undefined);
      await admin.command({ query: `DROP DATABASE IF EXISTS ${database} SYNC` });
      await client.close().catch(() => undefined);
      await admin.close();
    }
  }, 180_000);

  it('mongodb', async ({ skip }) => {
    const { config } = await reachable('mongodb', skip);
    const database = `${process.env.RESERVOIR_MG_DATABASE ?? 'ux16_rmg'}_activity`;
    expect(database).toMatch(CONFORMANCE_NAMESPACE_PATTERN);
    const mongo = new MongoClient(`mongodb://${config.host}:${config.port}/`);
    const engine = new MongoDBEngine({ ...config, database });
    try {
      await mongo.connect();
      const db = mongo.db(database);
      await db.dropDatabase();
      await engine.connect();
      await engine.initialize();
      const busy = 60_480;
      const logs: LogRecord[] = Array.from({ length: busy }, (_, i) => ({
        time: new Date(END - (i + 1) * (WEEK / busy)), projectId: PROJECT, service: 'busy', level: 'info', message: 'request', metadata: { status: 200 },
      }));
      logs.push(...quietLogs());
      logs.sort((a, b) => a.time.getTime() - b.time.getTime());

      // Without the counts it says so, and still reads only the newest hours.
      for (let i = 0; i < logs.length; i += 5_000) await engine.ingest(logs.slice(i, i + 5_000));
      const early = await engine.getServiceActivity({ ...RANGE, minutes: MINUTES });
      expect(early.complete).toBe(false);
      for (let i = 0; i < 30; i++) {
        await engine.refreshLogVolume();
        if ((await engine.getServiceActivity(RANGE)).complete) break;
      }

      const measured = async <T>(read: () => Promise<T>) => {
        const spy = vi.spyOn(Collection.prototype, 'aggregate');
        const value = await read();
        const sent = spy.mock.calls.map((call, i) => ({
          pipeline: call[0] as Document[], collection: (spy.mock.contexts[i] as Collection).collectionName,
        }));
        spy.mockRestore();
        let examined = 0;
        for (const { pipeline, collection } of sent) {
          const explain = JSON.stringify(await db.collection(collection).aggregate(pipeline, { allowDiskUse: true }).explain('executionStats'));
          expect(explain, collection).not.toContain('COLLSCAN');
          // Index entries too: the counts are answered by the index alone.
          for (const [, keys, docs] of explain.matchAll(/"totalKeysExamined":(\d+),"totalDocsExamined":(\d+)/g)) {
            examined += Math.max(Number(keys), Number(docs));
          }
        }
        return { value, read: examined };
      };
      const buckets = await db.collection('system.buckets.logs').countDocuments();
      const r = await readAll(engine, measured);
      report(`mongodb (${buckets} buckets)`, logs.length, 'buckets', r);
      // A bucket holds an hour of every service of the project.
      expect(r.sample).toBeGreaterThan(0);
      expect(r.sample).toBeLessThanOrEqual(MINUTES * 2);
      expect(r.sample).toBeLessThan(r.before / 4);
      expect(r.activity).toBeGreaterThan(0);
      // Rows of counts, not of logs: one per service and minute.
      expect(r.activity).toBeLessThanOrEqual(WEEK / MINUTE + QUIET.length * QUIET_LOGS + 100);
    } finally {
      await engine.disconnect().catch(() => undefined);
      await mongo.db(database).dropDatabase();
      await mongo.close();
    }
  }, 240_000);
});
