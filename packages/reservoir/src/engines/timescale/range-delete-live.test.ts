// Deletes over compressed chunks on a real TimescaleDB, with the decompression
// limit of the session lowered so that a small seed already goes over it.
//
// Same database as the plan checks (ux16_rts on localhost:5433 unless
// RESERVOIR_TIMESCALE_URL says otherwise), own schema.

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isConformanceRequired, probeConformanceTarget, resolveConformanceTarget, resolveSubject } from '../../conformance/index.js';
import { TimescaleEngine } from './timescale-engine.js';

const DEFAULT_URL = 'postgresql://logtide_test:test_password@localhost:5433/ux16_rts';
const SCHEMA = 'reservoir_ts_range_delete';
const LIMIT = 300;
const ROWS = 2_000;
const BASE = Date.UTC(2026, 0, 6, 8);
const PURGED = 'purged';
const KEPT = 'kept';

async function setup() {
  const env = { ...process.env, RESERVOIR_TIMESCALE_URL: process.env.RESERVOIR_TIMESCALE_URL || DEFAULT_URL };
  const target = resolveConformanceTarget('timescale', env);
  await probeConformanceTarget(target);
  const config = { ...target.config, schema: SCHEMA };
  const client = { host: config.host, port: config.port, database: config.database, user: config.username, password: config.password };
  const pool = new pg.Pool({ ...client, max: 3, options: `-c timescaledb.max_tuples_decompressed_per_dml_transaction=${LIMIT}` });
  pool.on('error', () => undefined);
  await pool.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
  await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  const seeder = new TimescaleEngine(config);
  await seeder.connect();
  await seeder.initialize();
  for (const projectId of [PURGED, KEPT]) {
    const at = (i: number) => new Date(BASE + i * 3_000);
    const rows = Array.from({ length: ROWS }, (_, i) => i);
    await seeder.ingest(rows.map((i) => ({ time: at(i), projectId, service: 'api', level: 'info' as const, message: `m ${i}` })));
    const spans = await seeder.ingestSpans(rows.map((i) => ({
      time: at(i), startTime: at(i), endTime: at(i), durationMs: 0, spanId: `${projectId}-s${i}`, traceId: `${projectId}-${i}`,
      projectId, serviceName: 'api', operationName: 'op',
    })));
    if (spans.failed > 0) throw new Error(`Seeding spans failed: ${JSON.stringify(spans.errors ?? [])}`);
    await seeder.upsertTraces(rows.map((i) => ({
      traceId: `${projectId}-${i}`, projectId, serviceName: 'api', startTime: at(i), endTime: at(i), durationMs: 0, spanCount: 1, error: false,
    })));
  }
  await seeder.disconnect();
  // As the migrations leave the two tables. A table that feeds a continuous
  // aggregate cannot drop whole compressed batches: its deletes decompress.
  for (const [table, segmentby] of [['logs', 'project_id'], ['spans', 'project_id, trace_id']]) {
    await pool.query(`ALTER TABLE ${SCHEMA}.${table} SET (timescaledb.compress, timescaledb.compress_segmentby = '${segmentby}', timescaledb.compress_orderby = 'time DESC')`);
    await pool.query(`CREATE MATERIALIZED VIEW ${SCHEMA}.${table}_hourly WITH (timescaledb.continuous) AS
      SELECT time_bucket('1 hour', time) AS bucket, project_id, COUNT(*) AS n FROM ${SCHEMA}.${table} GROUP BY 1, 2 WITH NO DATA`);
    await pool.query(`CALL refresh_continuous_aggregate('${SCHEMA}.${table}_hourly', NULL, NULL)`);
    await pool.query(`SELECT compress_chunk(c, if_not_compressed => TRUE) FROM show_chunks('${SCHEMA}.${table}') c`);
  }
  return { pool, engine: new TimescaleEngine({ host: '', port: 0, database: '', schema: SCHEMA }, { pool, skipInitialize: true }) };
}

// TimescaleDB 2.29.2 fixed deletes on compressed chunks: the tests that show the
// old behaviour only run on the versions that have it.
async function hasOldDeletes(pool: pg.Pool): Promise<boolean> {
  const { rows } = await pool.query("SELECT extversion FROM pg_extension WHERE extname = 'timescaledb'");
  const [major, minor, patch] = String(rows[0]?.extversion ?? '0').split('.').map(Number);
  return major < 2 || (major === 2 && (minor < 29 || (minor === 29 && (patch || 0) < 2)));
}

