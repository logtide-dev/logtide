// The hourly span totals on a real TimescaleDB: what a crash, a late span, a
// delete or a second process may leave behind. That the numbers of every read
// are those of the spans is the conformance suite (span totals).
//
// Same database as the plan checks (ux16_rts on localhost:5433 unless
// RESERVOIR_TIMESCALE_URL says otherwise), own schema.

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isConformanceRequired, probeConformanceTarget, resolveConformanceTarget, resolveSubject } from '../../conformance/index.js';
import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { durationQuantum } from '../../core/duration-quantum.js';
import type { SpanRecord } from '../../core/types.js';
import { buildHoursSql, checkHourSql, lockSpanTotalsSql, markedSpanDeleteSql, missingHoursSql, NEGATED_LATENCY_BOUNDS } from './span-totals.js';
import { TimescaleEngine } from './timescale-engine.js';

const DEFAULT_URL = 'postgresql://logtide_test:test_password@localhost:5433/ux16_rts';
const SCHEMA = 'reservoir_ts_span_totals';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Start of a day three days ago: every hour of it is over, whenever the tests run. */
const BASE = Math.floor(Date.now() / DAY) * DAY - 3 * DAY;
const HOURS = 24;
const PER_HOUR = 6;
const at = (hours: number, ms = 0) => new Date(BASE + hours * HOUR + ms);
const A = 'project-a';
const B = 'project-b';
const ALL = { from: at(0), to: at(HOURS) };

let serial = 0;
function span(projectId: string, time: Date, extra: Partial<SpanRecord> = {}): SpanRecord {
  const id = `s${serial++}`;
  const durationMs = extra.durationMs ?? 100;
  return {
    time, startTime: time, endTime: new Date(time.getTime() + durationMs), durationMs, spanId: id, traceId: `t-${id}`,
    projectId, serviceName: 'api', operationName: 'op', kind: 'SERVER', ...extra,
  };
}

async function setup() {
  const env = { ...process.env, RESERVOIR_TIMESCALE_URL: process.env.RESERVOIR_TIMESCALE_URL || DEFAULT_URL };
  const target = resolveConformanceTarget('timescale', env);
  await probeConformanceTarget(target);
  const config = { ...target.config, schema: SCHEMA };
  const pool = new pg.Pool({ host: config.host, port: config.port, database: config.database, user: config.username, password: config.password, max: 6 });
  pool.on('error', () => undefined);
  await pool.query('CREATE EXTENSION IF NOT EXISTS timescaledb');
  return { pool, config };
}

