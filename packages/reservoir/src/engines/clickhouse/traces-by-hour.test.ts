// The by-hour trace tables against a live server: every range read must give
// exactly what a read of `traces` gives, and every delete must be complete,
// whatever is written, deleted, removed or fails meanwhile.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import type { TraceQueryParams, TraceRecord } from '../../core/types.js';
import { Reservoir } from '../../client.js';
import { traceStatsSql } from './apm-queries.js';
import { ClickHouseEngine, type ClickHouseEngineOptions } from './clickhouse-engine.js';
import type { RepartitionRunner } from './repartition.js';
import { tracesTableDdl } from './traces-table.js';
import {
  traceHour, TRACES_ARRIVED, TRACES_BY_HOUR, TRACES_BY_HOUR_LOCK, TRACES_BY_HOUR_STATE, TRACES_BY_HOUR_TABLES, TRACES_BY_HOUR_VIEWS,
  TRACES_SPLIT, TRACE_HOURS, TracesByHour, type TracesByHourOptions,
} from './traces-by-hour.js';

const DATABASE = 'logtide_test_traces_by_hour';
const CONFIG = { host: 'localhost', port: 18123, database: DATABASE, username: 'default', password: '' };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Two days before a month change.
const BASE = Date.UTC(2026, 9, 30, 0, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);

// The audit only runs where a test calls it; a build is complete from the second day of the test data.
const FAST: TracesByHourOptions = {
  heartbeatMs: 50, staleMs: 300, settleMs: 100, passMs: 50, retryMs: 50, auditMs: 3_600_000, arrivedGraceMs: 0,
  readWaitMs: 10_000, rowShare: Infinity, firstHour: traceHour(BASE + DAY), log: () => undefined,
};
const AUDIT_NOW = -1e9;
/** Everything the by-hour tables may leave in the database when nothing is going on. */
const COMPLETE = [...TRACES_BY_HOUR_TABLES.filter((t) => t !== TRACES_BY_HOUR_LOCK), ...TRACES_BY_HOUR_VIEWS].sort();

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

/** Partials of `traces` traces: most in one go, some with parts seconds, hours or days apart, in any order. */
function randomPartials(seed: number, traces: number): TraceRecord[] {
  const r = random(seed);
  const pick = <T>(list: T[]): T => list[Math.floor(r() * list.length)];
  const out: { order: number; row: TraceRecord }[] = [];
  for (let i = 0; i < traces; i++) {
    const start = Math.floor(r() * 4 * DAY);
    const count = r() < 0.5 ? 1 : 2 + Math.floor(r() * 4);
    const gap = pick([2_000, 2_000, 20 * 60_000, 5 * HOUR, 2 * DAY]);
    const root = Math.floor(r() * (count + 1)); // sometimes no partial carries the root
    for (let k = 0; k < count; k++) {
      const from = k === 0 ? start : Math.floor(start + r() * gap);
      out.push({
        order: r(),
        row: partial(`s${seed}-t${i}`, from, from + Math.floor(r() * 5_000), {
          projectId: i % 4 === 0 ? 'p2' : 'p1',
          spanCount: 1 + Math.floor(r() * 9),
          error: r() < 0.1,
          ...(k === root ? { rootServiceName: pick(['web', 'cron']), rootOperationName: pick(['GET /a', 'GET /b', 'job']) } : {}),
        }),
      });
    }
  }
  return out.sort((a, b) => a.order - b.order).map((o) => o.row);
}