describe('deletes over compressed chunks', () => {
  let live: Awaited<ReturnType<typeof setup>> | null = null;
  let pool: pg.Pool;
  let engine: TimescaleEngine;

  beforeAll(async () => {
    live = await resolveSubject('timescale', setup, isConformanceRequired());
    if (live) ({ pool, engine } = live);
  }, 120_000);

  beforeEach(({ skip }) => {
    if (!live) skip();
  });

  afterAll(async () => {
    await live?.pool.end();
  });

  const count = async (table: string, projectId: string) =>
    Number((await pool.query(`SELECT COUNT(*) AS n FROM ${SCHEMA}.${table} WHERE project_id = $1`, [projectId])).rows[0].n);
  const all = { projectId: PURGED, from: new Date(0), to: new Date('2100-01-01T00:00:00Z') };

  it('one statement goes over the limit', async ({ skip }) => {
    if (!(await hasOldDeletes(pool))) return skip();
    // In a transaction rolled back: the rows stay for the next test whatever happens.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await expect(client.query(`DELETE FROM ${SCHEMA}.spans WHERE project_id = $1`, [PURGED])).rejects.toThrow(/decompression limit/);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('deletes every span, log and summary of the project and nothing of another one', async () => {
    expect((await engine.deleteSpansByTimeRange(all)).deleted).toBe(ROWS);
    expect((await engine.deleteByTimeRange(all)).deleted).toBe(ROWS);
    for (const table of ['spans', 'logs', 'traces']) {
      expect(await count(table, PURGED), table).toBe(0);
      expect(await count(table, KEPT), table).toBe(ROWS);
    }
  }, 120_000);
});