describe('hourly span totals', () => {
  let live: Awaited<ReturnType<typeof setup>> | null = null;
  let pool: pg.Pool;
  let engine: TimescaleEngine;
  /** The same database, without the totals. */
  let spansOnly: TimescaleEngine;

  beforeAll(async () => {
    live = await resolveSubject('timescale', setup, isConformanceRequired());
    if (live) pool = live.pool;
  }, 120_000);

  beforeEach(async ({ skip }) => {
    if (!live) return skip();
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    const config = { host: '', port: 0, database: '', schema: SCHEMA };
    engine = new TimescaleEngine(config, { pool });
    spansOnly = new TimescaleEngine(config, { pool, skipInitialize: true, spanTotals: false });
    await engine.initialize();
    await pool.query(`SELECT set_chunk_time_interval('${SCHEMA}.spans', INTERVAL '1 day')`);
    const spans = [A, B].flatMap((p) =>
      Array.from({ length: HOURS * PER_HOUR }, (_, i) => span(p, at(0, i * (HOUR / PER_HOUR)), { durationMs: 10 + i, serviceName: i % 2 ? 'api' : 'web' })));
    await ingest(spans);
  }, 60_000);

  /** Connections with a transaction of their own, rolled back after a test that failed before its end. */
  const open: pg.PoolClient[] = [];
  const connect = async () => {
    const client = await pool.connect();
    open.push(client);
    await client.query('BEGIN');
    return client;
  };
  afterEach(async () => {
    for (const client of open.splice(0)) {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  afterAll(async () => {
    await live?.pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await live?.pool.end();
  });

  const ingest = async (spans: SpanRecord[]) => {
    const result = await engine.ingestSpans(spans);
    if (result.failed > 0) throw new Error(`Seeding spans failed: ${JSON.stringify(result.errors ?? [])}`);
  };
  const refresh = async (by = engine) => {
    for (let i = 0; i < 200; i++) if (await by.refreshSpanTotals()) return;
    throw new Error('The span totals are never finished');
  };
  const count = async (table: string, where = 'TRUE') => Number((await pool.query(`SELECT COUNT(*) AS n FROM ${SCHEMA}.${table} WHERE ${where}`)).rows[0].n);
  const stored = async (by: TimescaleEngine, projectId: string, range = ALL) => {
    const r = await by.aggregateSpans({ projectId, ...range });
    return { stored: r.groups[0]?.stored ?? 0, sumMs: r.groups[0]?.sumMs ?? 0, percentiles: r.percentiles };
  };
  /** Both projects read right, whatever the totals hold; returns whether A was read from them. */
  const check = async (): Promise<boolean> => {
    let used = false;
    for (const p of [A, B]) {
      const [got, want] = [await stored(engine, p), await stored(spansOnly, p)];
      expect([got.stored, got.sumMs], p).toEqual([want.stored, want.sumMs]);
      expect(want.percentiles).toBe('exact');
      if (p === A) used = got.percentiles === 'approximate';
    }
    return used;
  };
  /** Hours of A that a read would not take from the totals. */
  const changed = async (project = A) =>
    (await pool.query(`SELECT DISTINCT hour FROM ${SCHEMA}.span_totals_changes WHERE project_id = $1 ORDER BY 1`, [project])).rows.map((r) => (r.hour.getTime() - BASE) / HOUR);

  it('cuts durations as the other engines do, at every power of two', async () => {
    const durations = [0, 1, 63, 64, 65, 127, 128, 2 ** 31 - 1];
    for (let i = 6; i < 31; i++) durations.push(2 ** i - 1, 2 ** i, 2 ** i + 1, Math.floor(2 ** i * 1.37));
    for (const b of LATENCY_HISTOGRAM_BOUNDS_MS) durations.push(b, b + 1);
    await ingest(durations.map((durationMs, i) => span('q', at(2, i), { durationMs, endTime: at(3), operationName: `d${i}` })));
    await refresh();
    const { rows } = await pool.query(`SELECT operation_name, lb, qs, ns FROM ${SCHEMA}.span_totals WHERE project_id = 'q' AND operation_name IS NOT NULL`);
    expect(rows).toHaveLength(durations.length);
    for (const r of rows) {
      const d = durations[Number(r.operation_name.slice(1))];
      expect([r.qs, r.ns, r.lb], `${d} ms`).toEqual([[durationQuantum(d)], [1], LATENCY_HISTOGRAM_BOUNDS_MS.filter((b) => b < d).length]);
    }
  });

  it('reads the spans until an hour is built, newest first, and leaves alone the hours that are not over', async () => {
    expect(await check()).toBe(false);
    await ingest([span(A, new Date()), span(A, new Date(Date.now() + 2 * HOUR))]);
    const newest = (await pool.query(missingHoursSql(SCHEMA), [SCHEMA, 500])).rows.map((r) => r.hour.getTime());
    expect(newest).toEqual([...newest].sort((a, b) => b - a));
    expect(newest[0]).toBeLessThanOrEqual(Date.now() - HOUR);
    await refresh();
    expect(await check()).toBe(true);
    const { rows } = await pool.query(`SELECT MAX(hour) AS last FROM ${SCHEMA}.span_totals_hours`);
    expect(rows[0].last.getTime()).toBe(newest[0]);
  });

  it('waits for a span insert that is still running', async () => {
    const late = missingHoursSql(SCHEMA).replace("- INTERVAL '5 minutes'", "- INTERVAL '10 days'");
    expect((await pool.query(late, [SCHEMA, 1])).rows).toHaveLength(1);
    const writer = await connect();
    await writer.query(`DELETE FROM ${SCHEMA}.spans WHERE FALSE`);
    expect((await pool.query(late, [SCHEMA, 1])).rows).toHaveLength(0);
  });

  it('a build that dies leaves nothing, and the next one goes on', async () => {
    const client = await connect();
    await client.query(lockSpanTotalsSql(SCHEMA));
    await client.query(buildHoursSql(SCHEMA, false), [at(5), at(9), [...NEGATED_LATENCY_BOUNDS]]);
    // Another process finds the lock taken and has nothing to do.
    expect(await engine.refreshSpanTotals()).toBe(true);
    await client.query('ROLLBACK');
    expect(await count('span_totals')).toBe(0);
    expect(await check()).toBe(false);
    await refresh();
    expect(await check()).toBe(true);
  });

  it('several processes build each hour once', async () => {
    const others = Array.from({ length: 4 }, () => new TimescaleEngine({ host: '', port: 0, database: '', schema: SCHEMA }, { pool, skipInitialize: true }));
    await Promise.all(others.map((e) => e.refreshSpanTotals()));
    await refresh();
    expect(await check()).toBe(true);
    // Once by operation, and once for all operations together.
    for (const not of ['', 'NOT ']) {
      expect((await pool.query(`SELECT SUM(n)::int AS n FROM ${SCHEMA}.span_totals WHERE operation_name IS ${not}NULL`)).rows[0].n).toBe(2 * HOURS * PER_HOUR);
    }
  });

  it('a late span is read from the spans at once and from the totals after the next refresh', async () => {
    await refresh();
    await ingest([span(A, at(4, 5)), span(A, at(4, 6)), span(A, at(9)), span(A, new Date())]);
    expect(await changed()).toEqual([4, 9]);
    expect(await count('span_totals_changes')).toBe(2);
    expect(await check()).toBe(true);
    await refresh();
    expect(await count('span_totals_changes')).toBe(0);
    expect(await check()).toBe(true);
    expect((await pool.query(`SELECT SUM(n)::int AS n FROM ${SCHEMA}.span_totals WHERE hour = $1 AND project_id = $2 AND operation_name IS NULL`, [at(4), A])).rows[0].n).toBe(PER_HOUR + 2);
  });

  it.each([['first', false], ['second', true]])('a late span committed during the %s build of its hour is not lost', async (_, built) => {
    if (built) {
      await refresh();
      await ingest([span(A, at(4, 1))]);
    }
    // The insert of the engine, left uncommitted while the hour is built.
    const writer = await connect();
    const inTransaction = new TimescaleEngine({ host: '', port: 0, database: '', schema: SCHEMA }, { pool: writer as unknown as pg.Pool, skipInitialize: true });
    expect((await inTransaction.ingestSpans([span(A, at(4, 7))])).failed).toBe(0);
    await refresh();
    expect(await check()).toBe(true);
    await writer.query('COMMIT');
    expect(await changed()).toEqual([4]);
    await check();
    await refresh();
    expect(await changed()).toEqual([]);
    await check();
  });

  it('a delete committed during the build of its hour is not undone', async () => {
    const writer = await connect();
    await writer.query(markedSpanDeleteSql(SCHEMA, `DELETE FROM ${SCHEMA}.spans WHERE project_id = $1 AND time >= $2 AND time <= $3`), [A, at(4), at(6)]);
    await refresh();
    await writer.query('COMMIT');
    // As after a crash between the delete and the removal of the totals.
    expect(await changed()).toEqual([4, 5, 6]);
    expect(await check()).toBe(true);
    await refresh();
    expect(await check()).toBe(true);
    expect(await count('span_totals', `project_id = '${A}' AND hour < '${at(6).toISOString()}' AND hour >= '${at(4).toISOString()}'`)).toBe(0);
  });

  it('a purge leaves no rows of the project, even with a build under way, and a refresh brings none back', async () => {
    await refresh();
    await ingest([span(A, at(3, 1))]);
    const builder = await connect();
    await builder.query(lockSpanTotalsSql(SCHEMA));
    await builder.query(buildHoursSql(SCHEMA, true), [at(3), at(4), [...NEGATED_LATENCY_BOUNDS], A]);
    const purge = engine.deleteSpansByTimeRange({ projectId: A, from: new Date(0), to: new Date('2100-01-01T00:00:00Z') });
    await expect.poll(() => count('spans', `project_id = '${A}'`)).toBe(0);
    await builder.query('COMMIT');
    expect((await purge).deleted).toBe(HOURS * PER_HOUR + 1);
    for (let i = 0; i < 2; i++) {
      expect(await count('span_totals', `project_id = '${A}'`)).toBe(0);
      expect((await stored(engine, A)).stored).toBe(0);
      await check();
      await refresh();
    }
    expect(await count('span_totals_changes')).toBe(0);
    expect((await stored(engine, B)).percentiles).toBe('approximate');
  });

  it('a delete of one service through the middle of an hour keeps the others', async () => {
    await refresh();
    await engine.deleteSpansByTimeRange({ projectId: A, serviceName: 'web', from: at(2), to: at(5, HOUR / 2) });
    expect(await check()).toBe(true);
    await refresh();
    expect(await check()).toBe(true);
    const services = async (by: TimescaleEngine) =>
      (await by.aggregateSpans({ projectId: A, ...ALL, groupBy: [{ field: 'service' }] })).groups.map((g) => [g.values[0], g.stored]);
    expect(await services(engine)).toEqual(await services(spansOnly));
  });

  it('dropped chunks take their totals with them, dropped by the engine or by a policy', async () => {
    await ingest([span(A, at(-DAY / HOUR * 2)), span(A, at(-DAY / HOUR)), span(B, at(30))]);
    await refresh();
    const wide = { from: at(-50), to: at(40) };
    expect((await stored(engine, A, wide)).stored).toBe(HOURS * PER_HOUR + 2);
    // Straight to the chunks, as a retention policy does: gone with the next refresh.
    await pool.query(`SELECT drop_chunks('${SCHEMA}.spans', older_than => $1::timestamptz)`, [at(-DAY / HOUR)]);
    await refresh();
    expect((await stored(engine, A, wide)).stored).toBe(HOURS * PER_HOUR + 1);
    await engine.dropOlderThan(at(HOURS));
    for (const p of [A, B]) expect((await stored(engine, p, wide)).stored).toBe(p === A ? 0 : 1);
    expect(await count('span_totals', `hour < '${at(HOURS).toISOString()}'`)).toBe(0);
    expect(await count('span_totals_hours', `hour < '${at(HOURS).toISOString()}'`)).toBe(0);
    await refresh();
    expect((await stored(engine, B, wide)).stored).toBe(1);
    // A span that arrives for a dropped day makes a new chunk, and is counted.
    await ingest([span(A, at(1))]);
    await check();
    await refresh();
    expect(await check()).toBe(true);
  });

  it('builds, rebuilds and deletes over compressed chunks', async () => {
    await pool.query(`ALTER TABLE ${SCHEMA}.spans SET (timescaledb.compress, timescaledb.compress_segmentby = 'project_id, trace_id', timescaledb.compress_orderby = 'time DESC')`);
    const compress = () => pool.query(`SELECT compress_chunk(c) FROM show_chunks('${SCHEMA}.spans') c`);
    await compress();
    await refresh();
    expect(await check()).toBe(true);
    await ingest([span(A, at(7, 3))]);
    await compress();
    expect(await check()).toBe(true);
    await refresh();
    await engine.deleteSpansByTimeRange({ projectId: A, from: new Date(0), to: at(10, 1) });
    expect(await check()).toBe(true);
    await refresh();
    expect(await check()).toBe(true);
  });

  it('finds what a version without the totals wrote and deleted, within a day', async () => {
    await refresh();
    const older = (sql: string) => pool.query(sql.replaceAll('spans', `${SCHEMA}.spans`));
    const columns = 'time, span_id, trace_id, project_id, service_name, operation_name, start_time, end_time, duration_ms';
    await older(`INSERT INTO spans (${columns}) VALUES ('${at(3).toISOString()}', 'old', 'old', '${A}', 'api', 'op', '${at(3).toISOString()}', '${at(3).toISOString()}', 7)`);
    await older(`DELETE FROM spans WHERE project_id = '${B}' AND time < '${at(2).toISOString()}'`);
    // The same number of spans, of another duration.
    await older(`UPDATE spans SET duration_ms = duration_ms + 1 WHERE project_id = '${A}' AND time = '${at(8).toISOString()}'`);
    await refresh();
    expect((await stored(engine, A)).stored).not.toBe((await stored(spansOnly, A)).stored);
    const built = await count('span_totals_hours');
    await pool.query(`UPDATE ${SCHEMA}.span_totals_hours SET checked_at = NOW() - INTERVAL '1 day'`);
    for (let i = 0; i < built; i++) await engine.refreshSpanTotals();
    expect(await count('span_totals_hours', "checked_at < NOW() - INTERVAL '1 hour'")).toBe(0);
    expect(await check()).toBe(true);
    expect(await changed()).toEqual([]);
  }, 60_000);

  it('the check finds nothing in hours that are right, with sample weights and changes under way', async () => {
    await ingest(Array.from({ length: 50 }, (_, i) => span(A, at(6, i), { durationMs: i * 13, sampleWeight: 10 / 3 })));
    await refresh();
    await ingest([span(A, at(6, 99))]);
    await pool.query(`UPDATE ${SCHEMA}.span_totals_hours SET checked_at = NOW() - INTERVAL '1 day'`);
    await pool.query(`DELETE FROM ${SCHEMA}.span_totals_hours WHERE hour >= '${at(HOURS).toISOString()}'`);
    await refresh();
    for (let h = 0; h < HOURS; h++) await pool.query(checkHourSql(SCHEMA), [at(h), at(h + 1)]);
    expect(await count('span_totals_changes')).toBe(0);
  });

  it('an hour that cannot be built in time is left to the spans and holds up nothing', async () => {
    await ingest([span(A, at(-30))]);
    const { rows } = await pool.query(`SELECT chunk_schema || '.' || chunk_name AS chunk FROM timescaledb_information.chunks
      WHERE hypertable_schema = $1 AND hypertable_name = 'spans' AND range_start = $2`, [SCHEMA, at(0)]);
    const blocker = await connect();
    await blocker.query(`LOCK TABLE ${rows[0].chunk} IN ACCESS EXCLUSIVE MODE`);
    (engine as unknown as { spanTotalsPieceTimeoutMs: number }).spanTotalsPieceTimeoutMs = 100;
    await refresh();
    const built = (await pool.query(`SELECT hour FROM ${SCHEMA}.span_totals_hours`)).rows.map((r) => r.hour.getTime());
    expect(built).toContain(at(-30).getTime());
    expect(built.filter((h) => h >= at(0).getTime() && h < at(HOURS).getTime())).toEqual([]);
    await blocker.query('ROLLBACK');
    await check();
    // Another process, or this one after a restart, tries them again.
    await refresh(new TimescaleEngine({ host: '', port: 0, database: '', schema: SCHEMA }, { pool, skipInitialize: true }));
    expect(await check()).toBe(true);
  }, 60_000);

  it('a process that stops in the middle of a build loses its connection, not the lock to it for good', async () => {
    const stuck = await connect();
    await stuck.query("SELECT set_config('idle_in_transaction_session_timeout', '200', true)");
    await stuck.query(lockSpanTotalsSql(SCHEMA));
    stuck.on('error', () => undefined);
    open.pop();
    expect((await engine.deleteSpansByTimeRange({ projectId: A, from: at(0), to: at(HOURS) })).deleted).toBe(HOURS * PER_HOUR);
    await expect(stuck.query('SELECT 1')).rejects.toThrow();
    stuck.release(true);
  });

  it('spans are stored when their change cannot be', async () => {
    await refresh();
    await pool.query(`ALTER TABLE ${SCHEMA}.span_totals_changes ADD CONSTRAINT no_more CHECK (project_id <> '${A}')`);
    await ingest([span(A, at(4, 5))]);
    expect((await stored(spansOnly, A)).stored).toBe(HOURS * PER_HOUR + 1);
  });

  it('switched off it still keeps the totals right, so that they can be switched on again', async () => {
    const off = new TimescaleEngine({ host: '', port: 0, database: '', schema: SCHEMA }, { pool, skipInitialize: true, spanTotals: false });
    await refresh();
    expect((await off.ingestSpans([span(A, at(4, 5))])).failed).toBe(0);
    await off.deleteSpansByTimeRange({ projectId: B, from: at(0), to: at(5) });
    expect(await check()).toBe(true);
    await refresh(off);
    expect(await check()).toBe(true);
  });

  it('without the tables, or with broken ones, everything works from the spans', async () => {
    await refresh();
    await pool.query(`ALTER TABLE ${SCHEMA}.span_totals DROP COLUMN wd`);
    expect(await check()).toBe(false);
    await pool.query(`DROP TABLE ${SCHEMA}.span_totals, ${SCHEMA}.span_totals_hours, ${SCHEMA}.span_totals_changes`);
    await ingest([span(A, at(4, 5))]);
    expect(await engine.refreshSpanTotals()).toBe(true);
    expect(await check()).toBe(false);
    expect((await engine.deleteSpansByTimeRange({ projectId: A, from: at(4), to: at(4, 5) })).deleted).toBe(2);
    await engine.dropOlderThan(at(HOURS));
    expect(await count('spans')).toBe(0);
  });
});
