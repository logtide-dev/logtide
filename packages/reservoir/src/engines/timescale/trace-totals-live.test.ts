// The hourly trace totals on a real TimescaleDB: every read that uses them
// against the same read of the traces, while summaries grow, move, fail late
// and are deleted; and what a crash or a second process may leave behind.
//
// Same database as the plan checks (ux16_rts on localhost:5433 unless
// RESERVOIR_TIMESCALE_URL says otherwise), own schema.

import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isConformanceRequired, probeConformanceTarget, resolveConformanceTarget, resolveSubject } from '../../conformance/index.js';
import type { TraceQueryParams, TraceRecord } from '../../core/types.js';
import { TimescaleEngine } from './timescale-engine.js';
import { buildTraceHoursSql, builtTraceHoursSql, checkTraceHoursSql, closedTraceHoursSql, rebuildTraceHoursSql, type TraceTotals } from './trace-totals.js';

const DEFAULT_URL = 'postgresql://logtide_test:test_password@localhost:5433/ux16_rts';
const SCHEMA = 'reservoir_ts_trace_totals';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Start of a day three days ago: every hour of it is over, whenever the tests run. */
const BASE = Math.floor(Date.now() / DAY) * DAY - 3 * DAY;
const HOURS = 24;
const at = (hours: number, ms = 0) => new Date(BASE + hours * HOUR + ms);
const PROJECTS = ['project-a', 'project-b', 'project-c'];
const [A, B] = PROJECTS;
const ALL = { projectId: A, from: at(0), to: at(HOURS) };
const NO_WAIT = -10_000;

const totalsOf = (e: TimescaleEngine): TraceTotals => (e as unknown as { traceTotals(): TraceTotals }).traceTotals();
/** Changed hours are built at the next refresh (the quiet period is for production). */
function keeperOf(e: TimescaleEngine): TimescaleEngine {
  totalsOf(e).quietMs = NO_WAIT;
  totalsOf(e).maxMs = NO_WAIT;
  return e;
}

let serial = 0;
function trace(projectId: string, start: Date, extra: Partial<TraceRecord> = {}): TraceRecord {
  const durationMs = extra.durationMs ?? 100;
  return {
    traceId: `t${serial++}`, projectId, serviceName: 'api', rootServiceName: 'api', rootOperationName: 'GET /', startTime: start,
    endTime: new Date(start.getTime() + durationMs), durationMs, spanCount: 1, error: false, ...extra,
  };
}

/** Deterministic random numbers (mulberry32). */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), of: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] };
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