describe('ClickHouse traces by hour (integration)', () => {
  let client: ClickHouseClient;
  let available = false;
  const open: ClickHouseEngine[] = [];

  const runner = (): RepartitionRunner => ({
    command: async (query, params) => { await client.command({ query, query_params: params }); },
    rows: async <T>(query: string, params?: Record<string, unknown>) =>
      (await (await client.query({ query, query_params: params, format: 'JSONEachRow' })).json()) as T[],
  });
  /** A process that dies right after its n-th statement that changes something: nothing it does later arrives. */
  const dying = (n: number): RepartitionRunner & { done: () => number } => {
    const inner = runner();
    let left = n;
    const alive = () => { if (left <= 0) throw new Error('crashed'); };
    return {
      done: () => n - left,
      rows: async <T>(query: string, params?: Record<string, unknown>) => { alive(); return inner.rows<T>(query, params); },
      command: async (query, params) => {
        alive();
        await inner.command(query, params);
        if (!query.includes(`INSERT INTO ${TRACES_BY_HOUR_LOCK}`)) left--;
        alive();
      },
    };
  };
  const rows = <T>(query: string) => runner().rows<T>(query);
  const count = async (table: string, where = '1'): Promise<number> =>
    Number((await rows<{ n: string }>(`SELECT count() AS n FROM ${table} WHERE ${where}`))[0].n);
  const tables = async (): Promise<string[]> =>
    (await rows<{ name: string }>('SELECT name FROM system.tables WHERE database = currentDatabase() ORDER BY name')).map((r) => r.name);
  const byHourTables = async () => (await tables()).filter((t) => /^trace(s_|_hours)/.test(t)).sort();

  const processes: TracesByHour[] = [];
  const byHour = (options: TracesByHourOptions = {}, run: RepartitionRunner = runner()) => {
    const process = new TracesByHour(run, run, { ...FAST, ...options });
    processes.push(process);
    return process;
  };
  /** Which source a range read would use now. */
  const usesByHour = (from: number, to: number, options: TracesByHourOptions = {}) =>
    byHour(options).read({ from: at(from), to: at(to), projectIds: ['p1'] }, async (b) => b);

  /** A started engine, as one LogTide process. */
  async function start(options: ClickHouseEngineOptions = {}): Promise<ClickHouseEngine> {
    const engine = new ClickHouseEngine(CONFIG, {
      insertFlushMs: 50, traceSummaryFlushMs: 0, autoRepartition: false, tracesByHourOptions: FAST, ...options,
    });
    open.push(engine);
    await engine.connect();
    await engine.initialize();
    return engine;
  }

  /** An engine that only knows `traces`: the reads, writes and deletes of an older version. */
  async function older(): Promise<ClickHouseEngine> {
    const engine = new ClickHouseEngine(CONFIG, { skipInitialize: true, insertFlushMs: 50, traceSummaryFlushMs: 0 });
    open.push(engine);
    await engine.connect();
    return engine;
  }

  /** `traces` as 1.6.1 to 1.8 leave it, with some partials merged and some not. */
  async function existingInstall(partials: TraceRecord[]): Promise<ClickHouseEngine> {
    await client.command({ query: tracesTableDdl('traces', true) });
    const old = await older();
    for (let i = 0; i < partials.length; i += 60) await old.upsertTraces(partials.slice(i, i + 60));
    return old;
  }

  const complete = () => expect.poll(() => byHour().build(), { timeout: 20_000, interval: 50 }).not.toBeNull();

  const FILTERS: Partial<TraceQueryParams>[] = [
    {}, { error: true }, { minDurationMs: 4_000 }, { maxDurationMs: 3_000 }, { rootServiceName: 'web' }, { operationExact: 'GET /a' },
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
        const list = engine.queryTraces(params).then(({ traces, total, hasMore }) => ({ from, to, filter, traces, total, hasMore }));
        out.push(list, engine.getTraceStats(scope), engine.getTraceFacets(scope), engine.getTraceVolume({ ...scope, bucketSeconds: 900 }));
      }
      out.push(engine.getTraceServices('p1', at(from), at(to)), engine.getTraceServices('p1', at(from)));
    }
    return Promise.all(out);
  }

  /** Every read of `engine` equals the same read of `traces`. */
  async function expectSameAsTraces(engine: ClickHouseEngine): Promise<void> {
    expect(await everyRead(engine)).toEqual(await everyRead(await older()));
  }

  /** The whole list of each range, for the tests that compare often. */
  async function everyTrace(engine: ClickHouseEngine): Promise<unknown[]> {
    return Promise.all(RANGES.map(async ([from, to]) =>
      (await engine.queryTraces({ projectId: ['p1', 'p2'], from: at(from), to: at(to), limit: 500 })).traces));
  }

  const ALL = { from: new Date(0), to: new Date('2100-01-01T00:00:00Z') };
  /** Rows of a project in any table that holds summaries. */
  async function leftOf(project: string): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    const present = await tables();
    for (const table of ['traces', TRACES_BY_HOUR, TRACES_SPLIT].filter((t) => present.includes(t))) {
      const n = await count(table, `project_id = '${project}'`);
      if (n > 0) out[table] = n;
    }
    return out;
  }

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

  async function empty(): Promise<void> {
    const names = await tables();
    for (const name of [...names.filter((n) => n.endsWith('_mv')), ...names.filter((n) => !n.endsWith('_mv'))]) {
      await client.command({ query: `DROP TABLE IF EXISTS ${name} SYNC` });
    }
  }
  const closeAll = async () => { await Promise.all(open.splice(0).map((e) => e.disconnect())); };

  beforeEach(async ({ skip }) => {
    if (!available) skip();
    await empty();
  });

  afterEach(async () => {
    for (const process of processes.splice(0)) process.stop();
    await closeAll();
  });

  afterAll(async () => {
    if (!available) return;
    await client.command({ query: `DROP DATABASE IF EXISTS ${DATABASE} SYNC` });
    await client.close();
  });

  // --------------------------------------------------------------------------
  // Reads
  // --------------------------------------------------------------------------

  it('a new install is complete from the start', async () => {
    await start();
    expect(await byHourTables()).toEqual(COMPLETE);
    expect(await usesByHour(0, HOUR)).toBe(true);
  });

  it('gives the results of the traces table for any partials, ranges and filters', async () => {
    const engine = await start();
    const partials = randomPartials(1, 300);
    for (let i = 0; i < partials.length; i += 40) await engine.upsertTraces(partials.slice(i, i + 40));
    await expectSameAsTraces(engine);
    expect(await count(TRACES_SPLIT)).toBeGreaterThan(20);
    for (const table of ['traces', TRACES_BY_HOUR, TRACE_HOURS, TRACES_SPLIT]) await client.command({ query: `OPTIMIZE TABLE ${table} FINAL` });
    await expectSameAsTraces(engine);
  }, 60_000);

  it('reads what the range holds, and the whole table only when that is not much more', async () => {
    const engine = await start({ tracesByHourOptions: { ...FAST, rowShare: 0.5 } });
    // 30 days, 600,000 traces, one project.
    await client.command({
      query: `INSERT INTO traces (trace_id, project_id, service_name, start_time, end_time, span_count, error)
              SELECT lower(hex(MD5(toString(number)))), 'p1', 'api', toDateTime64(${BASE / 1000}, 3) + toIntervalMillisecond(number * 4320) AS s,
                     s + toIntervalSecond(1), 1, 0 FROM numbers(600000)`,
    });
    const read = async (table: string, call: () => Promise<unknown>): Promise<number> => {
      const total = async () => {
        await client.command({ query: 'SYSTEM FLUSH LOGS' });
        const [row] = await rows<{ n: string }>(
          `SELECT sum(read_rows) AS n FROM system.query_log WHERE type = 'QueryFinish' AND query_kind = 'Select'
             AND current_database = '${DATABASE}' AND has(tables, '${DATABASE}.${table}')`,
        );
        return Number(row.n);
      };
      const before = await total();
      await call();
      return (await total()) - before;
    };
    await byHour().settle();
    const hour = { projectId: 'p1', from: at(10 * DAY), to: at(10 * DAY + HOUR) };
    for (const [name, call] of [
      ['list', () => engine.queryTraces(hour)], ['facets', () => engine.getTraceFacets(hour)], ['stats', () => engine.getTraceStats(hour)],
      ['volume', () => engine.getTraceVolume({ ...hour, bucketSeconds: 60 })],
    ] as [string, () => Promise<unknown>][]) {
      // 833 traces an hour: a few granules of 8,192 for each of its (at most two) queries.
      expect(await read(TRACES_BY_HOUR, call), name).toBeLessThan(60_000);
    }
    expect((await engine.getTraceStats(hour)).total).toBe(834);
    const [{ id }] = await rows<{ id: string }>('SELECT trace_id AS id FROM traces LIMIT 1');
    expect(await read('traces', () => engine.getTraceById(id, 'p1'))).toBeLessThan(60_000);

    expect(await usesByHour(0, DAY, { rowShare: 0.5 })).toBe(true);
    expect(await usesByHour(0, 29 * DAY, { rowShare: 0.5 })).toBe(false);
    expect((await engine.getTraceStats({ projectId: 'p1', from: at(-DAY), to: at(90 * DAY) })).total).toBe(600_000);
  }, 60_000);

  it('settles arrived partials once, and refreshes a split trace when more of it arrives', async () => {
    const engine = await start();
    const stats = () => engine.getTraceStats({ projectId: 'p1', from: at(0), to: at(HOUR - 1) });
    await engine.upsertTraces([partial('a', 0, 10), partial('b', 0, 10)]);
    await engine.upsertTraces([partial('a', 5 * HOUR, 6 * HOUR)]);
    expect(await stats()).toMatchObject({ total: 2, spanCount: 3, maxDurationMs: 6 * HOUR });
    expect(await count(`${TRACES_SPLIT} FINAL`)).toBe(1);
    await expect.poll(() => count(TRACES_ARRIVED), { timeout: 10_000 }).toBe(0);
    await (await older()).upsertTraces([partial('a', 10, 20, { error: true })]);
    expect(await stats()).toMatchObject({ total: 2, spanCount: 4, errorCount: 1 });
  }, 20_000);

  // --------------------------------------------------------------------------
  // Upgrade, crashes and failures
  // --------------------------------------------------------------------------

  it('an existing install reads by hour from the build on, with writes going on all the time', async () => {
    const old = await existingInstall(randomPartials(2, 250));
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
    const engine = await start();
    await complete();
    building = false;
    await writer;
    await engine.upsertTraces([...during, partial('s2-t2', 3 * DAY, 3 * DAY + 1), partial('s2-t3', -HOUR, 0)]);
    expect(await usesByHour(DAY, 2 * DAY)).toBe(true);
    expect(await usesByHour(DAY - 1, 2 * DAY)).toBe(false);
    await expectSameAsTraces(engine);
    expect(await byHourTables()).toEqual(COMPLETE);
  }, 60_000);

  it('the default first hour is the one after the build', async () => {
    await existingInstall([partial('a', 0, 10)]);
    expect(await byHour({ firstHour: undefined }).rebuild()).toBe(true);
    const build = await byHour().build();
    expect(build!.firstHour - traceHour(Date.now())).toBeGreaterThanOrEqual(0);
    expect(build!.firstHour - traceHour(Date.now())).toBeLessThanOrEqual(1);
  });

  /** What must hold after a process died at any statement: deletes work at once, and the next start cleans up and goes on. */
  async function expectRecovery(n: number, purge: string): Promise<void> {
    const where = `after a crash at statement ${n}`;
    // Before any recovery: a delete by another process runs, and is complete.
    const deleter = byHour({ staleMs: 1e9 });
    await deleter.delete({ scope: '1', where: `project_id = '${purge}'`, params: {} });
    expect(await leftOf(purge), where).toEqual({});

    const next = await start();
    await complete();
    await expect.poll(byHourTables, { timeout: 10_000, message: where }).toEqual(COMPLETE);
    expect(await usesByHour(2 * DAY, 3 * DAY), where).toBe(true);
    const old = await older();
    await old.upsertTraces([partial('s4-t1', n * 1000, n * 1000 + 1), partial(`s4-n${n}`, n * HOUR, n * HOUR + 1)]);
    expect(await everyTrace(next), where).toEqual(await everyTrace(old));
    // And a later delete through the engine is complete too.
    await next.deleteSpansByTimeRange({ projectId: 'p1', ...ALL });
    expect(await leftOf('p1'), where).toEqual({});
    expect((await next.getTraceStats({ projectId: 'p1', from: at(2 * DAY), to: at(9 * DAY) })).total, where).toBe(0);
  }

  /** Statements to crash after: every third, and each of the last five, around the mark that the build is ready. A stride of 1 visits them all. */
  const crashPoints = (statements: number) =>
    Array.from({ length: statements }, (_, i) => i + 1).filter((n) => n % 3 === 0 || n > statements - 5);

  it('a crash at any statement of a build blocks no delete and is recovered by the next start', async () => {
    const install = async () => {
      await empty();
      await existingInstall([...randomPartials(4, 40), partial('gone', 2 * DAY, 2 * DAY + 1, { projectId: 'purged' })]);
    };
    await install();
    const whole = dying(1e6);
    await byHour({}, whole).rebuild();
    expect(whole.done()).toBeGreaterThan(20);
    for (const n of crashPoints(whole.done())) {
      await closeAll();
      await install();
      const process = dying(n);
      await byHour({}, process).rebuild().catch(() => undefined);
      expect(process.done()).toBe(n);
      // The last one is the end of the build: before it, the lock is always left behind.
      if (n > 1 && n < whole.done()) expect(await byHourTables()).toContain(TRACES_BY_HOUR_LOCK);
      await expectRecovery(n, 'purged');
    }
  }, 400_000);

  it('a crash at any statement of a new install is recovered by the next start', async () => {
    const install = (process: RepartitionRunner) =>
      byHour({}, process).initialize(() => process.command(tracesTableDdl('traces', true)));
    const whole = dying(1e6);
    await install(whole);
    expect(whole.done()).toBeGreaterThan(15);
    for (const n of crashPoints(whole.done())) {
      await closeAll();
      await empty();
      const process = dying(n);
      await install(process).catch(() => undefined);
      expect(process.done()).toBe(n);
      const next = await start();
      await next.upsertTraces([...randomPartials(4, 10), partial('gone', 2 * DAY, 2 * DAY + 1, { projectId: 'purged' })]);
      await expectRecovery(n, 'purged');
    }
  }, 400_000);

  it('a build that keeps failing leaves nothing behind, spaces its attempts out and blocks no delete', async () => {
    await existingInstall(randomPartials(5, 60));
    const failing = runner();
    const { command } = failing;
    let attempts = 0;
    failing.command = async (query, params) => {
      if (query.includes(`INSERT INTO ${TRACE_HOURS}`)) { attempts++; throw new Error('No space left on device'); }
      return command(query, params);
    };
    const process = byHour({ retryMs: 200 }, failing);
    const running = process.maintain();
    await expect.poll(() => attempts, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    const before = attempts;
    await byHour().delete({ scope: '1', where: "project_id = 'p2'", params: {} });
    expect(await leftOf('p2')).toEqual({});
    await new Promise((r) => setTimeout(r, 1_500));
    expect(attempts - before).toBeLessThanOrEqual(3); // 200, 400, 800 ms and so on, not every pass
    process.stop();
    await running;
    expect(await byHourTables()).toEqual([]);
    expect(await usesByHour(2 * DAY, 3 * DAY)).toBe(false);
  }, 30_000);

  it('several processes starting at once on an existing install end with one build', async () => {
    const old = await existingInstall(randomPartials(6, 100));
    const engines = await Promise.all([start(), start(), start(), start()]);
    const during = randomPartials(7, 60);
    while (during.length > 0) await old.upsertTraces(during.splice(0, 20));
    await complete();
    expect(await count(TRACES_BY_HOUR_STATE, "step = 'ready'")).toBe(1);
    for (const engine of engines) expect(await everyTrace(engine)).toEqual(await everyTrace(old));
  }, 60_000);

  it('several processes starting at once on a new install lose no trace', async () => {
    const partials = randomPartials(8, 120);
    const engines = await Promise.all([0, 1, 2, 3].map(async (n) => {
      const engine = await start();
      await engine.upsertTraces(partials.filter((_, i) => i % 4 === n));
      return engine;
    }));
    await complete();
    expect(await usesByHour(0, HOUR)).toBe(true);
    for (const engine of engines) expect(await everyTrace(engine)).toEqual(await everyTrace(await older()));
  }, 60_000);

  // --------------------------------------------------------------------------
  // One project never hides another
  // --------------------------------------------------------------------------

  it('start times over hundreds of months in one flush hide no trace of another project', async () => {
    // The flush of a real install: both calls return before it, and end up in one insert.
    const engine = await start({ traceSummaryFlushMs: 500 });
    const months = Array.from({ length: 300 }, (_, i) => {
      const startTime = new Date(Date.UTC(1990, i, 2));
      return partial(`m${i}`, 0, 0, { projectId: 'evil', startTime, endTime: new Date(startTime.getTime() + 5) });
    });
    await Promise.all([engine.upsertTraces(months), engine.upsertTraces([partial('good', 0, 10, { projectId: 'p2' })])]);
    const good = () => engine.getTraceStats({ projectId: 'p2', from: at(0), to: at(HOUR) });
    await expect.poll(async () => (await good()).total, { timeout: 10_000 }).toBe(1);
    expect(await count(TRACES_BY_HOUR, "project_id = 'p2'")).toBe(1);
    expect(await count(TRACES_BY_HOUR, "project_id = 'evil'")).toBe(300);
    expect((await engine.getTraceStats({ projectId: 'evil', from: new Date(Date.UTC(1990, 0, 1)), to: new Date(Date.UTC(2020, 0, 1)) })).total).toBe(300);
  }, 30_000);

  it.each([TRACES_BY_HOUR, TRACE_HOURS, TRACES_ARRIVED])('a failed write of %s is found and repaired by the audit', async (table) => {
    const engine = await start();
    await engine.upsertTraces([partial('split', 0, 10, { projectId: 'p2' }), partial('same', 0, 10, { projectId: 'p2' })]);
    expect((await engine.getTraceStats({ projectId: 'p2', from: at(0), to: at(HOUR) })).total).toBe(2);
    await byHour().settle();

    // The view fails while the insert into traces itself is fine.
    const held = await count(table);
    await client.command({ query: `ALTER TABLE ${table} ADD CONSTRAINT broken CHECK 0` });
    await engine.upsertTraces([
      partial('new', 5, 15, { projectId: 'p2' }), partial('split', 5 * HOUR, 5 * HOUR + 10, { projectId: 'p2' }), partial('same', 20, 40, { projectId: 'p2' }),
    ]).catch(() => undefined);
    await client.command({ query: `ALTER TABLE ${table} DROP CONSTRAINT broken` });
    expect(await count('traces', "project_id = 'p2' AND trace_id = 'new'")).toBe(1);
    expect(await count(table)).toBeLessThanOrEqual(held);

    const read = (e: ClickHouseEngine) => e.queryTraces({ projectId: 'p2', from: at(0), to: at(9 * HOUR) }).then((r) => r.traces);
    const repaired = async () => {
      await byHour({ auditMs: AUDIT_NOW }).audit();
      return (await read(engine)).length;
    };
    // An audit leaves out the newest second; one of the next ones has it.
    await expect.poll(repaired, { timeout: 10_000, interval: 500 }).toBe(3);
    expect(await usesByHour(0, HOUR)).toBe(true);
    expect(await read(engine)).toEqual(await read(await older()));
    expect((await read(engine)).map((t) => [t.traceId, t.spanCount]).sort()).toEqual([['new', 1], ['same', 2], ['split', 2]]);
  }, 30_000);

  it('the audit changes nothing when everything is right', async () => {
    const engine = await start();
    await engine.upsertTraces(randomPartials(9, 120));
    await byHour().settle();
    const before = await count(`${TRACES_SPLIT} FINAL`);
    const messages: string[] = [];
    await new Promise((r) => setTimeout(r, 1_100));
    await byHour({ auditMs: AUDIT_NOW, log: (m) => messages.push(m) }).audit();
    expect(messages).toEqual([]);
    expect(await count(`${TRACES_SPLIT} FINAL`)).toBe(before);
  }, 20_000);

  // --------------------------------------------------------------------------
  // Turning it off and on next to a running process
  // --------------------------------------------------------------------------

  it('a running process never returns partial results while another turns the tables off and on', async () => {
    const running = await start();
    const partials = randomPartials(10, 150);
    await running.upsertTraces(partials);
    const expected = await everyTrace(await older());
    expect(await everyTrace(running)).toEqual(expected);

    let switching = true;
    let reads = 0;
    const reader = (async () => {
      while (switching) {
        expect(await everyTrace(running)).toEqual(expected);
        reads++;
      }
    })();
    for (let i = 0; i < 3; i++) {
      const off = await start({ tracesByHour: false });
      expect(await everyTrace(off)).toEqual(expected);
      await off.disconnect();
      await byHour({ settleMs: 400 }).rebuild().catch(() => false); // the running process may be at it already
      await complete();
    }
    switching = false;
    await reader;
    expect(reads).toBeGreaterThan(5);
    expect(await usesByHour(DAY, 2 * DAY)).toBe(true);
    expect(await everyTrace(running)).toEqual(expected);
  }, 90_000);

  it('throws a result away when the build was replaced while it was read', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('a', 2 * DAY, 2 * DAY + 10)]);
    const sources: boolean[] = [];
    const result = await byHour().read({ from: at(2 * DAY), to: at(3 * DAY) }, async (hour) => {
      sources.push(hour);
      if (hour) await client.command({ query: `INSERT INTO ${TRACES_BY_HOUR_STATE} VALUES ('ready', 'another|0', now64(3) + 5)` });
      return hour ? 'by hour' : 'traces';
    });
    expect([result, sources]).toEqual(['traces', [true, false]]);
  });

  it('reads traces when a by-hour table is missing', async () => {
    const engine = await start();
    await engine.upsertTraces(randomPartials(11, 40));
    await client.command({ query: `DROP TABLE ${TRACES_BY_HOUR}_mv SYNC` });
    await client.command({ query: `DROP TABLE ${TRACES_BY_HOUR} SYNC` });
    await expectSameAsTraces(engine);
  }, 30_000);

  // --------------------------------------------------------------------------
  // Deletes
  // --------------------------------------------------------------------------

  it('a purge removes the project from every table, during a build too', async () => {
    await existingInstall([...randomPartials(12, 60), ...randomPartials(13, 40).map((t) => ({ ...t, projectId: 'purged' }))]);
    const building = byHour({ settleMs: 1_500 }).rebuild();
    await expect.poll(byHourTables, { timeout: 10_000 }).toContain(`${TRACES_ARRIVED}_mv`);
    const reservoir = Reservoir.fromEngine(new ClickHouseEngine(CONFIG, {
      insertFlushMs: 50, traceSummaryFlushMs: 0, autoRepartition: false, tracesByHourOptions: FAST,
    }));
    await reservoir.initialize();
    try {
      await reservoir.upsertTraces([partial('late', 2 * DAY, 2 * DAY + 5, { projectId: 'purged' }), partial('late', 3 * DAY, 3 * DAY + 5, { projectId: 'purged' })]);
      await reservoir.purgeProject('purged');
      expect(await leftOf('purged')).toEqual({});
      await building;
      await complete();
      expect(await leftOf('purged')).toEqual({});
    } finally {
      await reservoir.close();
    }
  }, 30_000);

  it.each(['during a build', 'after it'])('a purge by an older version %s is completed by the audit', async (when) => {
    const purged = [...randomPartials(14, 60).map((t) => ({ ...t, projectId: 'purged' }))];
    const old = await existingInstall([...randomPartials(15, 40), ...purged]);
    const process = byHour({ settleMs: 1_500 });
    const building = process.rebuild();
    await expect.poll(byHourTables, { timeout: 10_000 }).toContain(`${TRACES_ARRIVED}_mv`);
    await old.upsertTraces(purged.slice(0, 30));
    if (when === 'after it') await building;
    await old.deleteSpansByTimeRange({ projectId: 'purged', ...ALL });
    await building;
    await process.settle();
    await byHour({ auditMs: AUDIT_NOW }).audit();
    expect(await leftOf('purged')).toEqual({});
    const engine = await start();
    await expectSameAsTraces(engine);
  }, 30_000);

  it('a process with the tables turned off deletes from them when another one uses them', async () => {
    const off = await start({ tracesByHour: false });
    await off.upsertTraces(randomPartials(16, 40));
    await byHour().rebuild();
    await off.upsertTraces(randomPartials(17, 40));
    await byHour().settle();
    expect(Object.keys(await leftOf('p2')).sort()).toEqual(['traces', TRACES_BY_HOUR, TRACES_SPLIT].sort());
    await off.deleteSpansByTimeRange({ projectId: 'p2', ...ALL });
    expect(await leftOf('p2')).toEqual({});
  }, 30_000);

  it('a delete waits for a copy that read traces before it, and removes what it wrote', async () => {
    const engine = await start();
    await engine.upsertTraces(Array.from({ length: 3 }, (_, i) => partial(`t${i}`, 0, 10, { projectId: 'purged' })));
    const copying = client.command({
      query: `INSERT INTO ${TRACES_SPLIT} (project_id, trace_id, organization_id, service_name, root_service_name, root_operation_name, start_time, end_time, span_count, error)
              SELECT project_id, trace_id, organization_id, service_name, root_service_name, root_operation_name, start_time, end_time, span_count, error
              FROM traces FINAL WHERE project_id = 'purged' AND sleepEachRow(0.7) = 0`,
    });
    await expect.poll(() => count('system.processes', `query LIKE 'INSERT INTO ${TRACES_SPLIT}%sleepEachRow(0.7)%'`), { interval: 20 }).toBe(1);
    await engine.deleteSpansByTimeRange({ projectId: 'purged', ...ALL });
    await copying;
    expect(await leftOf('purged')).toEqual({});
  }, 30_000);

  it('a delete that leaves rows fails, and the next one completes it', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('a', 0, 10, { projectId: 'purged' })]);
    const broken = runner();
    const { command } = broken;
    broken.command = async (query, params) => { if (!query.startsWith(`DELETE FROM ${TRACES_BY_HOUR}`)) await command(query, params); };
    const purge = { scope: '1', where: "project_id = 'purged'", params: {} };
    await expect(byHour({}, broken).delete(purge)).rejects.toThrow(/still in traces_by_hour; the delete has to run again/);
    await byHour().delete(purge);
    expect(await leftOf('purged')).toEqual({});
  }, 30_000);

  it('retention and range deletes reach every table; a split trace goes by its merged end', async () => {
    const engine = await start();
    await engine.upsertTraces([
      partial('old', 0, 10), partial('split', 0, 10), partial('long', 0, 10), partial('new', 3 * DAY, 3 * DAY + 10), partial('p2', 0, 10, { projectId: 'p2' }),
    ]);
    await engine.upsertTraces([partial('split', 5 * HOUR, 5 * HOUR + 10), partial('long', 2.5 * DAY, 2.5 * DAY + 10)]);
    const ids = async () => (await engine.queryTraces({ organizationId: 'org', from: at(-DAY), to: at(9 * DAY) })).traces.map((t) => `${t.traceId} ${t.spanCount}`).sort();
    expect(await ids()).toEqual(['long 2', 'new 1', 'old 1', 'p2 1', 'split 2']);
    // A range that holds only the second partial of `split`, where its merged end is.
    await engine.deleteSpansByTimeRange({ projectId: 'p1', from: at(4 * HOUR), to: at(6 * HOUR) });
    expect(await ids()).toEqual(['long 2', 'new 1', 'old 1', 'p2 1']);
    expect(await count('traces', "trace_id = 'split'")).toBe(0);
    await engine.deleteSpansByTimeRange({ projectId: 'p1', from: at(-DAY), to: at(DAY) });
    expect(await ids()).toEqual(['long 2', 'new 1', 'p2 1']);
    expect((await engine.getTraceById('long', 'p1'))?.spanCount).toBe(2);
    await engine.dropOlderThan(at(2 * DAY));
    expect(await ids()).toEqual(['long 2', 'new 1']);
    await engine.dropOlderThan(at(5 * DAY));
    for (const table of ['traces', TRACES_BY_HOUR, TRACE_HOURS, TRACES_SPLIT]) expect(await count(table), table).toBe(0);
  }, 30_000);

  // --------------------------------------------------------------------------
  // Backlogs
  // --------------------------------------------------------------------------

  it('a read does not wait for a slow settle: it answers from traces', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('a', 0, 10)]);
    await engine.upsertTraces([partial('a', 5 * HOUR, 5 * HOUR + 10)]);
    const slow = runner();
    const { command } = slow;
    let copies = 0;
    slow.command = async (query, params) => {
      if (query.startsWith(`INSERT INTO ${TRACES_SPLIT}`)) { copies++; await new Promise((r) => setTimeout(r, 2_000)); }
      return command(query, params);
    };
    const process = new TracesByHour(slow, slow, { ...FAST, readWaitMs: 200, arrivedGraceMs: 60_000 });
    const range = { from: at(0), to: at(HOUR), projectIds: ['p1'] };
    const sources: boolean[] = [];
    const read = () => process.read(range, async (hour) => {
      sources.push(hour);
      const { query, parameters } = traceStatsSql({ projectId: 'p1', from: range.from, to: range.to }, hour);
      const [row] = await runner().rows<{ spans: string }>(String(query), (parameters as Record<string, unknown>[])[0]);
      return Number(row.spans);
    });
    const started = Date.now();
    expect(await Promise.all(Array.from({ length: 20 }, read))).toEqual(Array(20).fill(2));
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(sources).toEqual(Array(20).fill(false));
    await process.settle();
    expect(copies).toBeLessThanOrEqual(2); // the waiting reads shared one run
  }, 30_000);

  it('a backlog too large to work off starts the tables again', async () => {
    const engine = await start();
    const before = await byHour().build();
    await engine.disconnect();
    await (await older()).upsertTraces(randomPartials(18, 60));
    const process = byHour({ maxBacklog: 10 });
    await expect(process.settle()).rejects.toThrow(/waiting/);
    await process.pass();
    const after = await byHour().build();
    expect(after).not.toBeNull();
    expect(after!.id).not.toBe(before!.id);
    await expectSameAsTraces(await start());
  }, 30_000);

  it('hour numbers of the client match those of the server', async () => {
    for (const ms of [0, 1, HOUR - 1, HOUR, BASE, BASE + HOUR - 1, Date.UTC(2100, 0, 1), -1, -HOUR]) {
      const [row] = await rows<{ h: number }>(`SELECT toInt32(intDiv(toInt64(${ms}), ${HOUR})) AS h`);
      expect(traceHour(ms) + 0, String(ms)).toBe(Number(row.h));
    }
  });
});
