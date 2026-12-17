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

  it('one statement goes over the limit', async () => {
    await expect(pool.query(`DELETE FROM ${SCHEMA}.spans WHERE project_id = $1`, [PURGED])).rejects.toThrow(/decompression limit/);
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