describe('hourly trace totals', () => {
  let live: Awaited<ReturnType<typeof setup>> | null = null;
  let pool: pg.Pool;
  let engine: TimescaleEngine;
  /** The same database, without the totals. */
  let tracesOnly: TimescaleEngine;

  beforeAll(async () => {
    live = await resolveSubject('timescale', setup, isConformanceRequired());
    if (live) pool = live.pool;
  }, 120_000);

  beforeEach(async ({ skip }) => {
    if (!live) return skip();
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    const config = { host: '', port: 0, database: '', schema: SCHEMA };
    engine = keeperOf(new TimescaleEngine(config, { pool, traceTotalsMinTraces: 0 }));
    tracesOnly = new TimescaleEngine(config, { pool, skipInitialize: true, spanTotals: false });
    await engine.initialize();
    await engine.upsertTraces(PROJECTS.flatMap((p) =>
      Array.from({ length: HOURS * 4 }, (_, i) => trace(p, at(0, i * (HOUR / 4)), { durationMs: 10 + i, error: i % 7 === 0, spanCount: 1 + (i % 3) }))));
  }, 60_000);

  const open: pg.PoolClient[] = [];
  const connect = async () => {
    const client = await pool.connect();
    open.push(client);
    return client;
  };

  afterEach(async () => {
    for (const client of open.splice(0)) {
      await client.query('ROLLBACK');
      client.release();
    }
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (!live) return;
    await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await pool.end();
  });

  const refresh = async () => {
    for (let i = 0; i < 50; i++) if (await engine.refreshSpanTotals()) return;
    throw new Error('the totals never get done');
  };
  const count = async (sql: string) => Number((await pool.query(sql.replaceAll('@', `${SCHEMA}.`))).rows[0].n);
  const changes = () => count('SELECT COUNT(*) AS n FROM @trace_totals_changes');

  /** Every read the totals can answer. */
  async function readAll(e: TimescaleEngine, p: TraceQueryParams, bucketSeconds = 3600) {
    const { limit: _limit, offset: _offset, ...scope } = p;
    const list = await e.queryTraces({ ...p, limit: 5 });
    return {
      total: list.total, ids: list.traces.map((t) => t.traceId), hasMore: list.hasMore,
      stats: await e.getTraceStats(scope), volume: await e.getTraceVolume({ ...scope, bucketSeconds }), facets: await e.getTraceFacets(scope),
    };
  }
  const expectEqual = async (p: TraceQueryParams, bucketSeconds?: number) =>
    expect(await readAll(engine, p, bucketSeconds)).toEqual(await readAll(tracesOnly, p, bucketSeconds));

  /** The statements `work` runs. */
  async function statements(work: () => Promise<unknown>): Promise<string[]> {
    const seen: string[] = [];
    const query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (typeof args[0] === 'string') seen.push(args[0]);
      return (query as (...a: unknown[]) => unknown).apply(this, args) as never;
    });
    await work();
    spy.mockRestore();
    return seen;
  }
  const uses = (seen: string[]) => seen.filter((q) => /FROM \S+\.trace_totals WHERE/.test(q)).length;

  it('answers every read of a long range from the totals, and only whole hours', async () => {
    await refresh();
    const p = { ...ALL, from: at(1, 60_000), to: at(20, 1_800_000) };
    expect(uses(await statements(() => readAll(engine, p)))).toBe(6);
    await expectEqual(p);
    // The numbers come from there: wrong totals show.
    await pool.query(`UPDATE ${SCHEMA}.trace_totals SET n = n + 1`);
    expect((await engine.getTraceStats(p)).total).toBeGreaterThan((await tracesOnly.getTraceStats(p)).total);
  });

  it('reads the traces for short ranges, filters without totals, small buckets, and when switched off', async () => {
    await refresh();
    const raw = async (p: TraceQueryParams, bucketSeconds?: number) => expect(uses(await statements(() => readAll(engine, p, bucketSeconds)))).toBe(0);
    await raw({ ...ALL, to: at(6) });
    await raw({ ...ALL, minDurationMs: 20 });
    await raw({ ...ALL, maxDurationMs: 20 });
    await raw({ ...ALL, operation: 'GET /' });
    expect(uses(await statements(() => engine.getTraceVolume({ ...ALL, bucketSeconds: 900 })))).toBe(0);
    expect(uses(await statements(() => readAll(tracesOnly, ALL)))).toBe(0);
  });

  it.each([1, 2, 3, 4])('gives the numbers of the traces through random writes, deletes and refreshes (seed %i)', async (seed) => {
    const r = random(seed);
    const known: TraceRecord[] = [];
    const services = ['api', 'web', '$odd', 'db'];
    const operations = ['GET /', 'POST /x', '', undefined, 'job'];
    let used = 0;
    const newTrace = () => trace(r.of(PROJECTS), at(r.int(HOURS + 3) - 1, r.int(4) === 0 ? 0 : r.int(HOUR)), {
      serviceName: r.of(services), rootServiceName: r.of([undefined, '', ...services]), rootOperationName: r.of(operations), durationMs: r.int(5000),
      spanCount: 1 + r.int(5), error: r.int(10) === 0,
    });
    /** Another batch of a trace: earlier or later, maybe with the root or an error. */
    const partial = (t: TraceRecord): TraceRecord => {
      const startTime = new Date(t.startTime.getTime() + (r.int(3) === 0 ? -r.int(4 * HOUR) : r.int(HOUR)));
      const durationMs = r.int(2 * HOUR);
      return { ...t, startTime, durationMs, endTime: new Date(startTime.getTime() + durationMs), spanCount: 1, error: r.int(8) === 0, rootServiceName: r.of([undefined, 'web']), rootOperationName: r.of(operations) };
    };
    for (let step = 0; step < 60; step++) {
      const what = r.int(20);
      if (what < 9) {
        const batch = Array.from({ length: 1 + r.int(8) }, () => (known.length > 0 && r.int(2) === 0 ? partial(r.of(known)) : newTrace()));
        await engine.upsertTraces(batch);
        known.push(...batch);
      } else if (what < 15) await engine.refreshSpanTotals();
      else if (what === 15) {
        const from = r.int(HOURS);
        await engine.deleteSpansByTimeRange({ projectId: r.of(PROJECTS), from: at(from, r.int(HOUR)), to: at(from + r.int(6) + 1, r.int(HOUR)) });
      } else if (what === 16) await engine.dropOlderThan(at(r.int(6), r.int(HOUR)));
      else if (what === 17) {
        // What another version, or somebody by hand, may do.
        await pool.query(`UPDATE ${SCHEMA}.traces SET start_time = start_time - INTERVAL '70 minutes', error = NOT error WHERE trace_id IN (SELECT trace_id FROM ${SCHEMA}.traces ORDER BY md5(trace_id) LIMIT 3)`);
        await pool.query(`DELETE FROM ${SCHEMA}.traces WHERE trace_id IN (SELECT trace_id FROM ${SCHEMA}.traces ORDER BY md5(trace_id) DESC LIMIT 3)`);
      } else if (what === 18) await engine.deleteSpansByTimeRange({ projectId: r.of(PROJECTS), from: new Date(0), to: new Date() });
      else await refresh();

      const from = r.int(10) - 2;
      const p: TraceQueryParams = {
        projectId: r.of([A, B, PROJECTS]), from: at(from, r.int(2) * r.int(HOUR)), to: at(from + 7 + r.int(20), r.int(2) * r.int(HOUR)),
        ...(r.int(3) === 0 ? { error: r.int(2) === 0 } : {}),
        ...(r.int(4) === 0 ? { serviceName: r.of(services) } : {}),
        ...(r.int(4) === 0 ? { rootServiceName: [r.of(services), r.of(services)] } : {}),
        ...(r.int(4) === 0 ? { operationExact: r.of(['GET /', 'job']) } : {}),
      };
      const before = await changes();
      used += uses(await statements(() => readAll(engine, p))) > 0 ? 1 : 0;
      await expectEqual(p, r.of([3600, 7200, 86400]));
      expect(await changes()).toBe(before);
    }
    expect(used).toBeGreaterThan(20);
    await refresh();
    expect(await changes()).toBe(0);
    // Nothing is left that the traces do not have.
    await pool.query(`UPDATE ${SCHEMA}.trace_totals_state SET check_before = NULL, checked_at = NULL`);
    for (let i = 0; i < 60; i++) await engine.refreshSpanTotals();
    expect(await count('SELECT COUNT(*) AS n FROM (SELECT project_id, date_trunc(\'hour\', start_time, \'UTC\'), COUNT(*) FROM @traces GROUP BY 1, 2 EXCEPT SELECT project_id, hour, SUM(n)::bigint FROM @trace_totals WHERE detail GROUP BY 1, 2) x')).toBe(0);
  }, 180_000);

  it('builds newest first, knows that nothing is older, and starts over after a truncate', async () => {
    await engine.upsertTraces([trace(A, new Date(Date.UTC(1990, 0, 1, 5, 30)))]);
    await engine.refreshSpanTotals();
    await refresh();
    const { rows: [state] } = await pool.query(`SELECT floor = '-infinity' AS complete FROM ${SCHEMA}.trace_totals_state`);
    expect(state.complete).toBe(true);
    await expectEqual({ ...ALL, from: new Date(Date.UTC(1990, 0, 1)) }, 86400);

    await pool.query(`TRUNCATE ${SCHEMA}.traces`);
    expect(await count('SELECT COUNT(*) AS n FROM @trace_totals')).toBe(0);
    await engine.upsertTraces([trace(A, at(5))]);
    await expectEqual(ALL);
    await refresh();
    expect(uses(await statements(() => engine.getTraceStats(ALL)))).toBe(1);
    await expectEqual(ALL);
  });

  it('leaves the change of a summary that a running build could not see', async () => {
    await refresh();
    const build = await connect();
    await engine.upsertTraces([trace(A, at(3))]);
    await build.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await build.query('SELECT COUNT(*) FROM pg_class');
    // The snapshot of the build is taken; this one comes after it.
    await engine.upsertTraces([trace(A, at(3, 5), { durationMs: 99_999 })]);
    await build.query(rebuildTraceHoursSql(SCHEMA), [10, new Date(Date.now() + 60_000), NO_WAIT, NO_WAIT]);
    await build.query('COMMIT');
    expect(await changes()).toBe(1);
    await expectEqual(ALL);
    await refresh();
    await expectEqual(ALL);
  });

  it('does not bring back what is deleted while a build runs', async () => {
    await engine.refreshSpanTotals();
    await refresh();
    await engine.upsertTraces([trace(A, at(3))]);
    const build = await connect();
    await build.query('BEGIN');
    await build.query(`SELECT 1 FROM ${SCHEMA}.trace_totals_state FOR UPDATE`);
    await build.query(rebuildTraceHoursSql(SCHEMA), [10, new Date(Date.now() + 60_000), NO_WAIT, NO_WAIT]);
    const purge = engine.deleteSpansByTimeRange({ projectId: A, from: new Date(0), to: new Date() });
    await new Promise((r) => setTimeout(r, 200));
    await build.query('COMMIT');
    await purge;
    // Rows the build wrote from before the delete are in hours it marked: read from the traces, gone at the next build.
    expect((await engine.getTraceStats(ALL)).total).toBe(0);
    await refresh();
    expect(await count(`SELECT COUNT(*) AS n FROM @trace_totals WHERE project_id = '${A}'`)).toBe(0);
    await expectEqual({ ...ALL, projectId: B });
  });

  it('waits for a statement that may hold young summaries without a change', async () => {
    const closed = async () => new Date((await pool.query(closedTraceHoursSql(SCHEMA))).rows[0].closed).getTime();
    const now = Date.now();
    expect(await closed()).toBe(Math.floor((now - 15 * 60_000) / HOUR) * HOUR);
    const writer = await connect();
    await writer.query('BEGIN');
    await writer.query(`UPDATE ${SCHEMA}.traces SET span_count = span_count WHERE trace_id = 't0'`);
    expect(await closed()).toBeLessThanOrEqual(Math.floor((now - 4 * 60_000) / HOUR) * HOUR);
    const { rows } = await pool.query(closedTraceHoursSql(SCHEMA).replace('clock_timestamp()', "(clock_timestamp() + INTERVAL '5 hours')"));
    expect(new Date(rows[0].closed).getTime()).toBeLessThanOrEqual(Math.floor((now - 4 * 60_000) / HOUR) * HOUR);
  });

  it('writes no change for the traces of an hour that is not closed', async () => {
    await engine.upsertTraces([trace(A, new Date())]);
    await engine.upsertTraces([trace(A, new Date(Date.now() + DAY))]);
    const before = await changes();
    await engine.upsertTraces([trace(A, new Date())]);
    expect(await changes()).toBe(before);
    await engine.upsertTraces([trace(A, new Date(Date.now() - 2 * HOUR))]);
    expect(await changes()).toBe(before + 1);
  });

  it('a build that ends halfway leaves nothing, and another process goes on', async () => {
    const dying = await connect();
    await engine.refreshSpanTotals();
    await engine.upsertTraces([trace(A, at(2)), trace(B, at(4))]);
    await dying.query('BEGIN');
    await dying.query(`SELECT 1 FROM ${SCHEMA}.trace_totals_state FOR UPDATE`);
    await dying.query(rebuildTraceHoursSql(SCHEMA), [10, new Date(Date.now() + 60_000), NO_WAIT, NO_WAIT]);
    // While it holds the lock the others have nothing to do, and writers do not wait.
    expect(await engine.refreshSpanTotals()).toBe(true);
    await engine.upsertTraces([trace(A, at(2))]);
    await expectEqual(ALL);
    await dying.query('ROLLBACK');
    await expectEqual(ALL);
    await refresh();
    await expectEqual(ALL);
  });

  it('several processes refresh and write at once', async () => {
    const r = random(7);
    const others = [1, 2].map(() => keeperOf(new TimescaleEngine({ host: '', port: 0, database: '', schema: SCHEMA }, { pool, skipInitialize: true, traceTotalsMinTraces: 0 })));
    let writing = true;
    const ids = Array.from({ length: 30 }, (_, i) => `shared-${i}`);
    const writer = async () => {
      for (let i = 0; i < 60; i++) {
        await engine.upsertTraces(Array.from({ length: 5 }, () => trace(A, at(r.int(HOURS), r.int(HOUR)), { traceId: r.of(ids), error: r.int(20) === 0 })));
      }
    };
    const refresher = async (e: TimescaleEngine) => { while (writing) await e.refreshSpanTotals(); };
    const refreshers = others.map(refresher);
    await Promise.all([writer(), writer()]);
    writing = false;
    await Promise.all(refreshers);
    await expectEqual(ALL);
    await refresh();
    expect(await changes()).toBe(0);
    await expectEqual(ALL);
  }, 120_000);

  it('the check finds what was written with the triggers off', async () => {
    await refresh();
    await pool.query(`ALTER TABLE ${SCHEMA}.traces DISABLE TRIGGER USER`);
    await engine.upsertTraces([trace(A, at(3)), trace('project-new', at(7))]);
    await pool.query(`UPDATE ${SCHEMA}.traces SET root_operation_name = 'renamed' WHERE project_id = '${B}' AND start_time < '${at(1).toISOString()}'`);
    await pool.query(`DELETE FROM ${SCHEMA}.traces WHERE project_id = '${PROJECTS[2]}'`);
    await pool.query(`ALTER TABLE ${SCHEMA}.traces ENABLE TRIGGER USER`);
    expect(await changes()).toBe(0);
    await pool.query(checkTraceHoursSql(SCHEMA), [at(0), at(HOURS)]);
    expect(await changes()).toBe(2 + 1 + HOURS);
    for (const projectId of [...PROJECTS, 'project-new']) await expectEqual({ ...ALL, projectId });
    // And by itself, over the refreshes of a day.
    await pool.query(`TRUNCATE ${SCHEMA}.trace_totals_changes`);
    await pool.query(`UPDATE ${SCHEMA}.trace_totals_state SET check_before = NULL, checked_at = NULL`);
    for (let i = 0; i < HOURS + 3; i++) await engine.refreshSpanTotals();
    await refresh();
    for (const projectId of [...PROJECTS, 'project-new']) await expectEqual({ ...ALL, projectId });
    const { rows: [state] } = await pool.query(`SELECT check_before, checked_at FROM ${SCHEMA}.trace_totals_state`);
    expect(state.check_before).toBeNull();
    expect(state.checked_at).not.toBeNull();
    expect(await count(`SELECT COUNT(*) AS n FROM @trace_totals WHERE project_id = '${PROJECTS[2]}'`)).toBe(0);
  });

  it('works from the traces without the tables, and stores traces when a change cannot be written', async () => {
    await refresh();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await pool.query(`DROP TABLE ${SCHEMA}.trace_totals_changes`);
    await engine.upsertTraces([trace(A, at(3), { traceId: 'kept' })]);
    expect(await engine.getTraceById('kept', A)).not.toBeNull();
    await pool.query(`DROP TABLE ${SCHEMA}.trace_totals, ${SCHEMA}.trace_totals_state`);
    await engine.upsertTraces([trace(A, at(3), { traceId: 'kept too' })]);
    expect(await engine.getTraceById('kept too', A)).not.toBeNull();
    await expectEqual(ALL);
    expect(await engine.refreshSpanTotals()).toBe(true);
    await engine.deleteSpansByTimeRange({ projectId: A, from: new Date(0), to: new Date() });
    expect((await engine.getTraceStats(ALL)).total).toBe(0);
  });

  it('reads one index range per project to build hours', async () => {
    await pool.query(`INSERT INTO ${SCHEMA}.traces (trace_id, project_id, service_name, start_time, end_time, duration_ms) SELECT 'x' || i, 'project-x', 's', $1::timestamptz + i * INTERVAL '4 seconds', $1::timestamptz + i * INTERVAL '5 seconds', 1 FROM generate_series(1, 20000) i`, [at(0)]);
    await pool.query(`ANALYZE ${SCHEMA}.traces`);
    const { rows } = await pool.query(`EXPLAIN ${buildTraceHoursSql(SCHEMA).replaceAll('$1', `'${at(3).toISOString()}'`).replaceAll('$2', `'${at(4).toISOString()}'`)}`);
    const plan = rows.map((x) => x['QUERY PLAN']).join('\n');
    expect(plan).toContain('idx_traces_project');
    expect(plan).not.toContain('Seq Scan on traces');
  });

  it('a trickle of late traces gets its hour built once it is quiet, or after a while, and never twice in one refresh', async () => {
    await refresh();
    const keeper = totalsOf(engine);
    keeper.quietMs = 5 * 60_000;
    keeper.maxMs = 30 * 60_000;
    const rebuilds = async () => (await statements(() => engine.refreshSpanTotals())).filter((q) => q.includes('trace_totals_changes c USING scope')).length;
    await engine.upsertTraces([trace(A, at(3))]);
    await engine.refreshSpanTotals();
    // Changed a moment ago: it waits, and is read from the traces meanwhile.
    expect(await changes()).toBe(1);
    await expectEqual(ALL);
    await pool.query(`UPDATE ${SCHEMA}.trace_totals_changes SET at = at - INTERVAL '6 minutes'`);
    await engine.refreshSpanTotals();
    expect(await changes()).toBe(0);
    // A steady trickle: the newest change keeps it from being quiet, the oldest makes it due after 30 minutes.
    await engine.upsertTraces([trace(A, at(4))]);
    await pool.query(`UPDATE ${SCHEMA}.trace_totals_changes SET at = at - INTERVAL '31 minutes'`);
    await engine.upsertTraces([trace(A, at(4, 5))]);
    // Changes that come during a refresh wait for the next one.
    const keeperRun = keeper as unknown as { buildChanged(run: unknown, started: string): Promise<boolean> };
    const buildChanged = keeperRun.buildChanged.bind(keeper);
    let calls = 0;
    vi.spyOn(keeperRun, 'buildChanged').mockImplementation(async (run, started) => {
      calls++;
      const built = await buildChanged(run, started);
      if (built) await engine.upsertTraces([trace(A, at(4, 9))]);
      return built;
    });
    expect(await rebuilds()).toBeGreaterThan(0);
    expect(calls).toBeGreaterThan(1);
    expect(await changes()).toBe(1);
    vi.restoreAllMocks();
    await expectEqual(ALL);
  });

  it('reads the traces when the totals would not save work, and decides once for the reads of a page', async () => {
    await refresh();
    const config = { host: '', port: 0, database: '', schema: SCHEMA };
    const small = new TimescaleEngine(config, { pool, skipInitialize: true, traceTotalsMinTraces: 1_000_000 });
    expect(uses(await statements(() => readAll(small, ALL)))).toBe(0);
    const big = new TimescaleEngine(config, { pool, skipInitialize: true, traceTotalsMinTraces: 50 });
    const seen = await statements(() => readAll(big, ALL));
    expect(uses(seen)).toBe(6);
    // The decision is made by the first read of the page; the others take it as it is.
    expect(seen.filter((q) => q.includes('$4::bigint <= 0')).length).toBe(4);
    // Not worth it at the first read of a range: the reads that follow within a minute agree, even when it would be now.
    const late = new TimescaleEngine(config, { pool, skipInitialize: true, traceTotalsMinTraces: HOURS * 4 + 10 });
    expect(uses(await statements(() => late.getTraceStats(ALL)))).toBe(0);
    await engine.upsertTraces(Array.from({ length: 20 }, (_, i) => trace(A, at(5, i))));
    await refresh();
    expect(uses(await statements(() => readAll(late, ALL)))).toBe(0);
    (totalsOf(late) as unknown as { worthFor: Map<string, unknown> }).worthFor.clear();
    expect(uses(await statements(() => readAll(late, ALL)))).toBe(6);
    await expectEqual(ALL);
    // Few traces per row of operations: not worth it either.
    await engine.upsertTraces(Array.from({ length: 50 }, (_, i) => trace(A, at(2, i), { rootOperationName: `op ${i}` })));
    await refresh();
    const sparse = new TimescaleEngine(config, { pool, skipInitialize: true, traceTotalsMinTraces: 50 });
    expect(uses(await statements(() => readAll(sparse, ALL)))).toBe(0);
  });

  it('plans and reads in one snapshot: a trace that moves between the two is counted once', async () => {
    await refresh();
    const t = trace(A, at(1, 10));
    await engine.upsertTraces([t]);
    await refresh();
    // From a built hour into the first one of the range, which is cut and read from the traces.
    const p = { ...ALL, from: at(0, HOUR / 2) };
    const expected = (await tracesOnly.getTraceStats(p)).total;
    const keeper = totalsOf(engine);
    const other = new TimescaleEngine({ host: '', port: 0, database: '', schema: SCHEMA }, { pool, skipInitialize: true, spanTotals: false });
    keeper.afterPlan = async () => {
      keeper.afterPlan = undefined;
      await other.upsertTraces([{ ...t, startTime: at(0, HOUR / 2 + 5), spanCount: 0 }]);
    };
    expect((await engine.getTraceStats(p)).total).toBe(expected);
    expect((await engine.getTraceStats(p)).total).toBe(expected);
  });

  it('a TRUNCATE that cannot forget the totals fails, and a write whose change waits for a lock fails rather than going unmarked', async () => {
    await refresh();
    const holder = await connect();
    await holder.query('BEGIN');
    await holder.query(`SELECT 1 FROM ${SCHEMA}.trace_totals_state FOR UPDATE`);
    const writer = await connect();
    await writer.query("BEGIN; SET LOCAL lock_timeout = '500ms'");
    await expect(writer.query(`TRUNCATE ${SCHEMA}.traces`)).rejects.toThrow(/lock timeout/);
    await writer.query('ROLLBACK');
    await holder.query('ROLLBACK');
    await holder.query('BEGIN');
    await holder.query(`LOCK TABLE ${SCHEMA}.trace_totals_changes IN ACCESS EXCLUSIVE MODE`);
    await writer.query("BEGIN; SET LOCAL lock_timeout = '500ms'");
    await expect(writer.query(`DELETE FROM ${SCHEMA}.traces WHERE project_id = '${A}'`)).rejects.toThrow(/lock timeout/);
    await writer.query('ROLLBACK');
    await holder.query('ROLLBACK');
    await expectEqual(ALL);
  });

  it('a check that fails skips its hours and the building goes on', async () => {
    await refresh();
    await pool.query(`UPDATE ${SCHEMA}.trace_totals_state SET check_before = NULL, checked_at = NULL`);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const keeper = totalsOf(engine) as unknown as { check(): Promise<void> };
    vi.spyOn(keeper, 'check').mockRejectedValue(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
    await engine.upsertTraces([trace(A, at(3), { error: true })]);
    expect(await engine.refreshSpanTotals()).toBe(true);
    expect(await changes()).toBe(0);
    const { rows: [state] } = await pool.query(`SELECT check_before FROM ${SCHEMA}.trace_totals_state`);
    expect(state.check_before).not.toBeNull();
    await expectEqual(ALL);
  });

  it('a delete does not wait for a build that holds the state or rows of its project', async () => {
    await refresh();
    await engine.upsertTraces([trace(A, at(3))]);
    const build = await connect();
    await build.query('BEGIN');
    await build.query(`SELECT 1 FROM ${SCHEMA}.trace_totals_state FOR UPDATE`);
    await build.query(rebuildTraceHoursSql(SCHEMA), [10, new Date(Date.now() + 60_000), NO_WAIT, NO_WAIT]);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const started = Date.now();
    await engine.deleteSpansByTimeRange({ projectId: A, from: new Date(0), to: new Date() });
    expect(Date.now() - started).toBeLessThan(5_000);
    await build.query('COMMIT');
    expect((await engine.getTraceStats(ALL)).total).toBe(0);
    await refresh();
    expect(await count(`SELECT COUNT(*) AS n FROM @trace_totals WHERE project_id = '${A}'`)).toBe(0);
    await expectEqual({ ...ALL, projectId: B });
  });

  it('decides whether the totals are worth it without reading every row of operations', async () => {
    // One operation per trace: the rows of operations are as many as the traces.
    await engine.upsertTraces(Array.from({ length: 2_000 }, (_, i) => trace(A, at(i % HOURS, i), { rootOperationName: `GET /item/${i}` })));
    await refresh();
    const { rows: [counts] } = await pool.query(`SELECT COUNT(*) FILTER (WHERE detail) AS detail, COALESCE(SUM(n) FILTER (WHERE NOT detail), 0) AS traces FROM ${SCHEMA}.trace_totals WHERE project_id = $1`, [A]);
    expect(Number(counts.detail)).toBeGreaterThan(2_000);
    const { rows } = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${builtTraceHoursSql(SCHEMA)}`, [[A], at(0), at(HOURS), 1]);
    const read: number[] = [];
    const walk = (node: Record<string, unknown>) => {
      if (node['Relation Name'] === 'trace_totals') read.push(Number(node['Actual Rows']) * Number(node['Actual Loops'] ?? 1));
      for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? []) walk(child);
    };
    walk((rows[0]['QUERY PLAN'] as Array<{ Plan: Record<string, unknown> }>)[0].Plan);
    // The rows of all operations together, and of operations no more than the decision needs.
    const { rows: [all] } = await pool.query(`SELECT COUNT(*) AS n FROM ${SCHEMA}.trace_totals WHERE project_id = $1 AND NOT detail`, [A]);
    expect(read.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(Number(all.n) + Math.floor(Number(counts.traces) / 2) + 1);
    const { rows: [decided] } = await pool.query(builtTraceHoursSql(SCHEMA), [[A], at(0), at(HOURS), 1]);
    expect(decided.worth).toBe(false);
  });

  it('a deleted project leaves no totals after the next refresh, quiet period or not', async () => {
    await refresh();
    const keeper = totalsOf(engine);
    keeper.quietMs = 5 * 60_000;
    keeper.maxMs = 30 * 60_000;
    const rowsOf = (p: string) => count(`SELECT COUNT(*) AS n FROM @trace_totals WHERE project_id = '${p}'`);
    expect(await rowsOf(B)).toBeGreaterThan(0);
    // As the cascade of a project delete does: no engine call, only the trigger.
    await pool.query(`DELETE FROM ${SCHEMA}.traces WHERE project_id = $1`, [B]);
    await engine.refreshSpanTotals();
    expect(await rowsOf(B)).toBe(0);
    // A purge whose drop gave up because a build held the rows.
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await engine.upsertTraces([trace(A, at(3))]);
    const build = await connect();
    await build.query('BEGIN');
    await build.query(`SELECT 1 FROM ${SCHEMA}.trace_totals_state FOR UPDATE`);
    await build.query(rebuildTraceHoursSql(SCHEMA), [10, new Date(Date.now() + 60_000), NO_WAIT, NO_WAIT]);
    await engine.deleteSpansByTimeRange({ projectId: A, from: new Date(0), to: new Date() });
    await build.query('COMMIT');
    expect(await rowsOf(A)).toBeGreaterThan(0);
    await engine.refreshSpanTotals();
    expect(await rowsOf(A)).toBe(0);
    // Hours with traces left keep their quiet period.
    await engine.upsertTraces([trace(PROJECTS[2], at(5))]);
    await engine.refreshSpanTotals();
    expect(await changes()).toBe(1);
  }, 60_000);
});