describe('deletes over compressed chunks with late rows', () => {
  const LATE_SCHEMA = 'reservoir_ts_late_delete';
  // Metrics want a UUID.
  const project = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const PURGED = project(0);
  const KEPT = project(1);
  const HOURS = 5;
  const PER_HOUR = 300;
  const TABLES = ['logs', 'spans', 'metrics', 'metric_exemplars'] as const;
  const all = { projectId: PURGED, from: new Date(0), to: new Date('2100-01-01T00:00:00Z') };
  let pool: pg.Pool | null = null;
  let engine: TimescaleEngine;

  const at = (i: number, step: number) => new Date(BASE + i * step);
  const write = async (by: TimescaleEngine, prefix: string, n: number) => {
    const step = (HOURS * 3_600_000) / n;
    const rows = Array.from({ length: n }, (_, i) => i);
    // Enough projects for an index to be worth it: one of 12 is purged.
    for (const projectId of Array.from({ length: 12 }, (_, i) => project(i))) {
      await by.ingest(rows.map((i) => ({ time: at(i, step), projectId, service: 'api', level: 'info' as const, message: `m ${i}` })));
      const spans = await by.ingestSpans(rows.map((i) => ({
        time: at(i, step), startTime: at(i, step), endTime: at(i, step), durationMs: 0, spanId: `${prefix}-${projectId}-${i}`, traceId: `${projectId}-${i % 50}`,
        projectId, serviceName: 'api', operationName: 'op',
      })));
      const metrics = await by.ingestMetrics(rows.map((i) => ({
        time: at(i, step), organizationId: '00000000-0000-4000-8000-000000000001', projectId, metricName: 'm', metricType: 'gauge' as const, value: i, serviceName: 'api',
        exemplars: [{ exemplarValue: i }],
      })));
      if (spans.failed + metrics.failed > 0) throw new Error(`Seeding failed: ${JSON.stringify([spans.errors, metrics.errors])}`);
    }
  };
  const count = async (table: string, projectId: string) =>
    Number((await pool!.query(`SELECT COUNT(*) AS n FROM ${LATE_SCHEMA}.${table} WHERE project_id = $1`, [projectId])).rows[0].n);

  beforeAll(async () => {
    const env = { ...process.env, RESERVOIR_TIMESCALE_URL: process.env.RESERVOIR_TIMESCALE_URL || DEFAULT_URL };
    pool = await resolveSubject('timescale', async () => {
      const target = resolveConformanceTarget('timescale', env);
      await probeConformanceTarget(target);
      const { host, port, database, username: user, password } = target.config;
      // The plan of a big table, whatever the planner thinks of this small one.
      return new pg.Pool({ host, port, database, user, password, max: 3, options: '-c enable_seqscan=off -c enable_indexscan=off' });
    }, isConformanceRequired());
  }, 120_000);

  beforeEach(async ({ skip }) => {
    if (!pool) return skip();
    await pool.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
    await pool.query(`DROP SCHEMA IF EXISTS ${LATE_SCHEMA} CASCADE`);
    engine = new TimescaleEngine({ host: '', port: 0, database: '', schema: LATE_SCHEMA }, { pool });
    await engine.initialize();
    await write(engine, 'old', PER_HOUR * HOURS);
    for (const [table, segmentby] of [['logs', 'project_id'], ['spans', 'project_id, trace_id'], ['metrics', 'project_id, metric_name'], ['metric_exemplars', 'project_id']]) {
      await pool.query(`ALTER TABLE ${LATE_SCHEMA}.${table} SET (timescaledb.compress, timescaledb.compress_segmentby = '${segmentby}', timescaledb.compress_orderby = 'time DESC')`);
      // As the migrations: with an aggregate on the table a delete cannot drop whole batches.
      await pool.query(`CREATE MATERIALIZED VIEW ${LATE_SCHEMA}.${table}_hourly WITH (timescaledb.continuous) AS
        SELECT time_bucket('1 hour', time) AS bucket, project_id, COUNT(*) AS n FROM ${LATE_SCHEMA}.${table} GROUP BY 1, 2 WITH NO DATA`);
      await pool.query(`SELECT compress_chunk(c) FROM show_chunks('${LATE_SCHEMA}.${table}') c`);
    }
    await write(engine, 'late', 60);
    for (const table of TABLES) await pool.query(`ANALYZE ${LATE_SCHEMA}.${table}`);
  }, 120_000);

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${LATE_SCHEMA} CASCADE`);
    await pool?.end();
  }, 60_000);

  const total = PER_HOUR * HOURS + 60;

  it('a plain delete leaves the compressed rows behind: why the engine does more', async ({ skip }) => {
    if (!(await hasOldDeletes(pool!))) return skip();
    await pool!.query(`DELETE FROM ${LATE_SCHEMA}.spans WHERE project_id = $1 AND time >= $2 AND time <= $3`, [PURGED, all.from, all.to]);
    expect(await count('spans', PURGED)).toBeGreaterThan(0);
  });

  it.each([
    ['logs', () => engine.deleteByTimeRange(all)],
    ['spans', () => engine.deleteSpansByTimeRange(all)],
    ['metrics', () => engine.deleteMetricsByTimeRange(all)],
    ['metric_exemplars', () => engine.deleteMetricsByTimeRange({ ...all, metricName: 'm' })],
  ] as const)('a purge of %s deletes every row at the first run', async (table, purge) => {
    const { deleted } = await purge();
    expect(await count(table, PURGED)).toBe(0);
    expect(deleted).toBe(total);
    expect(await count(table, KEPT)).toBe(total);
  }, 60_000);

  it('a retention cutoff inside an hour deletes up to it, and again with more late rows', async () => {
    const cutoff = new Date(BASE + 2.5 * 3_600_000);
    const before = { projectId: [PURGED, KEPT], from: new Date(0), to: cutoff };
    for (let i = 0; i < 2; i++) {
      await engine.deleteByTimeRange(before);
      await engine.deleteSpansByTimeRange(before);
      await engine.deleteMetricsByTimeRange(before);
      for (const table of TABLES) {
        const { rows } = await pool!.query(`SELECT COUNT(*)::int AS n FROM ${LATE_SCHEMA}.${table} WHERE project_id = ANY($1) AND time < $2`, [before.projectId, cutoff]);
        expect(rows[0].n, `${table}, run ${i + 1}`).toBe(0);
      }
      if (i === 0) await write(engine, 'later', 40);
    }
  }, 60_000);
});
