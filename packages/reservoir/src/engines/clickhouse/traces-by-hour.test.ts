// The by-hour trace tables against a live server: every range read must give
// exactly what a read of `traces` gives, on a new install, during and after
// the build on an existing one, whatever is written or fails meanwhile.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import type { TraceQueryParams, TraceRecord } from '../../core/types.js';
import { ClickHouseEngine, type ClickHouseEngineOptions } from './clickhouse-engine.js';
import type { RepartitionRunner } from './repartition.js';
import { tracesTableDdl } from './traces-table.js';
import {
  traceHour, TRACES_ARRIVED, TRACES_BY_HOUR, TRACES_BY_HOUR_LOCK, TRACES_BY_HOUR_TABLES, TRACES_SNAPSHOT, TRACES_SPLIT, TRACE_HOURS, TracesByHour,
  type TracesByHourOptions,
} from './traces-by-hour.js';

const DATABASE = 'logtide_test_traces_by_hour';
const CONFIG = { host: 'localhost', port: 18123, database: DATABASE, username: 'default', password: '' };
const FAST: TracesByHourOptions = {
  heartbeatMs: 50, staleMs: 400, cutDelayMs: 300, settleMs: 200, retryMs: 50, arrivedGraceMs: 0, historyShare: Infinity, log: () => undefined,
};
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Two days before a month change, so the rows land in two partitions.
const BASE = Date.UTC(2026, 9, 30, 0, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);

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

  const runner = (c: ClickHouseClient = client): RepartitionRunner => ({
    command: async (query, params) => { await c.command({ query, query_params: params }); },
    rows: async <T>(query: string, params?: Record<string, unknown>) =>
      (await (await c.query({ query, query_params: params, format: 'JSONEachRow' })).json()) as T[],
  });
  const rows = <T>(query: string) => runner().rows<T>(query);
  const count = async (table: string): Promise<number> => Number((await rows<{ n: string }>(`SELECT count() AS n FROM ${table}`))[0].n);
  const tables = async (): Promise<string[]> =>
    (await rows<{ name: string }>('SELECT name FROM system.tables WHERE database = currentDatabase() ORDER BY name')).map((r) => r.name);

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

  /** An engine that only knows `traces`: the reads and writes of an older version. */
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
    await client.command({ query: "ALTER TABLE traces UPDATE updated_at = updated_at - 3600 WHERE 1 SETTINGS mutations_sync = 2" });
    return old;
  }

  const FILTERS: Partial<TraceQueryParams>[] = [
    {}, { error: true }, { minDurationMs: 4_000 }, { maxDurationMs: 3_000 }, { rootServiceName: 'web' }, { operationExact: 'GET /a' },
    { projectId: ['p1', 'p2'] }, { projectId: undefined, organizationId: 'org' }, { sortBy: 'duration', sortOrder: 'asc', offset: 3 },
  ];
  const RANGES: [number, number][] = [
    [-DAY, 10 * DAY], [0, HOUR], [5 * HOUR + 1, 6 * HOUR - 1], [DAY, 2 * DAY], [47 * HOUR, 50 * HOUR], [3.5 * DAY, 5 * DAY], [90 * 60_000, 100 * 60_000],
  ];

  async function everyRead(engine: ClickHouseEngine): Promise<unknown[]> {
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
    const names = await tables();
    for (const name of [...names.filter((n) => n.endsWith('_mv')), ...names.filter((n) => !n.endsWith('_mv'))]) {
      await client.command({ query: `DROP TABLE IF EXISTS ${name} SYNC` });
    }
  });

  afterEach(async () => {
    for (const engine of open.splice(0)) await engine.disconnect();
  });

  afterAll(async () => {
    if (!available) return;
    await client.command({ query: `DROP DATABASE IF EXISTS ${DATABASE} SYNC` });
    await client.close();
  });

  it('a new install has the tables from the start', async () => {
    await start();
    expect(await tables()).toEqual(expect.arrayContaining([TRACES_BY_HOUR, TRACE_HOURS, TRACES_ARRIVED, TRACES_SPLIT]));
    expect(await tables()).not.toContain(TRACES_BY_HOUR_LOCK);
    expect(await tables()).not.toContain(TRACES_SNAPSHOT);
  });

  it('gives the results of the traces table for any partials, ranges and filters', async () => {
    const engine = await start();
    const partials = randomPartials(1, 300);
    for (let i = 0; i < partials.length; i += 40) {
      await engine.upsertTraces(partials.slice(i, i + 40));
      if (i % 200 === 0) await engine.getTraceStats({ projectId: 'p1', from: at(0), to: at(DAY) });
    }
    expect(await count(TRACES_SPLIT)).toBeGreaterThan(20);
    await expectSameAsTraces(engine);
    for (const table of ['traces', TRACES_BY_HOUR, TRACE_HOURS, TRACES_SPLIT]) await client.command({ query: `OPTIMIZE TABLE ${table} FINAL` });
    await expectSameAsTraces(engine);
  }, 60_000);

  it('reads what the range holds, not the retained history', async () => {
    const engine = await start();
    // 30 days, 600,000 traces, one project.
    await client.command({
      query: `INSERT INTO traces (trace_id, project_id, service_name, start_time, end_time, span_count, error)
              SELECT lower(hex(MD5(toString(number)))), 'p1', 'api', toDateTime64(${BASE / 1000}, 3) + toIntervalMillisecond(number * 4320) AS s,
                     s + toIntervalSecond(1), 1, 0 FROM numbers(600000)`,
    });
    const read = async (e: ClickHouseEngine, op: string, call: () => Promise<unknown>): Promise<number> => {
      const total = async () => {
        await client.command({ query: 'SYSTEM FLUSH LOGS' });
        const [row] = await rows<{ n: string }>(
          `SELECT sum(read_rows) AS n FROM system.query_log
           WHERE type = 'QueryFinish' AND current_database = '${DATABASE}' AND has(tables, '${DATABASE}.${op}')`,
        );
        return Number(row.n);
      };
      const before = await total();
      await call();
      return (await total()) - before;
    };
    const hour = { projectId: 'p1', from: at(10 * DAY), to: at(10 * DAY + HOUR) };
    const old = await older();
    const reads: [string, (e: ClickHouseEngine) => Promise<unknown>][] = [
      ['list', (e) => e.queryTraces(hour)], ['facets', (e) => e.getTraceFacets(hour)], ['stats', (e) => e.getTraceStats(hour)],
      ['volume', (e) => e.getTraceVolume({ ...hour, bucketSeconds: 60 })],
    ];
    for (const [name, call] of reads) {
      expect(await read(old, 'traces', () => call(old)), name).toBeGreaterThanOrEqual(600_000);
      // 833 traces an hour: a few granules of 8,192 for each of its (at most two) queries.
      expect(await read(engine, TRACES_BY_HOUR, () => call(engine)), name).toBeLessThan(60_000);
    }
    expect((await engine.getTraceStats(hour)).total).toBe(834);
    // The key lookup stays one.
    const [{ id }] = await rows<{ id: string }>('SELECT trace_id AS id FROM traces LIMIT 1');
    expect(await read(engine, 'traces', () => engine.getTraceById(id, 'p1'))).toBeLessThan(60_000);
  }, 60_000);

  it('fills the tables of an existing install in the background, with writes going on at every step', async () => {
    const old = await existingInstall(randomPartials(2, 250));
    const during = randomPartials(3, 120);
    const steps: string[] = [];
    let compared: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { compared = resolve; });
    const engine = await start({
      tracesByHourOptions: {
        ...FAST,
        afterStep: async (step) => {
          await held;
          steps.push(step);
          const n = steps.length;
          // Late partials of old traces in the same, an earlier and a later hour, and new traces, from an older process.
          await old.upsertTraces([
            partial('s2-t1', n * 1000, n * 1000 + 10), partial(`s2-t${10 + n}`, -n * HOUR, -n * HOUR + 10, { error: true }),
            partial(`s2-t${30 + n}`, 4 * DAY + n * HOUR, 5 * DAY), ...during.splice(0, 30),
          ]);
        },
      },
    });
    // Not ready yet: the reads are those of `traces`.
    await expectSameAsTraces(engine);
    compared();
    await engine.tracesByHourSettled();
    expect(steps).toEqual(['cut', 'snapshot', expect.stringMatching(/^month 2026/), expect.stringMatching(/^month 2026/), 'split', 'ready']);
    await engine.upsertTraces(during);
    await expectSameAsTraces(engine);
    expect(await tables()).not.toContain(TRACES_BY_HOUR_LOCK);
    expect(await tables()).not.toContain(TRACES_SNAPSHOT);
    expect(await count(TRACES_BY_HOUR)).toBeGreaterThan(200);
    // Partials of copied traces keep merging, also from an older process.
    await old.upsertTraces([partial('s2-t2', 3 * DAY, 3 * DAY + 1), partial('s2-t3', -HOUR, 0), partial('s2-t5', 1, 2)]);
    await expectSameAsTraces(engine);
  }, 60_000);

  // Every third statement, to keep the suite short; a stride of 1 visits them all.
  it('continues after a crash at any point of the build', async () => {
    await existingInstall(randomPartials(4, 60));
    let finished = false;
    let crashes = 0;
    for (let n = 1; !finished; n += 3) {
      for (const table of TRACES_BY_HOUR_TABLES) {
        await client.command({ query: `DROP VIEW IF EXISTS ${table}_mv SYNC` });
        await client.command({ query: `DROP TABLE IF EXISTS ${table} SYNC` });
      }
      // This process dies right after its n-th statement that changes something.
      let left = n;
      const dying = runner();
      const { command } = dying;
      dying.command = async (query, params) => {
        if (left <= 0) throw new Error('crashed');
        await command(query, params);
        if (!/INSERT INTO traces_by_hour_lock/.test(query)) left--;
        if (left === 0) throw new Error('crashed');
      };
      finished = await new TracesByHour(runner(), { ...FAST, cutDelayMs: 150, settleMs: 50 }).build(dying).catch(() => false);
      if (finished) break;
      crashes++;
      const old = await older();
      await old.upsertTraces([partial('s4-t1', n * 1000, n * 1000 + 1), partial(`s4-n${n}`, n * HOUR, n * HOUR + 1)]);
      const next = await start({ tracesByHourOptions: { ...FAST, cutDelayMs: 150, settleMs: 50 } });
      await next.tracesByHourSettled();
      expect(await count(TRACES_BY_HOUR), `after a crash at statement ${n}`).toBeGreaterThan(0);
      expect(await everyTotals(next), `after a crash at statement ${n}`).toEqual(await everyTotals(old));
      for (const engine of open.splice(0)) await engine.disconnect();
    }
    expect(crashes).toBeGreaterThan(5);
  }, 180_000);

  async function everyTotals(engine: ClickHouseEngine): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const [from, to] of RANGES) {
      out.push(await engine.getTraceStats({ projectId: ['p1', 'p2'], from: at(from), to: at(to) }));
      out.push((await engine.queryTraces({ projectId: ['p1', 'p2'], from: at(from), to: at(to), limit: 500 })).traces);
    }
    return out;
  }

  it('several processes starting at once on an existing install build the tables once', async () => {
    const old = await existingInstall(randomPartials(5, 150));
    const messages: string[] = [];
    const options = { tracesByHourOptions: { ...FAST, log: (m: string) => { messages.push(m); } } };
    const starting = Promise.all([start(options), start(options), start(options), start(options)]);
    const during = randomPartials(6, 100);
    while (during.length > 0) await old.upsertTraces(during.splice(0, 20));
    const engines = await starting;
    await Promise.all(engines.map((e) => e.tracesByHourSettled()));
    expect(messages.filter((m) => /Building the by-hour trace tables in the background/.test(m))).toHaveLength(1);
    for (const engine of engines) await expectSameAsTraces(engine);
  }, 120_000);

  it('several processes starting at once on a new install lose no trace', async () => {
    const partials = randomPartials(7, 120);
    const engines = await Promise.all([0, 1, 2, 3].map(async (n) => {
      const engine = await start();
      await engine.upsertTraces(partials.filter((_, i) => i % 4 === n));
      return engine;
    }));
    await Promise.all(engines.map((e) => e.tracesByHourSettled()));
    expect(await count(TRACES_BY_HOUR)).toBeGreaterThan(100);
    for (const engine of engines) await expectSameAsTraces(engine);
  }, 60_000);

  it('settles arrived partials once, and refreshes a split trace when more of it arrives', async () => {
    const engine = await start();
    const stats = () => engine.getTraceStats({ projectId: 'p1', from: at(0), to: at(HOUR - 1) });
    await engine.upsertTraces([partial('a', 0, 10), partial('b', 0, 10)]);
    await engine.upsertTraces([partial('a', 5 * HOUR, 6 * HOUR)]);
    expect(await stats()).toMatchObject({ total: 2, spanCount: 3, maxDurationMs: 6 * HOUR });
    expect(await count(TRACES_SPLIT)).toBe(1);
    await new Promise((r) => setTimeout(r, 2_100));
    expect(await stats()).toMatchObject({ total: 2, spanCount: 3 });
    expect(await count(TRACES_ARRIVED)).toBe(0);
    await (await older()).upsertTraces([partial('a', 10, 20, { error: true })]);
    expect(await stats()).toMatchObject({ total: 2, spanCount: 4, errorCount: 1 });
  });

  it('retention and range deletes reach every table', async () => {
    const engine = await start();
    await engine.upsertTraces([partial('old', 0, 10), partial('split', 0, 10), partial('new', 3 * DAY, 3 * DAY + 10), partial('p2', 0, 10, { projectId: 'p2' })]);
    await engine.upsertTraces([partial('split', 5 * HOUR, 5 * HOUR + 10)]);
    const ids = async () => (await engine.queryTraces({ organizationId: 'org', from: at(-DAY), to: at(9 * DAY) })).traces.map((t) => t.traceId).sort();
    expect(await ids()).toEqual(['new', 'old', 'p2', 'split']);
    await engine.deleteSpansByTimeRange({ projectId: 'p1', from: at(-DAY), to: at(DAY) });
    await expect.poll(ids, { timeout: 10_000 }).toEqual(['new', 'p2']);
    await engine.dropOlderThan(at(2 * DAY));
    await expect.poll(ids, { timeout: 10_000 }).toEqual(['new']);
    for (const table of [TRACES_BY_HOUR, TRACE_HOURS, 'traces']) await expect.poll(() => count(table), { timeout: 10_000 }).toBe(1);
    expect(await count(TRACES_SPLIT)).toBe(0);
  }, 30_000);

  it('deletes wait while the tables are built', async () => {
    await existingInstall(randomPartials(8, 20));
    let resume: () => void = () => undefined;
    const held = new Promise<void>((r) => { resume = r; });
    const engine = await start({ tracesByHourOptions: { ...FAST, afterStep: async (step) => { if (step === 'snapshot') await held; } } });
    await expect.poll(tables, { timeout: 10_000 }).toContain(TRACES_SNAPSHOT);
    const before = await count('traces');
    await expect(engine.deleteSpansByTimeRange({ projectId: 'p1', from: at(0), to: at(DAY) })).rejects.toThrow(/paused/);
    await engine.dropOlderThan(at(9 * DAY));
    expect(await count('traces')).toBe(before);
    resume();
    await engine.tracesByHourSettled();
    await engine.deleteSpansByTimeRange({ projectId: 'p1', from: at(-DAY), to: at(9 * DAY) });
    await expect.poll(async () => (await engine.getTraceStats({ projectId: 'p1', from: at(0), to: at(9 * DAY) })).total, { timeout: 10_000 }).toBe(0);
    await expectSameAsTraces(engine);
  }, 60_000);

  it('keeps reading traces when the disk is too small, and deletes still run', async () => {
    await existingInstall(randomPartials(9, 20));
    const messages: string[] = [];
    const engine = await start({ tracesByHourOptions: { ...FAST, freeSpaceFactor: 1e15, log: (m) => messages.push(m) } });
    await expect.poll(() => messages.length, { timeout: 10_000 }).toBe(1);
    expect(messages[0]).toMatch(/GiB free/);
    await expectSameAsTraces(engine);
    await expect.poll(async () => engine.deleteSpansByTimeRange({ projectId: 'p1', from: at(0), to: at(DAY) }).then(() => true, () => false)).toBe(true);
  }, 30_000);

  it('tracesByHour: false removes the tables, and turning it on again rebuilds them', async () => {
    const first = await start({ tracesByHourOptions: { ...FAST, historyShare: 0.5 } });
    await first.upsertTraces(randomPartials(10, 60));
    await first.getTraceStats({ projectId: 'p1', from: at(0), to: at(HOUR) });
    const off = await start({ tracesByHour: false });
    expect(await tables()).toEqual(expect.not.arrayContaining([TRACES_BY_HOUR, `${TRACES_BY_HOUR}_mv`]));
    await off.upsertTraces(randomPartials(11, 60));
    await expectSameAsTraces(off);
    // A process that had them in use goes on with traces.
    await expectSameAsTraces(first);
    const on = await start();
    await on.tracesByHourSettled();
    expect(await count(TRACES_BY_HOUR)).toBeGreaterThan(100);
    await expectSameAsTraces(on);
  }, 60_000);

  it('falls back to traces when the by-hour tables fail', async () => {
    const engine = await start();
    await engine.upsertTraces(randomPartials(12, 40));
    await client.command({ query: `DROP VIEW ${TRACES_ARRIVED}_mv SYNC` });
    await client.command({ query: `DROP TABLE ${TRACE_HOURS}_mv SYNC` });
    await client.command({ query: `DROP TABLE ${TRACE_HOURS} SYNC` });
    await expectSameAsTraces(engine);
  }, 30_000);

  it('a range over most of the stored history reads traces', async () => {
    const engine = await start({ tracesByHourOptions: { ...FAST, historyShare: 0.5 } });
    await engine.upsertTraces(Array.from({ length: 100 }, (_, i) => partial(`t${i}`, i * HOUR, i * HOUR + 10)));
    const byHour = new TracesByHour(runner());
    expect(await byHour.narrows(at(10 * HOUR), at(12 * HOUR))).toBe(true);
    expect(await byHour.narrows(at(0), at(48 * HOUR))).toBe(true);
    expect(await byHour.narrows(at(0), at(50 * HOUR))).toBe(false);
    expect(await byHour.narrows(at(-400 * DAY), at(400 * DAY))).toBe(false);
    // Outside the stored hours there is nothing to read by hour.
    expect(await byHour.narrows(at(90 * DAY), at(300 * DAY))).toBe(true);
    await expectSameAsTraces(engine);
  }, 30_000);

  it('hour numbers of the client match those of the server', async () => {
    for (const ms of [0, 1, HOUR - 1, HOUR, BASE, BASE + HOUR - 1, Date.UTC(2100, 0, 1), -1, -HOUR]) {
      const [row] = await rows<{ h: number }>(`SELECT toInt32(intDiv(toInt64(${ms}), ${HOUR})) AS h`);
      expect(traceHour(ms) + 0, String(ms)).toBe(Number(row.h));
    }
  });
});
