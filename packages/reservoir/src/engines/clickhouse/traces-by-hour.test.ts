// The by-hour trace tables against a live server: every range read must give
// exactly what a read of `traces` gives, every delete must work and be
// complete, and no insert into `traces` may fail because of them, whatever is
// written, deleted, rebuilt, frozen or broken meanwhile.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import type { TraceQueryParams, TraceRecord } from '../../core/types.js';
import { Reservoir } from '../../client.js';
import { ClickHouseEngine, type ClickHouseEngineOptions } from './clickhouse-engine.js';
import type { RepartitionRunner } from './repartition.js';
import { tracesTableDdl } from './traces-table.js';
import {
  HOURLY, HOURLY_KEYS, HOURLY_LOCK, HOURLY_NEW, HOURLY_SPLIT, HOURLY_STATE, HOURLY_TOTALS, HOURLY_TOUCHED, traceHour, TRACES_ALWAYS_BY_HOUR, TracesByHour, type TracesByHourOptions,
} from './traces-by-hour.js';
import { TOUCH_HOURS_SQL } from './traces-by-hour-sql.js';
import { slow } from '../../test-time.js';

const DATABASE = process.env.TRACES_BY_HOUR_TEST_DATABASE ?? 'logtide_test_traces_by_hour';
const CONFIG = { host: 'localhost', port: 18123, database: DATABASE, username: 'default', password: '' };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Two days before a month change.
const BASE = Date.UTC(2026, 9, 30, 0, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const ALL = { from: new Date(0), to: new Date('2100-01-01T00:00:00Z') };

/** Ready at once. Audits run only where a test calls for one. */
/**
 * Totals are counted from today back to the data of these cases, which is
 * further away every day. In statements of a month from the start, so that one
 * run gets there on a slow server too.
 */
const MONTHS = { firstChunk: 24 * 31 };
const FAST: TracesByHourOptions = {
  ...TRACES_ALWAYS_BY_HOUR, totals: { ...(TRACES_ALWAYS_BY_HOUR.totals as object), ...MONTHS },
  auditMs: 1e12, graceMs: 0, retryMs: 50, passMs: 50, staleMs: 600_000, log: () => undefined,
};
/** A build on an existing install, complete from the second day of the test data on. */
const UPGRADE: TracesByHourOptions = { ...FAST, settleMs: 100, firstHour: traceHour(BASE + DAY) };
/** For the tests that count the rows a read by hour costs. */
const NO_TOTALS: TracesByHourOptions = { ...FAST, totals: false };
const DATA = [HOURLY, HOURLY_KEYS, HOURLY_NEW, HOURLY_SPLIT, HOURLY_TOTALS, HOURLY_TOUCHED];
const VIEWS = [HOURLY, HOURLY_KEYS, HOURLY_NEW].map((t) => `${t}_mv`);
const COMPLETE = [...DATA, HOURLY_STATE, ...VIEWS].sort();

function partial(traceId: string, from: number, to: number, extra: Partial<TraceRecord> = {}): TraceRecord {
  return {
    traceId, projectId: 'p1', organizationId: 'org', serviceName: 'api', startTime: at(from), endTime: at(to),
    durationMs: to - from, spanCount: 1, error: false, ...extra,
  };
}

/** Deterministic pseudo random numbers (mulberry32). */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Partials of `traces` traces in any order: parts seconds, hours or days apart, of several services, some with more than one root. */
function randomPartials(seed: number, traces: number): TraceRecord[] {
  const r = random(seed);
  const pick = <T>(list: T[]): T => list[Math.floor(r() * list.length)];
  const out: { order: number; row: TraceRecord }[] = [];
  for (let i = 0; i < traces; i++) {
    const start = Math.floor(r() * 4 * DAY);
    const count = r() < 0.5 ? 1 : 2 + Math.floor(r() * 4);
    const gap = pick([2_000, 2_000, 20 * 60_000, 5 * HOUR, 2 * DAY]);
    for (let k = 0; k < count; k++) {
      const from = k === 0 ? start : Math.floor(start + r() * gap);
      out.push({
        order: r(),
        row: partial(`s${seed}-t${i}`, from, from + Math.floor(r() * 5_000), {
          projectId: i % 4 === 0 ? 'p2' : 'p1',
          serviceName: pick(['api', 'db', 'queue']),
          spanCount: 1 + Math.floor(r() * 9),
          error: r() < 0.1,
          ...(r() < 1 / count ? { rootServiceName: pick(['web', 'cron']), rootOperationName: pick(['GET /a', 'GET /b', 'job']) } : {}),
        }),
      });
    }
  }
  return out.sort((a, b) => a.order - b.order).map((o) => o.row);
}

// Tests without a limit of their own take up to 15 s on a slow ClickHouse (CI), over the default 10 s.
describe('ClickHouse traces by hour (integration)', { timeout: slow(30_000) }, () => {
  let client: ClickHouseClient;
  let available = false;
  const engines: ClickHouseEngine[] = [];
  const processes: TracesByHour[] = [];

  const command = async (query: string, query_params?: Record<string, unknown>) => { await client.command({ query, query_params }); };
  const rows = async <T>(query: string, query_params?: Record<string, unknown>) =>
    (await (await client.query({ query, query_params, format: 'JSONEachRow' })).json()) as T[];
  const runner = (over: Partial<RepartitionRunner> = {}): RepartitionRunner => ({ command, rows, ...over });
  const count = async (table: string, where = '1'): Promise<number> => Number((await rows<{ n: string }>(`SELECT count() AS n FROM ${table} WHERE ${where}`))[0].n);
  const tables = async (like = '%'): Promise<string[]> =>
    (await rows<{ name: string }>(`SELECT name FROM system.tables WHERE database = currentDatabase() AND name LIKE '${like}' ORDER BY name`)).map((r) => r.name);

  const byHour = (options: TracesByHourOptions = {}, run: RepartitionRunner = runner()) => {
    const process = new TracesByHour(run, run, { ...FAST, ...options });
    processes.push(process);
    return process;
  };
  const usesByHour = (from: number, to: number, projectId = 'p1', options: TracesByHourOptions = {}) =>
    byHour(options).read({ from: at(from), to: at(to), projectIds: [projectId] }, async (floor) => floor !== null);
  /** One audit now, whoever did the last. */
  const audit = async () => {
    await command(`ALTER TABLE ${HOURLY_STATE} UPDATE at = at - 100 WHERE step = 'audit' SETTINGS mutations_sync = 2`);
    await byHour({ auditMs: 0, graceMs: -1_000 }).pass();
  };

  /** A started engine, as one LogTide process. */
  async function start(options: ClickHouseEngineOptions = {}): Promise<ClickHouseEngine> {
    const engine = new ClickHouseEngine(CONFIG, { insertFlushMs: 50, traceSummaryFlushMs: 0, autoRepartition: false, tracesByHourOptions: FAST, ...options });
    engines.push(engine);
    await engine.connect();
    await engine.initialize();
    if (options.tracesByHour !== false) await engine.tracesByHourReady();
    return engine;
  }
  /** Reads `traces` only. */
  async function plain(): Promise<ClickHouseEngine> {
    const engine = new ClickHouseEngine(CONFIG, { skipInitialize: true, insertFlushMs: 50, traceSummaryFlushMs: 0 });
    engines.push(engine);
    await engine.connect();
    return engine;
  }
  /** `traces` as 1.6.1 to 1.8 leave it. */
  async function existingInstall(partials: TraceRecord[]): Promise<ClickHouseEngine> {
    await command(tracesTableDdl('traces', true));
    const old = await plain();
    for (let i = 0; i < partials.length; i += 60) await old.upsertTraces(partials.slice(i, i + 60));
    return old;
  }
  /** What a version without these tables runs for a purge. */
  const oldPurge = (project: string) => command(`DELETE FROM traces WHERE project_id = '${project}'`);

  const FILTERS: Partial<TraceQueryParams>[] = [
    {}, { error: true }, { minDurationMs: 4_000 }, { maxDurationMs: 3_000 }, { rootServiceName: 'web' }, { operationExact: 'GET /a' }, { serviceName: 'db' },
    { projectId: ['p1', 'p2'] }, { projectId: undefined, organizationId: 'org' }, { sortBy: 'duration', sortOrder: 'asc', offset: 3 },
  ];
  const RANGES: [number, number][] = [
    [-DAY, 10 * DAY], [0, HOUR], [5 * HOUR + 1, 6 * HOUR - 1], [DAY, 2 * DAY], [47 * HOUR, 50 * HOUR], [3.5 * DAY, 5 * DAY], [25.5 * HOUR, 25.6 * HOUR],
  ];
  function everyRead(engine: ClickHouseEngine): Promise<unknown[]> {
    const out: Promise<unknown>[] = [];
    for (const [from, to] of RANGES) {
      for (const filter of FILTERS) {
        const params = { projectId: 'p1', from: at(from), to: at(to), limit: 25, ...filter };
        const { sortBy: _s, sortOrder: _o, offset: _f, limit: _l, ...scope } = params;
        out.push(
          engine.queryTraces(params).then(({ traces, total, hasMore }) => ({ from, to, filter, traces, total, hasMore })),
          engine.getTraceStats(scope), engine.getTraceFacets(scope), engine.getTraceVolume({ ...scope, bucketSeconds: 900 }),
        );
      }
      out.push(engine.getTraceServices('p1', at(from), at(to)), engine.getTraceServices('p1', at(from)));
    }
    return Promise.all(out);
  }
  async function expectSameAsTraces(engine: ClickHouseEngine): Promise<void> {
    const [got, want] = [await everyRead(engine), await everyRead(await plain())];
    if (process.env.DUMP_ON_DIFFERENCE && JSON.stringify(got) !== JSON.stringify(want)) {
      const ids = new Set<string>();
      got.forEach((g, i) => {
        if (JSON.stringify(g) === JSON.stringify(want[i])) return;
        console.log('DIFF', JSON.stringify(want[i]).slice(0, 300), '\nGOT ', JSON.stringify(g).slice(0, 300));
        for (const t of [...((g as any)?.traces ?? []), ...((want[i] as any)?.traces ?? [])]) ids.add(t.traceId);
      });
      for (const table of ['traces', HOURLY, HOURLY_SPLIT, HOURLY_STATE, HOURLY_TOUCHED]) {
        console.log(table, JSON.stringify(await rows(`SELECT * FROM ${table}${table === HOURLY_STATE || table === HOURLY_TOUCHED ? '' : " WHERE trace_id IN {ids:Array(String)}"} LIMIT 300`, { ids: [...ids] })));
      }
      console.log('mutations', JSON.stringify(await rows('SELECT table, command, is_done, create_time FROM system.mutations WHERE database = currentDatabase()')));
    }
    expect(got).toEqual(want);
  }
  /** The whole list of each range, for the tests that compare often. */
  const everyTrace = (engine: ClickHouseEngine): Promise<unknown[]> => Promise.all(RANGES.map(async ([from, to]) =>
    (await engine.queryTraces({ projectId: ['p1', 'p2'], from: at(from), to: at(to), limit: 500 })).traces));

  /** Rows of a project in any table that names projects. */
  async function leftOf(project: string): Promise<string[]> {
    const present = await tables();
    const out: string[] = [];
    for (const table of ['traces', HOURLY, HOURLY_NEW, HOURLY_SPLIT, HOURLY_TOTALS, HOURLY_TOUCHED]) if (present.includes(table) && (await count(table, `project_id = '${project}'`)) > 0) out.push(table);
    return out;
  }
  /** An insert into traces works, and no view lacks its table. */
  async function expectWritable(where = ''): Promise<void> {
    await (await plain()).upsertTraces([partial('probe', 0, 1, { projectId: 'probe' })]);
    const present = await tables();
    for (const view of present.filter((t) => t.endsWith('_mv'))) expect(present, where).toContain(view.slice(0, -3));
  }
  /** Nothing pending, and no statement that depends on another table. */
  async function expectCleanMutations(): Promise<void> {
    // A pass of a process that just stopped may have a delete of the totals running.
    await expect.poll(() => count('system.mutations', 'database = currentDatabase() AND NOT is_done'), { timeout: slow(15_000) }).toBe(0);
    const mutations = await rows<{ command: string; is_done: number; why: string }>(
      'SELECT command, is_done, latest_fail_reason AS why FROM system.mutations WHERE database = currentDatabase()',
    );
    expect(mutations.filter((m) => !Number(m.is_done) || m.why !== '')).toEqual([]);
    for (const m of mutations) expect(m.command).not.toMatch(/SELECT|traces/i);
  }

  async function empty(): Promise<void> {
    const names = await tables();
    for (const name of [...names.filter((n) => n.endsWith('_mv')), ...names.filter((n) => !n.endsWith('_mv'))]) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
  }
  let byHourOnly: Promise<ClickHouseEngine> | undefined;
  /** Waits until no statement reached the database for a second: a process that just stopped may end its pass. */
  const settledDown = async () => {
    await expect.poll(async () => {
      await command('SYSTEM FLUSH LOGS');
      return Number((await rows<{ n: string }>(
        `SELECT count() AS n FROM system.query_log WHERE current_database = '${DATABASE}' AND event_time >= now() - 1 AND query NOT LIKE '%query_log%' AND query NOT LIKE 'SYSTEM%'`,
      ))[0].n);
    }, { timeout: slow(30_000), interval: 500 }).toBe(0);
  };
  const closeAll = async () => {
    byHourOnly = undefined;
    for (const process of processes.splice(0)) process.stop();
    await Promise.all(engines.splice(0).map((e) => e.disconnect()));
  };

  beforeAll(async () => {
    const probe = createClient({ url: 'http://localhost:18123', username: 'default', password: '' });
    try {
      await probe.command({ query: `DROP DATABASE IF EXISTS ${DATABASE} SYNC` });
      await probe.command({ query: `CREATE DATABASE ${DATABASE}` });
      available = true;
    } catch {
      console.warn('ClickHouse not available at localhost:18123 - skipping traces by hour tests');
    } finally {
      await probe.close();
    }
    if (available) client = createClient({ url: 'http://localhost:18123', username: 'default', password: '', database: DATABASE });
  });
  beforeEach(async ({ skip }) => {
    if (!available) skip();
    await empty();
  });
  afterEach(closeAll);
  afterAll(async () => {
    if (!available) return;
    await client.command({ query: `DROP DATABASE IF EXISTS ${DATABASE} SYNC` });
    await client.close();
  });

  // --------------------------------------------------------------------------
  // Reads
  // --------------------------------------------------------------------------

  it('gives the results of the traces table for any partials, ranges and filters', async () => {
    const engine = await start();
    const partials = randomPartials(1, 300);
    for (let i = 0; i < partials.length; i += 40) await engine.upsertTraces(partials.slice(i, i + 40));
    // The same ids in two projects, split in one of them only.
    for (let i = 0; i < 20; i++) {
      await engine.upsertTraces([
        partial(`both${i}`, (25 + i) * HOUR, (25 + i) * HOUR + 5), partial(`both${i}`, (26 + i) * HOUR, (26 + i) * HOUR + 5),
        partial(`both${i}`, (25 + i * 2) * HOUR, (25 + i * 2) * HOUR + 9, { projectId: 'p2' }),
      ]);
    }
    await expectSameAsTraces(engine);
    expect(await usesByHour(DAY, 2 * DAY)).toBe(true);
    expect(await count(`${HOURLY_SPLIT} FINAL`)).toBeGreaterThan(50);
    for (const table of ['traces', ...DATA]) await command(`OPTIMIZE TABLE ${table} FINAL`);
    await expectSameAsTraces(engine);
  }, slow(60_000));

  /** Rows read from `table` by the statements of this database while `call` runs. */
  async function rowsRead(table: string, call: () => Promise<unknown>): Promise<number> {
    const total = async () => {
      await command('SYSTEM FLUSH LOGS');
      const [row] = await rows<{ n: string }>(
        `SELECT sum(read_rows) AS n FROM system.query_log WHERE type = 'QueryFinish' AND current_database = '${DATABASE}' AND has(tables, '${DATABASE}.${table}')`,
      );
      return Number(row.n);
    };
    const before = await total();
    await call();
    return (await total()) - before;
  }
  /** 30 days, 600,000 traces, one project. */
  const fill = () => command(
    `INSERT INTO traces (trace_id, project_id, service_name, start_time, end_time, span_count, error)
     SELECT lower(hex(MD5(toString(number)))), 'p1', 'api', toDateTime64(${BASE / 1000}, 3) + toIntervalMillisecond(number * 4320) AS s,
            s + toIntervalSecond(1), 1, 0 FROM numbers(600000)`,
  );

  it('a range reads what it holds, a range over most of the history reads traces', async () => {
    const engine = await start({ tracesByHourOptions: { ...NO_TOTALS, rowShare: 0.5 } });
    await fill();
    await byHour().settle();
    const hour = { projectId: 'p1', from: at(10 * DAY), to: at(10 * DAY + HOUR) };
    for (const [name, call] of [
      ['list', () => engine.queryTraces(hour)], ['facets', () => engine.getTraceFacets(hour)], ['stats', () => engine.getTraceStats(hour)],
      ['volume', () => engine.getTraceVolume({ ...hour, bucketSeconds: 60 })],
    ] as [string, () => Promise<unknown>][]) {
      // 833 traces an hour: a few granules of 8,192 for each of its (at most two) queries.
      expect(await rowsRead(HOURLY, call), name).toBeLessThan(80_000);
    }
    expect((await engine.getTraceStats(hour)).total).toBe(834);
    const [{ id }] = await rows<{ id: string }>('SELECT trace_id AS id FROM traces LIMIT 1');
    expect(await rowsRead('traces', () => engine.getTraceById(id, 'p1'))).toBeLessThan(60_000);
    expect(await usesByHour(0, DAY, 'p1', { rowShare: 0.5 })).toBe(true);
    expect(await usesByHour(0, 29 * DAY, 'p1', { rowShare: 0.5 })).toBe(false);
  }, slow(60_000));

  it('reads by hour right after a flush with many split traces, without reading traces', async () => {
    const engine = await start({ tracesByHourOptions: NO_TOTALS });
    await fill();
    await byHour().settle();
    const flush = Array.from({ length: 2_000 }, (_, i) => [
      partial(`f${i}`, 10 * DAY, 10 * DAY + 5), ...(i % 10 === 0 ? [partial(`f${i}`, 10 * DAY + 2 * HOUR, 10 * DAY + 2 * HOUR + 5)] : []),
    ]).flat();
    await engine.upsertTraces(flush);
    const process = byHour({ readWaitMs: slow(10_000) });
    const sources: boolean[] = [];
    const read = () => process.read({ from: at(10 * DAY), to: at(11 * DAY), projectIds: ['p1'] }, async (floor) => { sources.push(floor !== null); });
    expect(await rowsRead('traces', () => Promise.all([read(), read(), read()]))).toBe(0);
    expect(sources).toEqual([true, true, true]);
    const stats = await engine.getTraceStats({ projectId: 'p1', from: at(10 * DAY), to: at(10 * DAY + HOUR - 1) });
    expect(stats).toMatchObject({ total: 834 + 2_000, spanCount: 834 + 2_200, maxDurationMs: 2 * HOUR + 5 });
  }, slow(60_000));

  it('a read does not wait for a slow settle: it answers from traces, and the waiting reads share one run', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('a', 0, 10)]);
    await engine.upsertTraces([partial('a', 5 * HOUR, 5 * HOUR + 10)]);
    await engine.disconnect();
    let runs = 0;
    const slow = byHour({ readWaitMs: 200, graceMs: 60_000 }, runner({
      command: async (query, params) => {
        if (query.startsWith(`INSERT INTO ${HOURLY_SPLIT}`)) { runs++; await new Promise((r) => setTimeout(r, 2_000)); }
        return command(query, params);
      },
    }));
    const started = Date.now();
    const read = () => slow.read({ from: at(0), to: at(HOUR), projectIds: ['p1'] }, async (floor) => floor !== null);
    expect(await Promise.all(Array.from({ length: 20 }, read))).toEqual(Array(20).fill(false));
    expect(Date.now() - started).toBeLessThan(1_500);
    await slow.settle();
    expect(runs).toBeLessThanOrEqual(2);
  }, slow(30_000));

  it('a read waits for a slow settle no longer than reading traces would take', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('a', 0, 10), partial('b', 5 * HOUR, 5 * HOUR + 10)]);
    await engine.disconnect();
    const slow = byHour({ readWaitMs: 5_000, graceMs: 60_000, rowShare: 0.5, totalsFrom: 0 }, runner({
      command: async (query, params) => {
        if (query.startsWith(`INSERT INTO ${HOURLY_SPLIT}`)) await new Promise((r) => setTimeout(r, 3_000));
        return command(query, params);
      },
    }));
    const started = Date.now();
    const answer = await slow.read({ from: at(0), to: at(DAY), projectIds: ['p1'] }, async (floor) => floor, {
      details: false, read: async () => 'totals' as unknown as number,
    });
    // A few rows in traces: reading them is quicker than any wait, so the read goes there at once.
    expect(answer).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    await slow.settle();
  }, slow(30_000));

  it('throws a result away when the tables changed while it was read', async () => {
    await start();
    for (const change of [
      `INSERT INTO ${HOURLY_STATE} (step, name, value) VALUES ('gap', 'p1', ${traceHour(BASE + 2 * DAY)})`,
      `INSERT INTO ${HOURLY_STATE} (step, name, value) VALUES ('floor', 'p1', ${traceHour(BASE + 9 * DAY)})`,
      `TRUNCATE TABLE ${HOURLY_STATE}`,
    ]) {
      const [from, to] = change.includes('floor') ? [5 * DAY, 6 * DAY] : change.includes('gap') ? [2 * DAY, 3 * DAY] : [10 * DAY, 11 * DAY];
      const sources: boolean[] = [];
      await byHour().read({ from: at(from), to: at(to), projectIds: ['p1'] }, async (floor) => {
        sources.push(floor !== null);
        if (floor !== null) await command(change);
      });
      expect(sources, change).toEqual([true, false]);
    }
  }, slow(20_000));

  // --------------------------------------------------------------------------
  // Totals per hour
  // --------------------------------------------------------------------------

  const QUICK = { ...MONTHS, minHours: 1, closeMs: 0, quietMs: 20, keepMs: 50, rest: 0 };
  /** Which hours of a range (relative to BASE) the totals answer now. */
  const totalled = (from: number, to: number, projectIds = ['p1'], details = true): Promise<number[]> =>
    byHour().read({ from: at(from), to: at(to), projectIds }, async () => [] as number[], {
      details, read: async (plan) => [...plan.hours.keys()].map((h) => h - traceHour(BASE)).sort((a, b) => a - b),
    });
  /** Waits until they answer every whole hour of it. */
  const allTotalled = (from: number, to: number, projectIds = ['p1'], details = true) =>
    expect.poll(async () => (await totalled(from, to, projectIds, details)).length, { timeout: slow(30_000), interval: 200 }).toBe(Math.floor((to - from) / HOUR));

  /** The reads that use totals, over one range: far fewer than everyRead, for the tests that compare often. */
  async function expectSameTotals(engine: ClickHouseEngine, from: number, to: number, why = ''): Promise<void> {
    const range = { projectId: ['p1', 'p2'], from: at(from), to: at(to) };
    // Which root or service name a split trace shows follows the server clock in the tables by hour (older than the
    // totals, see the report): counts and lists without names against `traces`, names against the read by hour.
    const unnamed = (list: TraceRecord[]) => list.map(({ serviceName: _s, rootServiceName: _r, rootOperationName: _o, ...t }) => t);
    const read = (e: ClickHouseEngine) => Promise.all([
      e.getTraceStats(range), e.getTraceVolume({ ...range, bucketSeconds: 3600 }),
      e.queryTraces({ ...range, limit: 40 }), e.queryTraces({ ...range, limit: 10, offset: 60, sortOrder: 'asc' }), e.getTraceStats({ ...range, error: true }),
    ]).then(([stats, volume, a, b, errors]) => [stats, volume, unnamed(a.traces), a.total, unnamed(b.traces), errors]);
    const names = (e: ClickHouseEngine) => Promise.all([e.getTraceFacets(range), e.queryTraces({ ...range, limit: 40 }).then((p) => p.traces)]);
    expect(await read(engine), why).toEqual(await read(await plain()));
    byHourOnly ??= start({ tracesByHourOptions: NO_TOTALS }); // one per test: starting an engine costs a second or two
    expect(await names(engine), why).toEqual(await names(await byHourOnly));
  }

  // 2^32 ms are 49.7 days: a UInt32 of milliseconds wraps there.
  const LONG = 60 * DAY;
  const longRange = { projectId: 'p1', from: at(0), to: at(3 * HOUR - 1) };
  async function expectLongDurations(engine: ClickHouseEngine): Promise<void> {
    const { traces } = await engine.queryTraces({ ...longRange, sortBy: 'duration' });
    expect(traces.map((t) => [t.traceId, t.durationMs])).toEqual([['long', LONG], ['short', 5_000]]);
    expect((await engine.queryTraces({ ...longRange, minDurationMs: LONG })).traces.map((t) => t.traceId)).toEqual(['long']);
    expect((await engine.queryTraces({ ...longRange, maxDurationMs: 6_000 })).traces.map((t) => t.traceId)).toEqual(['short']);
    expect((await engine.queryTraces(longRange)).traces.map((t) => t.durationMs).sort((a, b) => a - b)).toEqual([5_000, LONG]);
    expect((await engine.getTraceById('long', 'p1'))?.durationMs).toBe(LONG);
    expect(await engine.getTraceStats(longRange)).toMatchObject({ total: 2, maxDurationMs: LONG, avgDurationMs: (LONG + 5_000) / 2 });
    expect(await engine.getTraceStats({ ...longRange, error: false })).toMatchObject({ total: 2, maxDurationMs: LONG });
  }
  const longTraces = () => [partial('long', 10, 10 + LONG), partial('short', HOUR, HOUR + 5_000)];

  it('a trace longer than 49.7 days reads with its duration, from the traces and from the totals', async () => {
    const engine = await start({ tracesByHourOptions: { ...FAST, totals: QUICK } });
    await engine.upsertTraces(longTraces());
    await expectLongDurations(engine);
    await expectLongDurations(await plain());
    // Its hour is not answered by totals, the others are.
    await expect.poll(() => totalled(0, 3 * HOUR - 1), { timeout: slow(30_000), interval: 200 }).toEqual([1, 2]);
    await expectLongDurations(engine);
  }, slow(60_000));

  it('an existing install reads long durations without rewriting its traces', async () => {
    const first = await start({ tracesByHourOptions: { ...FAST, totals: QUICK } });
    await first.upsertTraces(longTraces());
    await closeAll();
    await command(`ALTER TABLE traces MODIFY COLUMN duration_ms UInt32 ALIAS toUInt32(greatest(0, dateDiff('millisecond', start_time, end_time)))`);
    const parts = () => rows(`SELECT name, modification_time FROM system.parts WHERE database = currentDatabase() AND table = 'traces' AND active ORDER BY name`);
    const before = await parts();
    const touches = await count(HOURLY_TOUCHED);

    const engine = await start({ tracesByHourOptions: { ...FAST, totals: QUICK } });
    expect(await rows(`SELECT type FROM system.columns WHERE database = currentDatabase() AND table = 'traces' AND name = 'duration_ms'`)).toEqual([{ type: 'UInt64' }]);
    expect(await count('system.mutations', `database = currentDatabase() AND table = 'traces'`)).toBe(0);
    expect(await parts()).toEqual(before);
    // The totals of its hour, counted by the version before, are counted again.
    expect(await count(HOURLY_TOUCHED)).toBeGreaterThan(touches);
    await expectLongDurations(engine);
  }, slow(60_000));

  it('a span longer than 49.7 days reads with its duration', async () => {
    const engine = await start();
    await engine.ingestSpans([{
      time: at(0), spanId: 'a', traceId: 'long', projectId: 'p1', serviceName: 'api', operationName: 'job',
      startTime: at(0), endTime: at(LONG), durationMs: LONG,
    }, {
      time: at(1), spanId: 'b', traceId: 'long', projectId: 'p1', serviceName: 'api', operationName: 'job',
      startTime: at(1), endTime: at(1 + LONG), durationMs: LONG, durationUs: LONG * 1000,
    }]);
    await expect.poll(async () => (await engine.getSpansByTraceId('long', 'p1')).map((s) => s.durationMs), { timeout: slow(10_000) }).toEqual([LONG, LONG]);
  });

  it('totals answer the whole hours of a range as traces does, for any filter, order and page', async () => {
    const engine = await start();
    const partials = randomPartials(41, 400);
    while (partials.length > 0) await engine.upsertTraces(partials.splice(0, 80));
    await allTotalled(-DAY, 10 * DAY, ['p1', 'p2']);
    await expectSameAsTraces(engine);
    const whole = { projectId: 'p1', from: at(0), to: at(5 * DAY - 1) };
    expect(await rowsRead(HOURLY, async () => {
      await engine.getTraceStats(whole);
      await engine.getTraceStats({ ...whole, rootServiceName: 'web', error: true });
      await engine.getTraceVolume({ ...whole, bucketSeconds: 3600 });
      await engine.getTraceFacets(whole);
    })).toBe(0);
    const off = await start({ tracesByHour: false });
    expect(await rowsRead('traces', () => off.getTraceStats(whole))).toBeGreaterThan(0);
    const from = await plain();
    for (const range of [whole, { projectId: ['p1', 'p2'], from: at(3.3 * HOUR), to: at(3.7 * DAY) }]) {
      for (const bucketSeconds of [3600, 7200, 86_400]) {
        expect(await engine.getTraceVolume({ ...range, bucketSeconds })).toEqual(await from.getTraceVolume({ ...range, bucketSeconds }));
      }
      for (const filter of [{}, { sortOrder: 'asc' as const }, { error: true }, { serviceName: ['db', 'queue'], rootServiceName: 'web' }, { operationExact: 'job', sortOrder: 'asc' as const }]) {
        const { traces: all, total } = await from.queryTraces({ ...range, ...filter, limit: 1_000 });
        for (const [limit, offset] of [[7, 0], [50, 3], [30, 100], [10, Math.max(0, total - 4)], [10, total], [0, 0], [1_000, 0]]) {
          const page = await engine.queryTraces({ ...range, ...filter, limit, offset });
          expect(page, JSON.stringify({ filter, limit, offset })).toMatchObject({ total, hasMore: offset + page.traces.length < total });
          expect(page.traces).toEqual(all.slice(offset, offset + limit));
        }
      }
    }
  }, slow(90_000));

  /**
   * After an arrival: no hour that changed is answered by its total, and what
   * else was taken out is at most the other hours of the same trace. All of
   * those are touched when a record is slow, or a partial was stored while it
   * ran: they are counted again, nothing is wrong meanwhile.
   */
  function expectOut(answered: number[], hours: number[], changed: number[], ofTrace: number[], why: string): void {
    const out = hours.filter((h) => !answered.includes(h));
    expect(out, why).toEqual(expect.arrayContaining(changed));
    expect(out.filter((h) => !changed.includes(h) && !ofTrace.includes(h)), why).toEqual([]);
  }

  it('a late partial takes the hours it changes out of the totals before the next read', async () => {
    const engine = await start({ tracesByHourOptions: { ...FAST, totals: { ...QUICK, quietMs: 1_500 } } });
    await engine.upsertTraces(Array.from({ length: 20 }, (_, h) => [
      partial(`t${h}`, h * HOUR, h * HOUR + 5), partial(`u${h}`, h * HOUR + 9, h * HOUR + 20, { projectId: 'p2' }),
    ]).flat());
    const hours = Array.from({ length: 20 }, (_, h) => h);
    const range = { projectId: 'p1', from: at(0), to: at(20 * HOUR - 1) };
    /** The hours each trace of a case has partials in. */
    const hoursOf = new Map<string, Set<number>>([['t3', new Set([3])], ['t5', new Set([5])], ['t10', new Set([10])]]);
    const cases: [string, TraceRecord, number[]][] = [
      ['same hour', partial('t3', 3 * HOUR, 3 * HOUR + 999, { error: true }), [3]],
      ['new trace', partial('new', 4 * HOUR, 4 * HOUR + 7), [4]],
      ['a later hour', partial('t5', 7 * HOUR, 7 * HOUR + 5), [5, 7]],
      ['an earlier hour', partial('t10', 8 * HOUR, 8 * HOUR + 5), [8, 10]],
      // Known to be split since: only the hour it starts in can change.
      ['a split trace goes on', partial('t5', 7 * HOUR + 10, 7 * HOUR + 50), [5]],
      ['and on, in a new hour', partial('t5', 12 * HOUR, 12 * HOUR + 50), [5, 12]],
      ['a split trace starts earlier', partial('t5', 2 * HOUR, 2 * HOUR + 5), [2, 5, 7, 12]],
    ];
    for (const [name, late, touched] of cases) {
      await allTotalled(0, 20 * HOUR);
      const before = await engine.getTraceStats(range);
      await engine.upsertTraces([late]);
      const of = hoursOf.get(late.traceId) ?? new Set<number>();
      hoursOf.set(late.traceId, of.add(traceHour(late.startTime.getTime()) - traceHour(BASE)));
      expectOut(await totalled(0, 20 * HOUR - 1), hours, touched, [...of], name);
      expect(await totalled(0, 20 * HOUR - 1, ['p2']), name).toEqual(hours);
      expect(await engine.getTraceStats(range), name).not.toEqual(before);
      await expectSameTotals(engine, 0, 20 * HOUR - 1, name);
      await allTotalled(0, 20 * HOUR);
      await expectSameTotals(engine, 0, 20 * HOUR - 1, name);
    }
  }, slow(120_000));

  it.each([
    ['a record in time touches the hours that changed', 0, [5, 12]],
    ['a slow record touches the other hours of the trace too, and no more', 1_300, [5, 7, 12]],
  ] as [string, number, number[]][])('%s', async (_name, delay, expected) => {
    // Quiet for 1.5 s: a record that takes more than 1.2 s counts as slow.
    const options = { totals: { ...QUICK, quietMs: 1_500 } };
    const engine = await start({ tracesByHourOptions: { ...FAST, ...options } });
    (engine as any).tracesByHour.stop(); // every step is taken here
    const writer = await plain();
    const hours = Array.from({ length: 20 }, (_, h) => h);
    await writer.upsertTraces(hours.map((h) => partial(`t${h}`, h * HOUR, h * HOUR + 5)));
    await writer.upsertTraces([partial('t5', 7 * HOUR, 7 * HOUR + 5)]);
    const keeper = byHour(options);
    await expect.poll(async () => { await keeper.pass(); return (await totalled(0, 20 * HOUR)).length; }, { timeout: slow(30_000), interval: 200 }).toBe(20);
    await command(`TRUNCATE TABLE ${HOURLY_NEW} SYNC`); // only the arrival below is looked at

    await writer.upsertTraces([partial('t5', 12 * HOUR, 12 * HOUR + 50)]);
    await byHour(options, runner({
      command: async (query, query_params) => {
        if (query.startsWith(`INSERT INTO ${HOURLY_SPLIT}`)) await new Promise((r) => setTimeout(r, delay));
        await command(query, query_params);
      },
    })).settle();

    const answered = await totalled(0, 20 * HOUR - 1);
    const out = hours.filter((h) => !answered.includes(h));
    // A server so slow that the quick record is slow too takes hour 7 out, which is right as well.
    if (delay === 0 && out.length === 3) expect(out).toEqual([5, 7, 12]);
    else expect(out).toEqual(expected);
    expectOut(answered, hours, [5, 12], [5, 7, 12], _name);
    await expectSameTotals(engine, 0, 20 * HOUR - 1, _name);
  }, slow(60_000));

  it('stays right while partials of any age arrive and the hours are counted again and again', async () => {
    const engine = await start({ tracesByHourOptions: { ...FAST, totals: QUICK } });
    const partials = randomPartials(42, 500);
    let answered = 0;
    for (let round = 0; partials.length > 0; round++) {
      await engine.upsertTraces(partials.splice(0, 20 + (round % 4) * 20));
      if (round % 3 === 0) await new Promise((r) => setTimeout(r, 500));
      answered += (await totalled(-HOUR, 7 * DAY, ['p1', 'p2'])).length;
      await expectSameTotals(engine, -HOUR, 7 * DAY, `round ${round}`);
    }
    expect(answered).toBeGreaterThan(1_000); // or this proved nothing about totals
  }, slow(120_000));

  it('no total is left behind by writers, readers, counting processes and deletes at the same time', async () => {
    const options = { ...FAST, graceMs: 1_000, totals: { ...QUICK, quietMs: 1_500 } };
    const readers = [await start({ tracesByHourOptions: options }), await start({ tracesByHourOptions: options })];
    const partials = randomPartials(43, 1_200);
    let writing = true;
    const writers = [1, 2, 3].map(async () => {
      const writer = await plain();
      while (partials.length > 0) {
        await writer.upsertTraces(partials.splice(0, 12));
        await new Promise((r) => setTimeout(r, 60));
      }
    });
    const reading = readers.map(async (reader) => {
      while (writing) await reader.getTraceStats({ projectId: 'p1', from: at(DAY), to: at(5 * DAY) });
    });
    await new Promise((r) => setTimeout(r, 3_000));
    await readers[0].deleteSpansByTimeRange({ projectId: 'p1', from: new Date(0), to: at(0.4 * DAY) });
    await Promise.all(writers);
    writing = false;
    await Promise.all(reading);
    // Partials of one trace written by several writers at once: which root or service name a trace shows follows the
    // order of the flushes in `traces` and their clock in the tables by hour, which may differ (older than the totals).
    // So the names are compared with the by-hour read without totals, the counts with `traces`.
    const byHourOnly = await start({ tracesByHourOptions: NO_TOTALS });
    const range = { projectId: ['p1', 'p2'], from: at(DAY), to: at(8 * DAY) };
    const counts = (e: ClickHouseEngine) => Promise.all([e.getTraceStats(range), e.getTraceVolume({ ...range, bucketSeconds: 3600 }), e.getTraceStats({ ...range, error: true })]);
    const names = (e: ClickHouseEngine) => e.getTraceFacets(range);
    expect(await counts(readers[1]), 'at once').toEqual(await counts(await plain()));
    expect(await names(readers[1]), 'at once').toEqual(await names(byHourOnly));
    await allTotalled(DAY, 8 * DAY, ['p1', 'p2']);
    expect(await counts(readers[0]), 'counted').toEqual(await counts(await plain()));
    expect(await names(readers[0]), 'counted').toEqual(await names(byHourOnly));
    await readers[0].dropOlderThan(at(-30 * DAY)); // nor does the nightly check find one
    expect(await totalled(DAY, 8 * DAY, ['p1', 'p2'])).toHaveLength(7 * 24);
  }, slow(120_000));

  // The touch of an arrival and the record of its splits are two statements: a
  // partial stored between them is recorded by the second, unseen by the first.
  it.each([
    ['a partial of a new hour that arrives while splits are recorded leaves no total behind', false],
    ['nor does it when the parts of new traces are merged meanwhile', true],
  ] as [string, boolean][])('%s', async (_name, merged) => {
    // As in real life, where a record takes far less than the quiet time of an hour: the touch again of a slow one stays out of it.
    const patient = { totals: { ...QUICK, quietMs: 600_000 } };
    const engine = await start({ tracesByHourOptions: { ...FAST, ...patient } });
    (engine as any).tracesByHour.stop(); // every step is taken here
    const writer = await plain();
    const hour = (h: number) => traceHour(BASE + h * HOUR);
    const range = { projectId: 'p1', from: at(0), to: at(10 * HOUR - 1) };
    const keeper = byHour({ totals: QUICK });
    await writer.upsertTraces([partial('x', HOUR, HOUR + 5), partial('y', 5 * HOUR, 5 * HOUR + 5)]);
    await expect.poll(async () => { await keeper.pass(); return (await totalled(0, 10 * HOUR)).length; }, { timeout: slow(30_000), interval: 200 }).toBe(10);

    // Nothing of y is left to look at: merged into a later part it would touch hour 5 again, by chance.
    await command(`TRUNCATE TABLE ${HOURLY_NEW} SYNC`);
    await writer.upsertTraces([partial('x', HOUR + 10, HOUR + 20)]);
    // Something else arrived in hour 5: it is to be counted again, once it rests.
    await command(TOUCH_HOURS_SQL, { p: 'p1', hours: [hour(5)] });
    await new Promise((r) => setTimeout(r, 200));
    let arrived = false;
    let counted: unknown;
    const settling = byHour(patient, runner({
      command: async (query, query_params) => {
        if (!arrived && query.startsWith(`INSERT INTO ${HOURLY_SPLIT}`)) {
          arrived = true;
          // The trace goes on in hour 5, and a count of that hour runs before its split is recorded.
          await writer.upsertTraces([partial('x', 5 * HOUR + 10, 5 * HOUR + 20)]);
          await (byHour({ totals: QUICK }) as any).totals.keep(1, () => false);
          counted = await rows(`SELECT toString(argMax(traces, at)) AS n FROM ${HOURLY_TOTALS} WHERE project_id = 'p1' AND hour = ${hour(5)}`);
          // The part that settle() is looking at is gone before it can touch again.
          if (merged) await command(`OPTIMIZE TABLE ${HOURLY_NEW} FINAL`);
        }
        await command(query, query_params);
      },
    }));
    await settling.settle();
    expect(arrived).toBe(true);
    // The window was hit: hour 5 was counted with x as a trace that starts there.
    expect(counted).toEqual([{ n: '2' }]);
    await byHour(patient).settle(); // the arrival itself is looked at

    const truth = await (await plain()).getTraceStats(range);
    expect(truth.total).toBe(2);
    expect(await engine.getTraceStats(range), 'at once').toEqual(truth);
    await keeper.pass();
    await audit();
    expect(await engine.getTraceStats(range), 'after a count and an audit').toEqual(truth);
  }, slow(60_000));

  // Found by the review of the totals (chlist-review.md).

  it('after the nightly retention, a late partial earlier than the hours a trace has left does not move its start', async () => {
    const engine = await start();
    const byHourOnly = await start({ tracesByHourOptions: NO_TOTALS });
    await engine.upsertTraces([partial('x', 2 * HOUR, 2 * HOUR + 5), ...Array.from({ length: 11 }, (_, i) => partial(`n${i}`, (13 + i) * HOUR, (13 + i) * HOUR + 5))]);
    await engine.upsertTraces([partial('x', 18 * HOUR, 18 * HOUR + 5)]);
    await byHour().settle();
    await command('OPTIMIZE TABLE traces FINAL');
    await engine.dropOlderThan(at(11.1 * HOUR));
    await allTotalled(12 * HOUR, 24 * HOUR);
    await engine.upsertTraces([partial('x', 16 * HOUR, 16 * HOUR + 5)]);
    for (const step of ['late partial', 'counted again']) {
      if (step === 'counted again') await allTotalled(12 * HOUR, 24 * HOUR);
      await expectSameTotals(engine, 12 * HOUR, 24 * HOUR - 1, step);
      await expectSameTotals(engine, 16 * HOUR, 18 * HOUR - 1, step);
      await expectSameTotals(byHourOnly, 16 * HOUR, 18 * HOUR - 1, `${step}, by hour`);
    }
  }, slow(60_000));

  it.each(['project', 'all'])('a late partial of a trace that a delete of %s cut is counted in one hour only', async (scope) => {
    const engine = await start();
    await engine.upsertTraces([partial('t', 10 * HOUR, 10 * HOUR + 5), ...Array.from({ length: 10 }, (_, i) => partial(`n${i}`, (11 + i) * HOUR, (11 + i) * HOUR + 5))]);
    await engine.upsertTraces([partial('t', 14 * HOUR, 14 * HOUR + 5)]);
    await byHour().settle();
    if (scope === 'project') await engine.deleteSpansByTimeRange({ projectId: 'p1', from: new Date(0), to: at(10.5 * HOUR) });
    else await engine.dropOlderThan(at(10.5 * HOUR));
    await allTotalled(11 * HOUR, 20 * HOUR);
    await engine.upsertTraces([partial('t', 12 * HOUR, 12 * HOUR + 5)]);
    await expectSameTotals(engine, 11 * HOUR, 20 * HOUR - 1, 'at once');
    await allTotalled(11 * HOUR, 20 * HOUR);
    await expectSameTotals(engine, 11 * HOUR, 20 * HOUR - 1, 'counted again');
  }, slow(60_000));

  it('the nightly check finds an hour that reads as empty because its touch was lost', async () => {
    const engine = await start({ tracesByHourOptions: { ...FAST, totals: QUICK, auditMs: 1e12 } });
    await engine.upsertTraces([partial('a', 3 * HOUR, 3 * HOUR + 10)]);
    await allTotalled(0, 5 * HOUR);
    await command(`ALTER TABLE ${HOURLY_NEW} ADD CONSTRAINT broken CHECK 0`);
    await engine.upsertTraces([partial('b', 3 * HOUR + 5, 3 * HOUR + 10, { projectId: 'p2' })]);
    await command(`ALTER TABLE ${HOURLY_NEW} DROP CONSTRAINT broken`);
    await engine.dropOlderThan(at(-30 * DAY));
    await allTotalled(0, 5 * HOUR, ['p1', 'p2']);
    expect((await engine.getTraceStats({ projectId: 'p2', from: at(0), to: at(5 * HOUR - 1) })).total).toBe(1);
  }, slow(60_000));

  it('the live tail does not show a trace that the nightly retention cut as starting in its window', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('x', 10 * HOUR, 10 * HOUR + 5)]);
    await engine.upsertTraces([partial('x', 15 * HOUR + 5_000, 15 * HOUR + 5_005), partial('n', 15 * HOUR + 10_000, 15 * HOUR + 10_005)]);
    await byHour().settle();
    await command('OPTIMIZE TABLE traces FINAL');
    await engine.dropOlderThan(at(10.5 * HOUR));
    const window = { projectId: 'p1', from: at(15 * HOUR), to: at(15 * HOUR + 20_000), limit: 100 }; // a window of the live tail
    const { executionTimeMs: _, ...expected } = await (await plain()).queryTraces(window);
    expect(await engine.queryTraces(window)).toMatchObject(expected);
    expect(expected.traces.map((t) => t.traceId)).toEqual(['n']);
  }, slow(30_000));

  it('a partial that ends before it starts, deleted by its end, does not stay in the totals of its start', async () => {
    const engine = await start();
    await engine.upsertTraces([
      ...Array.from({ length: 10 }, (_, i) => partial(`n${i}`, (8 + i) * HOUR, (8 + i) * HOUR + 5)),
      partial('odd', 9 * HOUR, 9 * HOUR + 5, { endTime: new Date(60_000) }),
    ]);
    await allTotalled(7 * HOUR, 20 * HOUR);
    const odd = { projectId: 'p1', from: at(9 * HOUR), to: at(10 * HOUR - 1) };
    expect((await engine.getTraceStats(odd)).total).toBe(2);
    expect(await totalled(9 * HOUR, 10 * HOUR - 1)).toEqual([9]);
    await engine.deleteSpansByTimeRange({ projectId: 'p1', from: new Date(0), to: at(5.5 * HOUR) });
    expect(await count('traces', "trace_id = 'odd'")).toBe(0);
    await expectSameTotals(engine, 7 * HOUR, 20 * HOUR - 1, 'at once');
    await allTotalled(7 * HOUR, 20 * HOUR);
    await expectSameTotals(engine, 7 * HOUR, 20 * HOUR - 1, 'counted again');
  }, slow(60_000));

  it('the totals of a project purged under a count that died are gone with the next pass of any process', async () => {
    const engine = await start({ tracesByHourOptions: NO_TOTALS });
    await engine.upsertTraces([partial('a', 0, 10, { projectId: 'purged', rootOperationName: 'secret' }), partial('b', 0, 10)]);
    await byHour().settle();
    const dying = byHour({ totals: { ...QUICK, quietMs: 0 } }, runner({
      command: async (query, params) => {
        await command(query, params);
        if (query.startsWith(`INSERT INTO ${HOURLY_TOTALS}`) && Number(params?.p_h0) <= traceHour(BASE) && Number(params?.p_h0e) >= traceHour(BASE)) {
          await command(`CREATE TABLE held ENGINE = MergeTree ORDER BY hour AS SELECT * FROM ${HOURLY_TOTALS}`);
          await byHour().delete({ projectIds: ['purged'], ...ALL });
          await command(`INSERT INTO ${HOURLY_TOTALS} SELECT * FROM held`);
          await command('DROP TABLE held SYNC');
          throw new Error('the process died');
        }
      },
    }));
    await expect(dying.pass()).rejects.toThrow('the process died');
    expect(await count(HOURLY_TOTALS, "project_id = 'purged'")).toBe(1);
    await byHour({ totals: { ...QUICK, quietMs: 0 } }).pass();
    expect(await leftOf('purged')).toEqual([]);
  }, slow(60_000));

  it('a cut trace that goes on touches the hours it changes, not all of them', async () => {
    // A settle slower than half the quiet time touches every hour of what arrived, to be safe: so a quiet time as in production.
    const engine = await start({ tracesByHourOptions: { ...FAST, totals: { ...QUICK, quietMs: 5_000 } } });
    await engine.upsertTraces([partial('long', 2 * HOUR, 2 * HOUR + 5)]);
    for (let h = 3; h < 40; h++) await engine.upsertTraces([partial('long', h * HOUR, h * HOUR + 5)]);
    await byHour({ totals: { ...QUICK, quietMs: 5_000 } }).settle();
    await engine.deleteSpansByTimeRange({ projectId: 'p1', from: new Date(0), to: at(10.5 * HOUR) });
    await allTotalled(11 * HOUR, 40 * HOUR);
    const answered = async () => (await byHour({ totals: { ...QUICK, quietMs: 5_000 } }).read(
      { from: at(11 * HOUR), to: at(40 * HOUR - 1), projectIds: ['p1'] }, async () => 0, { details: false, read: async (plan) => plan.hours.size },
    ));
    const before = await answered();
    await engine.upsertTraces([partial('long', 39 * HOUR + 60_000, 39 * HOUR + 60_005)]);
    await byHour({ totals: { ...QUICK, quietMs: 5_000 } }).settle();
    // Only the hour it starts in, and the hour of the partial, stop being answered by their totals.
    expect(before - (await answered())).toBeLessThanOrEqual(2);
    await expectSameTotals(engine, 11 * HOUR, 40 * HOUR - 1);
  }, slow(120_000));

  it('a project whose count fails keeps no other project from being counted', async () => {
    const engine = await start({ tracesByHourOptions: NO_TOTALS });
    await engine.upsertTraces(['p1', 'p2', 'p3'].map((projectId) => partial(`a-${projectId}`, 3 * HOUR, 3 * HOUR + 5, { projectId })));
    const options = { totals: { ...QUICK, quietMs: 0 } };
    await byHour(options).pass();
    await engine.upsertTraces(['p1', 'p2', 'p3'].map((projectId) => partial(`b-${projectId}`, 3 * HOUR, 3 * HOUR + 5, { projectId })));
    await byHour().settle();
    const failing = byHour(options, runner({
      command: async (query, params) => {
        if (query.startsWith(`INSERT INTO ${HOURLY_TOTALS}`) && (params?.p_pids as string[] | undefined)?.includes('p2')) throw new Error('memory limit');
        return command(query, params);
      },
    }));
    // A pass may end early on a loaded server; the next ones go on.
    await expect.poll(async () => {
      await failing.pass();
      return [await totalled(0, 5 * HOUR, ['p1']), await totalled(0, 5 * HOUR, ['p2']), await totalled(0, 5 * HOUR, ['p3'])].map((h) => h.includes(3));
    }, { timeout: slow(20_000), interval: 200 }).toEqual([true, false, true]);
  }, slow(60_000));

  it('the nightly retention looks for partials ending before they start only where they can be', async () => {
    const engine = await start({ tracesByHourOptions: NO_TOTALS });
    await fill();
    await byHour().settle();
    await command(`OPTIMIZE TABLE ${HOURLY} FINAL`);
    // The server clock may step back a little (Docker VM): a margin, and a pause so the margin holds no earlier statement.
    await new Promise((r) => setTimeout(r, 4_000));
    const [{ t0 }] = await rows<{ t0: string }>("SELECT toString(now64(6) - toIntervalSecond(2)) AS t0");
    await engine.dropOlderThan(at(DAY));
    await command('SYSTEM FLUSH LOGS');
    const touches = await rows<{ n: string }>(
      `SELECT read_rows AS n FROM system.query_log WHERE type = 'QueryFinish' AND current_database = '${DATABASE}'
       AND event_time_microseconds > '${t0}' AND query LIKE 'INSERT INTO ${HOURLY_TOUCHED}%' AND has(tables, '${DATABASE}.${HOURLY}')`,
    );
    // Before and after the delete. Of 600,000 rows over 30 days, the hours above the cut only where a granule ends before it: none.
    expect(touches).toHaveLength(2);
    for (const t of touches) expect(Number(t.n)).toBeLessThan(60_000);
  }, slow(60_000));

  it('a traces_hourly of a build before the index on end_time gets it', async () => {
    // its own pass must not bring the index back in between
    await start({ tracesByHourOptions: { ...FAST, passMs: 1e9 } });
    await settledDown();
    await command(`ALTER TABLE ${HOURLY} DROP INDEX end_min`);
    const indexed = async () => count('system.data_skipping_indices', `database = currentDatabase() AND table = '${HOURLY}' AND name = 'end_min'`);
    expect(await indexed()).toBe(0);
    await byHour().pass();
    expect(await indexed()).toBe(1);
  }, slow(30_000));

  it('reads of long ranges cost few statements, and short ranges and small projects no more than before', async () => {
    const writer = await start();
    await writer.upsertTraces(Array.from({ length: 48 }, (_, h) => partial(`t${h}`, h * HOUR, h * HOUR + 5)));
    await allTotalled(0, 48 * HOUR);
    await closeAll();
    await settledDown(); // no background statements from here on
    // Engines that only read: their one pass at start is over before anything is counted.
    const quiet = { ...FAST, passMs: 1e9, build: false };
    const engine = await start({ tracesByHourOptions: quiet });
    const small = await start({ tracesByHourOptions: { ...quiet, rowShare: 0.5 } });
    await settledDown();
    const statements = async (call: () => Promise<unknown>) => {
      const sent = async () => {
        await command('SYSTEM FLUSH LOGS');
        return Number((await rows<{ n: string }>(
          `SELECT count() AS n FROM system.query_log WHERE type = 'QueryFinish' AND current_database = '${DATABASE}' AND query NOT LIKE '%query_log%' AND query NOT LIKE 'SYSTEM%'`,
        ))[0].n);
      };
      const t0 = (await rows<{ t: string }>('SELECT toString(now64(6)) AS t'))[0].t;
      const before = await sent();
      await call();
      const n = (await sent()) - before;
      if (process.env.SHOW_STATEMENTS) console.log((await rows<{ q: string }>(`SELECT substring(replaceRegexpAll(query, '\\s+', ' '), 1, 140) AS q FROM system.query_log WHERE type = 'QueryFinish' AND current_database = '${DATABASE}' AND event_time_microseconds > '${t0}' AND query NOT LIKE '%query_log%' AND query NOT LIKE 'SYSTEM%' ORDER BY event_time_microseconds`)).map((r) => r.q).join('\n'));
      return n;
    };
    const long = { projectId: 'p1', from: at(30 * 60_000), to: at(47.5 * HOUR) };
    await engine.queryTraces(long); // each process looks once whether the tables of the totals are there
    expect(await statements(() => engine.queryTraces(long)), 'list').toBeLessThanOrEqual(6);
    expect(await statements(() => engine.getTraceStats(long)), 'stats').toBeLessThanOrEqual(5);
    expect(await statements(() => engine.getTraceFacets(long)), 'facets').toBeLessThanOrEqual(5);
    // An hour: as the by-hour read before the totals, usable, estimate, settle, count, page, usable.
    const hour = { projectId: 'p1', from: at(5 * HOUR + 1_000), to: at(6 * HOUR) };
    expect(await statements(() => engine.queryTraces(hour)), 'list of an hour').toBeLessThanOrEqual(6);
    expect(await statements(() => small.queryTraces(long)), 'small project').toBeLessThanOrEqual(4);
  }, slow(60_000));

  it('an hour with too many operations keeps its sums, and facets count its traces', async () => {
    const engine = await start();
    await engine.upsertTraces([
      ...Array.from({ length: 5_001 }, (_, i) => partial(`o${i}`, i, i + 5, { rootServiceName: 'web', rootOperationName: `GET /${i}` })), partial('b', HOUR, HOUR + 5),
    ]);
    await allTotalled(0, 5 * HOUR, ['p1'], false);
    expect(await totalled(0, 5 * HOUR - 1)).toEqual([1, 2, 3, 4]);
    await expectSameTotals(engine, 0, 5 * HOUR - 1);
  }, slow(60_000));

  it('deletes take the totals along, and a trace they cut moves to its new hour', async () => {
    const engine = await start();
    await engine.upsertTraces([
      ...Array.from({ length: 40 }, (_, h) => [partial(`t${h}`, h * HOUR, h * HOUR + 5), partial(`q${h}`, h * HOUR, h * HOUR + 5, { projectId: 'p2' })]).flat(),
      partial('cut', 2 * HOUR, 2 * HOUR + 5), partial('gone', 2 * HOUR, 2 * HOUR + 5, { projectId: 'purged', rootOperationName: 'secret' }),
    ]);
    await engine.upsertTraces([partial('cut', 30 * HOUR, 30 * HOUR + 5)]);
    await allTotalled(0, 40 * HOUR, ['p1', 'p2', 'purged']);
    const late = { projectId: 'p1', from: at(25 * HOUR), to: at(40 * HOUR - 1) };
    expect((await engine.getTraceStats(late)).total).toBe(15);
    await engine.deleteSpansByTimeRange({ projectId: 'p1', from: new Date(0), to: at(20.5 * HOUR) });
    expect((await engine.getTraceStats(late)).total).toBe(16);
    await expectSameTotals(engine, 25 * HOUR, 40 * HOUR - 1);
    await allTotalled(25 * HOUR, 40 * HOUR);
    expect((await engine.getTraceStats(late)).total).toBe(16);
    expect(await count(HOURLY_TOTALS, `project_id = 'p1' AND hour < ${traceHour(BASE) + 21}`)).toBe(0);
    expect(await totalled(0, 40 * HOUR - 1, ['p2'])).toHaveLength(40); // not its business

    await engine.deleteSpansByTimeRange({ projectId: 'purged', ...ALL });
    expect(await leftOf('purged')).toEqual([]);
    await engine.dropOlderThan(at(22 * HOUR));
    await expectSameTotals(engine, 25 * HOUR, 40 * HOUR - 1);
    await allTotalled(25 * HOUR, 40 * HOUR, ['p1', 'p2']);
    await expectSameTotals(engine, 25 * HOUR, 40 * HOUR - 1);
    expect(await count(HOURLY_TOTALS, `hour < ${traceHour(BASE) + 23}`)).toBe(0);
    expect(await leftOf('purged')).toEqual([]);
    await expectCleanMutations();
  }, slow(90_000));

  it.each(['before', 'during', 'after'])('a project purged %s the count of its hours leaves no total, and the hour is not taken for complete', async (when) => {
    const engine = await start({ tracesByHourOptions: NO_TOTALS });
    const secret = partial('a', 0, 10, { projectId: 'purged', rootOperationName: 'secret' });
    await engine.upsertTraces([secret, partial('b', 0, 10)]);
    await byHour().settle();
    let purged = false;
    const purge = async () => { purged = true; await byHour().delete({ projectIds: ['purged'], ...ALL }); };
    const counting = byHour({ totals: { ...QUICK, quietMs: 0 } }, runner({
      command: async (query, params) => {
        const mine = !purged && query.startsWith(`INSERT INTO ${HOURLY_TOTALS}`) && Number(params?.p_h0) <= traceHour(BASE) && Number(params?.p_h0e) >= traceHour(BASE);
        if (mine && when === 'before') await purge();
        await command(query, params);
        if (mine && when === 'after') await purge();
        if (mine && when === 'during') { // it had read the summaries, and writes once the purge is over
          expect(await count(HOURLY_TOTALS, "project_id = 'purged'")).toBe(1);
          await command(`CREATE TABLE held ENGINE = MergeTree ORDER BY hour AS SELECT * FROM ${HOURLY_TOTALS}`);
          await purge();
          await command(`INSERT INTO ${HOURLY_TOTALS} SELECT * FROM held`);
          await command('DROP TABLE held SYNC');
        }
      },
    }));
    await counting.pass();
    expect(purged).toBe(true);
    expect(await leftOf('purged')).toEqual([]);
    expect(await count(HOURLY_STATE, `step = 'totals' AND slot = ${traceHour(BASE)}`)).toBe(0);
    // Again within the hour: the floor stays the same, so nothing of the project is counted below it.
    await engine.upsertTraces([secret]);
    await expect.poll(async () => { await counting.pass(); return count(HOURLY_STATE, `step = 'totals' AND slot = ${traceHour(BASE)}`); }, { timeout: slow(10_000) }).toBeGreaterThan(0);
    expect(await count(HOURLY_TOTALS, "project_id = 'purged'")).toBe(0);
  }, slow(60_000));

  it('counts nothing while a delete on traces is held back, and everything after it', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('cut', 2 * HOUR, 2 * HOUR + 5), partial('b', 30 * HOUR, 30 * HOUR + 5)]);
    await engine.upsertTraces([partial('cut', 30 * HOUR, 30 * HOUR + 9)]);
    await allTotalled(25 * HOUR, 40 * HOUR);
    try {
      await command('SYSTEM STOP MERGES traces');
      await expect(byHour({ deleteWaitMs: 500 }).delete({ projectIds: ['p1'], from: new Date(0), to: at(20 * HOUR) })).rejects.toThrow('did not finish in time');
      await new Promise((r) => setTimeout(r, 2_000));
      expect(await totalled(25 * HOUR, 40 * HOUR - 1)).not.toContain(30);
    } finally {
      await command('SYSTEM START MERGES traces');
    }
    await allTotalled(25 * HOUR, 40 * HOUR);
    expect((await engine.getTraceStats({ projectId: 'p1', from: at(25 * HOUR), to: at(40 * HOUR) })).total).toBe(2);
    await expectSameTotals(engine, 25 * HOUR, 40 * HOUR - 1);
  }, slow(60_000));

  it('a lost write of the new keys, and a wrong total, are found by the checks', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('a', 0, 10), partial('b', 3 * HOUR, 3 * HOUR + 10)]);
    await audit();
    await allTotalled(0, 5 * HOUR);
    await command(`ALTER TABLE ${HOURLY_NEW} ADD CONSTRAINT broken CHECK 0`);
    await engine.upsertTraces([partial('a', 5, 70, { error: true })]);
    await command(`ALTER TABLE ${HOURLY_NEW} DROP CONSTRAINT broken`);
    await audit();
    await expectSameTotals(engine, 0, 5 * HOUR - 1);
    await allTotalled(0, 5 * HOUR);
    await expectSameTotals(engine, 0, 5 * HOUR - 1);

    await command(`INSERT INTO ${HOURLY_TOTALS} (project_id, hour, token, id, at, traces, detailed)
      SELECT project_id, hour, token, 7, now64(3), 99, 1 FROM ${HOURLY_TOTALS} FINAL WHERE project_id = 'p1' AND hour = ${traceHour(BASE) + 3}`);
    const range = { projectId: 'p1', from: at(0), to: at(5 * HOUR - 1) };
    expect((await engine.getTraceStats(range)).total).toBe(100);
    await engine.dropOlderThan(at(-30 * DAY));
    expect((await engine.getTraceStats(range)).total).toBe(2);
  }, slow(60_000));

  it('a poll of the live tail is two statements, and knows a trace that started before its window', async () => {
    const engine = await start({ tracesByHourOptions: { ...FAST, passMs: 1e9 } });
    const from = await plain();
    const window = { projectId: 'p1', from: at(5 * HOUR - 2_000), to: at(5 * HOUR + 5_000), limit: 100 };
    const statements = async (call: () => Promise<unknown>) => {
      const sent = async () => {
        await command('SYSTEM FLUSH LOGS');
        return Number((await rows<{ n: string }>(
          `SELECT count() AS n FROM system.query_log WHERE type = 'QueryFinish' AND current_database = '${DATABASE}' AND query_kind = 'Select' AND query NOT LIKE '%query_log%'`,
        ))[0].n);
      };
      const before = await sent();
      await call();
      return (await sent()) - before;
    };
    await engine.upsertTraces([partial('early', HOUR, HOUR + 5), partial('tail', 5 * HOUR - 1_000, 5 * HOUR - 900), partial('p2', 5 * HOUR, 5 * HOUR + 1, { projectId: 'p2' })]);
    expect((await engine.queryTraces(window)).total).toBe(1);
    // Nobody has looked at these keys yet.
    await engine.upsertTraces([partial('early', 5 * HOUR, 5 * HOUR + 5), partial('tail', 5 * HOUR + 1_000, 5 * HOUR + 1_900, { error: true }), partial('other', 5 * HOUR + 1, 5 * HOUR + 2)]);
    let polled: unknown;
    expect(await statements(async () => { polled = await engine.queryTraces(window); })).toBe(2);
    const { executionTimeMs: _, ...expected } = await from.queryTraces(window);
    expect(polled).toMatchObject(expected);
    expect(expected.traces.map((t) => t.traceId)).toEqual(['other', 'tail']);
    for (const filter of [{ error: true }, { limit: 1 }, { sortOrder: 'asc' as const }, { minDurationMs: 100 }, { sortBy: 'duration' as const }, { offset: 1 }]) {
      const [a, b] = await Promise.all([engine, from].map((e) => e.queryTraces({ ...window, ...filter })));
      expect([a.traces, a.total, a.hasMore], JSON.stringify(filter)).toEqual([b.traces, b.total, b.hasMore]);
    }
    // A delete that reached the window, or a lost write in its hour, sends it to traces.
    await command(`INSERT INTO ${HOURLY_STATE} (step, name, value) VALUES ('gap', 'p1', ${traceHour(BASE) + 5})`);
    await command(`TRUNCATE TABLE ${HOURLY}`);
    expect((await engine.queryTraces(window)).total).toBe(2);
  }, slow(60_000));

  /** Statements this database received while `call` ran. */
  async function statementsOf(call: () => Promise<unknown>): Promise<number> {
    const sent = async () => {
      await command('SYSTEM FLUSH LOGS');
      return Number((await rows<{ n: string }>(
        `SELECT count() AS n FROM system.query_log WHERE type = 'QueryFinish' AND current_database = '${DATABASE}' AND query_kind = 'Select' AND query NOT LIKE '%query_log%'`,
      ))[0].n);
    };
    const before = await sent();
    await call();
    return (await sent()) - before;
  }

  it('a live tail window of minutes with few traces is read by key, one with many as any range', async () => {
    const engine = await start({ tracesByHourOptions: { ...FAST, passMs: 1e9 } });
    const from = await plain();
    const window = { projectId: 'p1', from: at(5 * HOUR - 4 * 60_000), to: at(5 * HOUR + 60_000), limit: 100 };
    await engine.upsertTraces([partial('early', HOUR, HOUR + 5), partial('a', 5 * HOUR - 60_000, 5 * HOUR - 59_000)]);
    await engine.upsertTraces([partial('early', 5 * HOUR + 1_000, 5 * HOUR + 2_000), partial('b', 5 * HOUR + 2_000, 5 * HOUR + 3_000, { error: true })]);
    const { executionTimeMs: _, ...expected } = await from.queryTraces(window);
    expect(expected.traces.map((t) => t.traceId)).toEqual(['b', 'a']);
    let got: unknown;
    await engine.queryTraces(window); // the first poll of a process also looks at the state before
    expect(await statementsOf(async () => { got = await engine.queryTraces(window); })).toBe(3); // count, window, state
    expect(got).toMatchObject(expected);
    const many = await start({ tracesByHourOptions: { ...FAST, passMs: 1e9, windowTraces: 1 } });
    await many.queryTraces(window); // each process looks once whether the tables of the totals are there
    expect(await statementsOf(async () => { got = await many.queryTraces(window); })).toBeGreaterThan(3);
    expect(got).toMatchObject(expected);
  }, slow(60_000));

  it('a live tail window of minutes is exact while its traces keep growing into the next hour', async () => {
    const engine = await start({ tracesByHourOptions: { ...FAST, graceMs: 2_000 } });
    const ids = Array.from({ length: 40 }, (_, i) => `g${i}`);
    await engine.upsertTraces(ids.map((id, i) => partial(id, 5 * HOUR - 3 * 60_000 + i * 1_000, 5 * HOUR - 3 * 60_000 + i * 1_000 + 5)));
    const window = { projectId: 'p1', from: at(5 * HOUR - 4 * 60_000), to: at(5 * HOUR + 4 * 60_000), limit: 100 };
    let writing = true;
    const writer = (async () => {
      const w = await plain();
      for (let n = 0; writing; n++) await w.upsertTraces(ids.slice(n % 4 * 10, n % 4 * 10 + 10).map((id) => partial(id, 5 * HOUR + 60_000 + n * 10, 5 * HOUR + 60_000 + n * 10 + 5)));
    })();
    const wrong: string[] = [];
    for (let i = 0; i < 25; i++) {
      const { total, traces } = await engine.queryTraces(window);
      const early = traces.filter((t) => t.startTime.getTime() >= at(5 * HOUR).getTime()).length;
      if (total !== 40 || new Set(traces.map((t) => t.traceId)).size !== 40 || early > 0) wrong.push(`total ${total}, ${traces.length} rows, ${early} with a later start`);
    }
    writing = false;
    await writer;
    expect(wrong).toEqual([]);
  }, slow(60_000));

  // --------------------------------------------------------------------------
  // Upgrade, crashes and the setting
  // --------------------------------------------------------------------------

  it('an existing install reads by hour from the build on, with writes going on all the time', async () => {
    const old = await existingInstall([...randomPartials(2, 250), partial('future', 6 * DAY, 6 * DAY + 5)]);
    const during = randomPartials(3, 150);
    let building = true;
    const writer = (async () => {
      for (let n = 0; building; n++) {
        // Late partials of old traces in the same, an earlier and a later hour, and new traces.
        await old.upsertTraces([
          partial('s2-t1', n * 1000, n * 1000 + 10), partial(`s2-t${10 + n}`, (30 - n) * HOUR, (30 - n) * HOUR + 10, { error: true }),
          partial(`s2-t${100 + n}`, 4 * DAY + n * HOUR, 5 * DAY), ...during.splice(0, 10),
        ]);
      }
    })();
    const engine = await start({ tracesByHourOptions: UPGRADE });
    building = false;
    await writer;
    await engine.upsertTraces([...during, partial('s2-t2', 7 * DAY, 7 * DAY + 1), partial('s2-t3', -HOUR, 0), partial('n', 7 * DAY, 7 * DAY + 1)]);
    expect(await usesByHour(7 * DAY, 8 * DAY)).toBe(true);
    expect(await usesByHour(DAY - 1, DAY + 1)).toBe(false);
    // A trace stored before that starts after the build: only its hour is not used.
    expect(await usesByHour(6 * DAY, 6 * DAY + 1)).toBe(false);
    await expectSameAsTraces(engine);
    expect((await engine.queryTraces({ projectId: 'p1', from: at(7 * DAY), to: at(8 * DAY) })).traces.map((t) => t.traceId)).toEqual(['n']);
    expect(await tables('traces_%')).toEqual(COMPLETE);
  }, slow(60_000));

  it('the default first hour is the one after the build', async () => {
    await existingInstall([partial('a', 0, 10)]);
    const [before] = await rows<{ h: number }>('SELECT intDiv(toUnixTimestamp(now()), 3600) AS h');
    expect(await byHour({ firstHour: undefined }).build()).toBe(true);
    const [ready] = await rows<{ value: string }>(`SELECT value FROM ${HOURLY_STATE} WHERE step = 'ready'`);
    expect(Number(ready.value) - Number(before.h)).toBeGreaterThanOrEqual(1);
    expect(Number(ready.value) - Number(before.h)).toBeLessThanOrEqual(2);
  });

  /** Runs `act` in place of the n-th statement of a build that changes something; counts them. */
  const interrupted = (n: number, act: () => Promise<void>) => {
    const seen = { statements: 0 };
    const run = runner({
      command: async (query, params) => {
        if (++seen.statements === n) await act();
        return command(query, params);
      },
    });
    return { seen, run };
  };
  const statementsOfBuild = async () => {
    const whole = interrupted(-1, async () => undefined);
    await byHour(UPGRADE, whole.run).build();
    expect(whole.seen.statements).toBeGreaterThan(20);
    return whole.seen.statements;
  };

  /** Every third statement, and each of the last six; a stride of 1 visits them all. */
  const sweep = (statements: number) => Array.from({ length: statements }, (_, i) => i + 1).filter((n) => n % 3 === 1 || n > statements - 6);

  it('a crash before any statement of a build stops no insert and no delete, and is recovered', async () => {
    await existingInstall([partial('x', 0, 1)]);
    const statements = await statementsOfBuild();
    for (const n of sweep(statements)) {
      const where = `before statement ${n} of ${statements}`;
      await closeAll();
      await settledDown(); // the engines of the last round may still end a pass, and a build there would hold the lock
      await empty();
      const old = await existingInstall([...randomPartials(4, 20), partial('gone', 2 * DAY, 2 * DAY + 1, { projectId: 'purged' })]);
      let dead = false;
      const crash = () => { if (dead) throw new Error('crashed'); };
      const dying = interrupted(n, async () => { dead = true; crash(); });
      const build = byHour(UPGRADE, {
        rows: async (query, params) => { crash(); return rows(query, params); },
        command: async (query, params) => { crash(); return dying.run.command(query, params); },
      });
      await build.build().catch(() => undefined);
      await expectWritable(where);
      await byHour(UPGRADE).delete({ projectIds: ['purged'], ...ALL });
      expect(await leftOf('purged'), where).toEqual([]);

      const next = byHour({ ...UPGRADE, staleMs: -1 }); // the lock of a dead process is old by then
      await next.pass();
      if (process.env.DUMP_ON_DIFFERENCE && !(await next.ready())) {
        console.log(where, 'tables', await tables(), 'state', JSON.stringify(await rows(`SELECT * FROM ${HOURLY_STATE}`).catch(String)),
          'lock', JSON.stringify(await rows("SELECT comment, metadata_modification_time FROM system.tables WHERE database = currentDatabase() AND name = 'traces_hourly_lock'")),
          'running', JSON.stringify(await rows("SELECT elapsed, substring(query, 1, 120) AS q FROM system.processes WHERE current_database = currentDatabase()")));
        try { await next.build(); } catch (err) { console.log('build again:', String(err)); }
      }
      expect(await next.ready(), where).toBe(true);
      await old.upsertTraces(randomPartials(5, 20));
      const engine = await start({ tracesByHourOptions: UPGRADE });
      expect(await everyTrace(engine), where).toEqual(await everyTrace(old));
      await engine.deleteSpansByTimeRange({ projectId: 'p1', ...ALL });
      expect(await leftOf('p1'), where).toEqual([]);
      expect((await tables('traces_%')).filter((t) => t !== HOURLY_LOCK), where).toEqual(COMPLETE);
    }
    await expectCleanMutations();
  }, slow(400_000));

  it('a builder frozen before any statement, overtaken by another build, leaves no view without a table and no wrong read', async () => {
    const old = await existingInstall(randomPartials(6, 40));
    const statements = await statementsOfBuild();
    for (const n of sweep(statements)) {
      const where = `frozen before statement ${n} of ${statements}`;
      await command(`TRUNCATE TABLE ${HOURLY_STATE}`);
      const frozen = interrupted(n, async () => {
        const other = byHour({ ...UPGRADE, staleMs: -1 });
        await other.build();
        expect(await other.ready(), where).toBe(true);
        await old.upsertTraces([partial(`z${n}`, 2 * DAY + n, 2 * DAY + n + 1), partial(`z${n}`, 3 * DAY, 3 * DAY + 1)]);
      });
      await byHour(UPGRADE, frozen.run).build().catch(() => undefined);
      await expectWritable(where);
      const engine = new ClickHouseEngine(CONFIG, { insertFlushMs: 50, traceSummaryFlushMs: 0, autoRepartition: false, tracesByHourOptions: { ...UPGRADE, passMs: 1e9, build: false } });
      engines.push(engine);
      await engine.connect();
      await engine.initialize();
      expect(await everyTrace(engine), where).toEqual(await everyTrace(old));
    }
  }, slow(400_000));

  it('a build that keeps failing leaves empty tables without views, spaces its attempts out and blocks nothing', async () => {
    await existingInstall(randomPartials(7, 60));
    let attempts = 0;
    const failing = byHour({ ...UPGRADE, retryMs: 200 }, runner({
      command: async (query, params) => {
        if (query.includes(`INSERT INTO ${HOURLY_KEYS}`)) { attempts++; throw new Error('No space left on device'); }
        return command(query, params);
      },
    }));
    const running = failing.maintain();
    await expect.poll(() => attempts, { timeout: slow(10_000) }).toBeGreaterThanOrEqual(2);
    const before = attempts;
    await byHour().delete({ projectIds: ['p2'], ...ALL });
    expect(await leftOf('p2')).toEqual([]);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(attempts - before).toBeLessThanOrEqual(3); // 200, 400, 800 ms and so on, not every pass
    failing.stop();
    await running;
    expect(await tables('%_mv')).toEqual([]);
    for (const table of DATA) expect(await count(table), table).toBe(0);
    await expectWritable();
    expect(await usesByHour(2 * DAY, 3 * DAY)).toBe(false);
  }, slow(30_000));

  it('a process that stops during a build cleans up after itself', async () => {
    await existingInstall(randomPartials(23, 20));
    const engine = new ClickHouseEngine(CONFIG, { insertFlushMs: 50, traceSummaryFlushMs: 0, autoRepartition: false, tracesByHourOptions: { ...UPGRADE, settleMs: 60_000 } });
    engines.push(engine);
    await engine.connect();
    await engine.initialize();
    await expect.poll(() => tables('traces%_mv'), { timeout: slow(10_000) }).toEqual([...VIEWS].sort());
    await engine.disconnect();
    expect(await tables('traces%_mv')).toEqual([]);
    expect(await tables(HOURLY_LOCK)).toEqual([]);
    expect(await everyTrace(await start({ tracesByHourOptions: UPGRADE }))).toEqual(await everyTrace(await plain()));
  }, slow(30_000));

  it('several processes starting at once end with one build', async () => {
    const old = await existingInstall(randomPartials(8, 100));
    const started = Promise.all([1, 2, 3, 4].map(() => start({ tracesByHourOptions: UPGRADE })));
    const during = randomPartials(9, 60);
    while (during.length > 0) await old.upsertTraces(during.splice(0, 20));
    for (const engine of await started) expect(await everyTrace(engine)).toEqual(await everyTrace(old));
    expect(await count(HOURLY_STATE, "step = 'ready'")).toBe(1);
  }, slow(60_000));

  it('the setting only chooses the read path', async () => {
    const off = await start({ tracesByHour: false });
    await off.upsertTraces(randomPartials(10, 20));
    expect(await tables('traces_%')).toEqual([]); // and creates nothing
    const on = await start({ tracesByHourOptions: NO_TOTALS });
    const id = async () => (await rows<{ name: string }>(`SELECT name FROM ${HOURLY_STATE} WHERE step = 'ready'`))[0]?.name;
    const build = await id();
    for (let i = 0; i < 3; i++) {
      const again = await start({ tracesByHour: false });
      await again.upsertTraces(randomPartials(11 + i, 20));
      expect(await rowsRead(HOURLY, () => again.getTraceStats({ projectId: 'p1', from: at(0), to: at(DAY) }))).toBe(0);
      expect(await everyTrace(on)).toEqual(await everyTrace(again));
      await again.disconnect();
    }
    expect(await id()).toBe(build);
    expect(await tables('traces_%')).toEqual(COMPLETE);
    // Deletes of a process with the setting off reach them too.
    await off.deleteSpansByTimeRange({ projectId: 'p2', ...ALL });
    expect(await leftOf('p2')).toEqual([]);
  }, slow(60_000));

  it('drops what the unreleased first versions left', async () => {
    await existingInstall([partial('a', 0, 10)]);
    await command('CREATE TABLE traces_by_hour (project_id String) ENGINE = MergeTree ORDER BY project_id');
    await command('CREATE MATERIALIZED VIEW traces_by_hour_mv TO traces_by_hour AS SELECT project_id FROM traces');
    await command('CREATE TABLE traces_by_hour_snapshot AS traces');
    await start();
    expect(await tables('traces_by_hour%')).toEqual([]);
    await expectWritable();
  }, slow(20_000));

  // --------------------------------------------------------------------------
  // Lost writes
  // --------------------------------------------------------------------------

  it('start times over hundreds of months in one flush hide no trace of another project', async () => {
    // The flush of a real install: both calls return before it, and end up in one insert.
    const engine = await start({ traceSummaryFlushMs: 500 });
    const months = Array.from({ length: 300 }, (_, i) => {
      const startTime = new Date(Date.UTC(1990, i, 2));
      return partial(`m${i}`, 0, 0, { projectId: 'evil', startTime, endTime: new Date(startTime.getTime() + 5) });
    });
    await Promise.all([engine.upsertTraces(months), engine.upsertTraces([partial('good', 0, 10, { projectId: 'p2' })])]);
    await expect.poll(() => count('traces', "project_id = 'p2'"), { timeout: slow(10_000) }).toBe(1);
    expect(await usesByHour(0, HOUR, 'p2')).toBe(true);
    expect((await engine.getTraceStats({ projectId: 'p2', from: at(0), to: at(HOUR) })).total).toBe(1);
    expect((await engine.getTraceStats({ projectId: 'evil', from: new Date(Date.UTC(1990, 0, 1)), to: new Date(Date.UTC(2020, 0, 1)) })).total).toBe(300);
  }, slow(30_000));

  it.each([HOURLY, HOURLY_KEYS, HOURLY_NEW])('a lost write of %s fails no insert, and the audit finds it', async (table) => {
    const engine = await start();
    await engine.upsertTraces([partial('split', 0, 10), partial('other', 0, 10, { projectId: 'p2' })]);
    await audit();
    const held = await count(table);
    await command(`ALTER TABLE ${table} ADD CONSTRAINT broken CHECK 0`);
    // The real path: no error reaches the writer.
    await engine.upsertTraces([partial('new', 8 * HOUR, 8 * HOUR + 5), partial('split', 5 * HOUR, 5 * HOUR + 10, { error: true })]);
    await command(`ALTER TABLE ${table} DROP CONSTRAINT broken`);
    expect(await count('traces', "trace_id = 'new'")).toBe(1);
    expect(await count(table)).toBeLessThanOrEqual(held);

    await audit();
    expect(await everyTrace(engine)).toEqual(await everyTrace(await plain()));
    // The other hours and projects stay by hour.
    expect(await usesByHour(0, HOUR, 'p2')).toBe(true);
    expect(await usesByHour(20 * HOUR, 22 * HOUR)).toBe(true);
    if (table !== HOURLY_NEW) expect([await usesByHour(0, HOUR), await usesByHour(8 * HOUR, 8 * HOUR + 1)]).toEqual([false, false]);
  }, slow(30_000));

  it('the nightly check finds a lost write that only extended known traces', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('a', 0, 10, { spanCount: 9 }), partial('b', 2 * DAY, 2 * DAY + 10)]);
    await command(`ALTER TABLE ${HOURLY} ADD CONSTRAINT broken CHECK 0`);
    await engine.upsertTraces([partial('a', 5, 20)]);
    await command(`ALTER TABLE ${HOURLY} DROP CONSTRAINT broken`);
    await audit();
    await engine.dropOlderThan(at(-30 * DAY));
    expect(await usesByHour(0, HOUR)).toBe(false);
    expect(await usesByHour(2 * DAY, 3 * DAY)).toBe(true);
    expect(await everyTrace(engine)).toEqual(await everyTrace(await plain()));
  }, slow(20_000));

  it('the checks change nothing when everything is right', async () => {
    const engine = await start();
    const partials = randomPartials(14, 200);
    while (partials.length > 0) await engine.upsertTraces(partials.splice(0, 50));
    await audit();
    await engine.dropOlderThan(at(-30 * DAY));
    expect(await count(HOURLY_STATE, "step = 'gap'")).toBe(0);
  }, slow(20_000));

  it('an audit costs what arrived, not the table', async () => {
    const engine = await start({ tracesByHourOptions: NO_TOTALS });
    (engine as any).tracesByHour.stop(); // only the statements of the audits are counted
    await fill();
    await audit();
    // What arrives stays in parts of its own: merged with the old rows it would be read with them, which a slow server makes likely.
    await command('SYSTEM STOP MERGES traces');
    await engine.upsertTraces(Array.from({ length: 100 }, (_, i) => partial(`new-${i}`, 10 * DAY + i, 10 * DAY + i + 5)));
    for (const table of ['traces', HOURLY]) {
      const read = await rowsRead(table, async () => {
        if (table === 'traces') await audit();
        else await byHour({ auditMs: 0 }).audit(0); // a moment later: nobody asked for it, nothing new
      });
      // A few granules per statement of the audit (it reads the new part for its keys, splits and touches), not the 600,000 rows.
      expect(read, table).toBeLessThan(150_000);
    }
    // And one process does it for all.
    const audited = async () => (await rows<{ at: string }>(`SELECT at FROM ${HOURLY_STATE} FINAL WHERE step = 'audit'`))[0].at;
    const last = await audited();
    await Promise.all([1, 2, 3].map(() => byHour({ auditMs: 60_000 }).pass()));
    expect(await audited()).toBe(last);
  }, slow(60_000));

  it('a backlog too large to work off, or a replaced traces table, starts the tables again', async () => {
    const engine = await start();
    await engine.upsertTraces(randomPartials(15, 60));
    await engine.disconnect();
    const id = async () => (await rows<{ name: string }>(`SELECT name FROM ${HOURLY_STATE} WHERE step = 'ready'`))[0]?.name;
    const first = await id();
    await (await plain()).upsertTraces(randomPartials(16, 60));
    await byHour({ maxBacklog: 10, firstHour: traceHour(BASE + 2 * DAY) }).pass();
    const second = await id();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect(await everyTrace(await start())).toEqual(await everyTrace(await plain()));

    await command('TRUNCATE TABLE traces');
    await audit();
    expect(await id()).not.toBe(second);
    for (const table of DATA) expect(await count(table), table).toBe(0);
  }, slow(30_000));

  // --------------------------------------------------------------------------
  // Deletes
  // --------------------------------------------------------------------------

  it('a delete held back while the tables are rebuilt completes, and blocks no later one', async () => {
    const engine = await start();
    await engine.upsertTraces([...randomPartials(17, 40), partial('a', 0, 10, { projectId: 'purged' }), partial('a', 5 * HOUR, 6 * HOUR, { projectId: 'purged' })]);
    await byHour().settle();
    await engine.disconnect();
    const pending = () => count('system.mutations', "database = currentDatabase() AND table = 'traces' AND NOT is_done");
    let purge: Promise<unknown> = Promise.resolve();
    try {
      await command('SYSTEM STOP MERGES traces');
      purge = byHour().delete({ projectIds: ['purged'], ...ALL });
      await expect.poll(pending, { timeout: slow(5_000) }).toBe(1);
      await byHour({ staleMs: -1 }).build();
      await expectWritable();
      expect(await pending()).toBe(1);
    } finally {
      await command('SYSTEM START MERGES traces');
    }
    await purge;
    expect(await leftOf('purged')).toEqual([]);
    await byHour().delete({ projectIds: ['p2'], ...ALL });
    expect(await leftOf('p2')).toEqual([]);
    await expectCleanMutations();
    expect(await everyTrace(await start())).toEqual(await everyTrace(await plain()));
  }, slow(30_000));

  it('a delete that the server cannot finish fails in time, stops nothing after it and completes later', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('a', 0, 10, { projectId: 'purged' }), partial('b', 0, 10, { projectId: 'p2' })]);
    await engine.disconnect();
    for (const table of ['traces', HOURLY]) {
      try {
        await command(`SYSTEM STOP MERGES ${table}`);
        const started = Date.now();
        await expect(byHour({ deleteWaitMs: 1_000 }).delete({ projectIds: ['purged'], ...ALL })).rejects.toThrow(`The delete on ${table} did not finish in time`);
        expect(Date.now() - started).toBeLessThan(10_000);
      } finally {
        await command(`SYSTEM START MERGES ${table}`);
      }
      await expect.poll(() => count(table, "project_id = 'purged'"), { timeout: slow(15_000) }).toBe(0);
    }
    await byHour().delete({ projectIds: ['purged'], ...ALL });
    expect(await leftOf('purged')).toEqual([]);
    await expectCleanMutations();
  }, slow(60_000));

  it('the nightly check gives up in time', async () => {
    const engine = await start();
    await engine.upsertTraces(randomPartials(31, 10));
    await engine.disconnect();
    const never = runner({ rows: (query, params) => (query.includes('traces FINAL') ? new Promise(() => undefined) : rows(query, params)) });
    await expect(byHour({ verifyMs: 300 }, never).verify()).rejects.toThrow('it took too long');
  });

  it('a nightly check that the new traces never hold still for is tried again the same night', async () => {
    const engine = await start();
    (engine as any).tracesByHour.stop(); // the checks here are the only ones at work
    // A project that traces does not have: what a check that gets to its end removes.
    await command(`INSERT INTO ${HOURLY_SPLIT} (project_id, hour, trace_id, first_hour) VALUES ('gone', 1, 'z', 0)`);
    const left = () => count(HOURLY_SPLIT, "project_id = 'gone'");
    // Every look at the parts of the new traces finds them merged into another one.
    let merging = true;
    let looks = 0;
    const lines: string[] = [];
    const moving = runner({
      rows: (async (query: string, params?: Record<string, unknown>) => {
        if (!merging || params?.table !== HOURLY_NEW || !query.includes('system.parts')) return rows(query, params);
        looks++;
        return [{ name: `merged_${looks}`, rows: 1, lo: looks, hi: looks, ageMs: 0, floors: [] }];
      }) as RepartitionRunner['rows'],
    });
    const check = () => byHour({ verifyAgainMs: 100, verifyAgain: 2, log: (line) => lines.push(line) }, moving);

    await check().verifyTonight(); // gives up at the first try, without a word
    expect(await left()).toBe(1);
    expect(lines).toEqual([]);
    merging = false;
    await expect.poll(left, { timeout: slow(30_000), interval: 100 }).toBe(0);
    expect(lines).toEqual([]);

    merging = true;
    await check().verifyTonight();
    await expect.poll(() => lines.length, { timeout: slow(30_000), interval: 100 }).toBe(1);
    expect(lines[0]).toMatch(/were not checked tonight.*keep being merged/);
    const seen = looks;
    await new Promise((r) => setTimeout(r, 500));
    expect([lines.length, looks]).toEqual([1, seen]); // and no further try
  }, slow(90_000));

  it('retention of a project leaves no id of a deleted split trace, and keeps one that goes on', async () => {
    const engine = await start();
    await engine.upsertTraces([
      partial('gone', 0, 10), partial('gone', 5 * HOUR, 5 * HOUR + 10),
      partial('on', 0, 10), partial('on', 3 * DAY, 3 * DAY + 10),
      partial('other', 0, 10, { projectId: 'p2' }), partial('other', 5 * HOUR, 5 * HOUR + 10, { projectId: 'p2' }),
    ]);
    // The keys of what just arrived are looked at once more in the background; retention deletes traces long past that.
    await engine.disconnect();
    await byHour().settle();
    await command(`TRUNCATE TABLE ${HOURLY_NEW} SYNC`);
    expect(await count(HOURLY_SPLIT, "trace_id = 'gone'")).toBeGreaterThan(0);
    await byHour().delete({ projectIds: ['p1'], from: new Date(0), to: at(2 * DAY) });
    expect(await count(HOURLY_SPLIT, "trace_id = 'gone'")).toBe(0);
    expect(await count(HOURLY_SPLIT, "trace_id = 'other'")).toBeGreaterThan(0);
    await expectSameAsTraces(await start());
  });

  it('a trace older than the retention that goes on does not send other hours or projects to traces', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('old', 0, 10), partial('x', 3 * DAY, 3 * DAY + 10), partial('y', 3 * DAY, 3 * DAY + 10, { projectId: 'p2' })]);
    await byHour().settle();
    await engine.upsertTraces([partial('old', 3 * DAY, 3 * DAY + 10)]);
    await command('OPTIMIZE TABLE traces FINAL');
    await byHour().delete({ projectIds: ['p1'], from: new Date(0), to: at(2 * DAY) });
    for (let i = 1; i <= 2; i++) {
      await engine.upsertTraces([partial('old', 3 * DAY + i * 1_000, 3 * DAY + i * 1_000 + 5), partial(`z${i}`, 3 * DAY, 3 * DAY + 5, { projectId: 'p2' })]);
      await command('OPTIMIZE TABLE traces FINAL');
      await audit();
    }
    expect(await count(HOURLY_STATE, "step = 'gap'")).toBe(0);
    expect(await usesByHour(3 * DAY, 3 * DAY + HOUR, 'p2')).toBe(true);
    await expectSameAsTraces(engine);
  });

  it('a purge removes the project from every table, during a build too', async () => {
    await existingInstall([...randomPartials(18, 60), ...randomPartials(19, 40).map((t) => ({ ...t, projectId: 'purged' }))]);
    const building = byHour({ ...UPGRADE, settleMs: 1_500 }).build();
    await expect.poll(() => tables('traces%_mv'), { timeout: slow(10_000) }).toEqual([...VIEWS].sort());
    const reservoir = Reservoir.fromEngine(new ClickHouseEngine(CONFIG, { insertFlushMs: 50, traceSummaryFlushMs: 0, autoRepartition: false, tracesByHourOptions: UPGRADE }));
    await reservoir.initialize();
    try {
      await reservoir.upsertTraces([partial('late', 2 * DAY, 2 * DAY + 5, { projectId: 'purged' }), partial('late', 3 * DAY, 3 * DAY + 5, { projectId: 'purged' })]);
      await reservoir.purgeProject('purged');
      expect(await leftOf('purged')).toEqual([]);
      await building;
      expect(await leftOf('purged')).toEqual([]);
    } finally {
      await reservoir.close();
    }
    await expectCleanMutations();
  }, slow(30_000));

  it('a purge by a version without these tables is completed by the next nightly retention', async () => {
    const engine = await start();
    await engine.upsertTraces([...randomPartials(20, 40), ...randomPartials(21, 60).map((t) => ({ ...t, projectId: 'purged' }))]);
    await byHour().settle();
    await oldPurge('purged');
    expect(await leftOf('purged')).toEqual(expect.arrayContaining([HOURLY, HOURLY_SPLIT]));
    await engine.dropOlderThan(at(-30 * DAY));
    expect(await leftOf('purged')).toEqual([]);
    expect(await count(HOURLY_STATE, "step = 'gap'")).toBe(0);
    expect(await everyTrace(engine)).toEqual(await everyTrace(await plain()));
  }, slow(30_000));

  it('retention of a project and of all keeps every range right', async () => {
    const engine = await start();
    const partials = randomPartials(22, 300);
    while (partials.length > 0) await engine.upsertTraces(partials.splice(0, 60));
    await engine.deleteSpansByTimeRange({ projectId: 'p1', from: new Date(0), to: at(1.3 * DAY) });
    await expectSameAsTraces(engine);
    expect([await usesByHour(DAY, 2 * DAY), await usesByHour(DAY, 2 * DAY, 'p2'), await usesByHour(2 * DAY, 3 * DAY)]).toEqual([false, true, true]);
    await engine.deleteSpansByTimeRange({ projectId: 'p2', from: at(2 * DAY), to: at(2.2 * DAY) });
    await engine.dropOlderThan(at(1.6 * DAY));
    expect(await count(HOURLY_STATE, "step = 'gap'")).toBe(0);
    await expectSameAsTraces(engine);
    await engine.upsertTraces(randomPartials(22, 40)); // late partials of deleted and of kept traces
    await expectSameAsTraces(engine);
    expect(await usesByHour(3 * DAY, 4 * DAY)).toBe(true);
    await engine.dropOlderThan(at(30 * DAY));
    for (const table of ['traces', HOURLY, HOURLY_KEYS, HOURLY_SPLIT]) expect(await count(table), table).toBe(0);
    await expectCleanMutations();
  }, slow(60_000));

  it('a delete succeeds while traces that end in its range keep arriving, and takes nothing newer', async () => {
    const engine = await start();
    await engine.upsertTraces(Array.from({ length: 50 }, (_, i) => partial(`old-${i}`, i, i + 10)));
    // A trace with a partial on each side of the cutoff.
    await engine.upsertTraces([partial('open', 0, 10, { spanCount: 2 })]);
    await byHour().settle();
    let writing = true;
    let n = 0;
    const writers = [1, 2, 3].map(async () => {
      const writer = await plain();
      while (writing) await writer.upsertTraces([partial(`late-${n++}`, 0, 10)]);
    });
    await engine.upsertTraces([partial('open', 3 * DAY, 3 * DAY + 10, { spanCount: 5 })]);
    const retention = { projectId: 'p1', from: new Date(0), to: at(DAY) };
    for (let i = 0; i < 5; i++) await expect(engine.deleteSpansByTimeRange(retention)).resolves.toBeDefined();
    await expect(engine.dropOlderThan(at(DAY))).resolves.toBeDefined();
    writing = false;
    await Promise.all(writers);
    expect(await count('traces', "trace_id LIKE 'old-%'")).toBe(0);
    expect((await engine.getTraceById('open', 'p1'))!.spanCount).toBeGreaterThanOrEqual(5);
    await expectSameAsTraces(engine);
    await expectCleanMutations();
  }, slow(60_000));

  it('a delete that fails says so, and the next one completes it', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('a', 0, 10, { projectId: 'purged' })]);
    const broken = byHour({}, runner({
      command: async (query, params) => {
        if (query.startsWith(`DELETE FROM ${HOURLY}`)) throw new Error('connection lost');
        return command(query, params);
      },
    }));
    await expect(broken.delete({ projectIds: ['purged'], ...ALL })).rejects.toThrow('connection lost');
    await byHour().delete({ projectIds: ['purged'], ...ALL });
    expect(await leftOf('purged')).toEqual([]);
  }, slow(20_000));
});
