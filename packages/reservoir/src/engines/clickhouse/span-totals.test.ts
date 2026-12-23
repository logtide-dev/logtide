// The hourly span totals against a live server: a read of the totals must give
// what a read of the spans gives, whatever is written, deleted, merged, moved
// or built meanwhile, and no insert or delete of spans may suffer from them.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { durationQuantum, quantilesOfQuanta } from '../../core/duration-quantum.js';
import type { SpanKind, SpanRecord, SpanStatusCode } from '../../core/types.js';
import { ClickHouseEngine, type ClickHouseEngineOptions } from './clickhouse-engine.js';
import { spansTableDdl } from './daily-tables.js';
import { OLD_SPANS_SORTING_KEY, SPANS_SORTING_KEY, type RepartitionRunner } from './repartition.js';
import { insertTime } from './query-translator.js';
import { addSpanTotalsSql, SPAN_TOTALS_DDL, SPAN_TOTALS_PROJECTION, SpanTotals, totalsHours, totalsQuantilesSql } from './span-totals.js';

const addSpanTotalsSqlForTest = () => addSpanTotalsSql('spans');

const DATABASE = process.env.RESERVOIR_CH_SPAN_TOTALS_DATABASE ?? 'ux16_span_totals';
const CONFIG = { host: 'localhost', port: 18123, database: DATABASE, username: 'default', password: '' };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Two days before a month change.
const BASE = Date.UTC(2026, 9, 30, 0, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);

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

/** Spans of p1 and p2 over four days, some on the borders of an hour. */
function randomSpans(seed: number, count: number, from = 0, to = 4 * DAY): SpanRecord[] {
  const r = random(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(r() * list.length)];
  return Array.from({ length: count }, (_, i) => {
    const ms = from + Math.floor(r() * (to - from));
    const time = at(i % 8 === 0 ? ms - (ms % HOUR) : i % 8 === 1 ? ms - (ms % HOUR) + HOUR - 1 : ms);
    const durationMs = i % 5 === 0 ? pick([0, 1, 2, 50, 63, 64, 100, 101, 1000, 60_000, 60_001]) : Math.floor(Math.exp(r() * 12));
    return {
      time, startTime: time, endTime: new Date(time.getTime() + durationMs), durationMs,
      spanId: `s${seed}-${i}`, traceId: `t${seed}-${i % 50}`, parentSpanId: pick([undefined, '', 'parent', 'parent']),
      projectId: i % 4 === 0 ? 'p2' : 'p1', serviceName: pick(['api', 'db', 'queue']), operationName: `op ${Math.floor(r() * 4)}`,
      kind: pick<SpanKind | undefined>(['SERVER', 'CLIENT', 'INTERNAL', undefined]),
      statusCode: pick<SpanStatusCode | undefined>(['OK', 'ERROR', 'UNSET', undefined]),
      sampleWeight: pick([1, 1, 1, 2.5]),
    };
  });
}

describe('span totals ranges', () => {
  const h = BASE / HOUR;
  it('takes the whole hours of a range of more than 6 hours', () => {
    expect(totalsHours({ from: at(0), to: at(6 * HOUR) })).toBeNull();
    expect(totalsHours({ from: at(0), to: at(7 * HOUR) })).toEqual({ first: h, end: h + 7 });
    expect(totalsHours({ from: at(1), to: at(8 * HOUR - 2) })).toEqual({ first: h + 1, end: h + 7 });
    // The last millisecond completes the hour, unless it is left out.
    expect(totalsHours({ from: at(0), to: at(8 * HOUR - 1) })).toEqual({ first: h, end: h + 8 });
    expect(totalsHours({ from: at(0), to: at(8 * HOUR - 1), toExclusive: true })).toEqual({ first: h, end: h + 7 });
    expect(totalsHours({ from: at(0), to: at(8 * HOUR), fromExclusive: true, toExclusive: true })).toEqual({ first: h + 1, end: h + 8 });
    expect(totalsHours({})).toEqual({ first: 24, end: null });
    expect(totalsHours({ from: new Date(0), to: at(0) })).toEqual({ first: 24, end: h });
  });

  it('leaves buckets that cut hours to the spans', () => {
    expect(totalsHours({ from: at(0), to: at(DAY) }, 1800)).toBeNull();
    expect(totalsHours({ from: at(0), to: at(DAY) }, 7200)).not.toBeNull();
  });
});

describe('ClickHouse span totals (integration)', () => {
  let client: ClickHouseClient;
  let available = false;
  const engines: ClickHouseEngine[] = [];
  let warn: ReturnType<typeof vi.spyOn>;

  const command = async (query: string, query_params?: Record<string, unknown>) => { await client.command({ query, query_params }); };
  const rows = async <T>(query: string, query_params?: Record<string, unknown>) =>
    (await (await client.query({ query, query_params, format: 'JSONEachRow' })).json()) as T[];
  const run: RepartitionRunner = { command, rows };
  const count = async (from: string): Promise<number> => Number((await rows<{ n: string }>(`SELECT count() AS n FROM ${from}`))[0].n);
  const here = "database = currentDatabase() AND table = 'spans'";
  const pending = () => count(`system.mutations WHERE ${here} AND NOT is_done`);
  const settled = () => expect.poll(pending, { timeout: 30_000 }).toBe(0);
  /** Active parts of spans without totals. */
  const bare = () => count(
    `system.parts WHERE ${here} AND active AND rows > 0 AND name NOT IN (SELECT parent_name FROM system.projection_parts WHERE ${here} AND active AND name = '${SPAN_TOTALS_PROJECTION}')`,
  );
  const refreshed = async (totals: { refresh(now?: number): Promise<boolean> }) => {
    for (let i = 0; i < 500; i++) {
      if (await totals.refresh()) return;
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
    throw new Error('never finished');
  };

  async function start(options: ClickHouseEngineOptions = {}): Promise<ClickHouseEngine> {
    const engine = new ClickHouseEngine(CONFIG, {
      insertFlushMs: 20, traceSummaryFlushMs: 0, autoRepartition: false, tracesByHour: false, spanTotals: true, spanTotalsMinSpans: 0, ...options,
    });
    engines.push(engine);
    await engine.connect();
    await engine.initialize();
    return engine;
  }
  const ingest = async (engine: ClickHouseEngine, spans: SpanRecord[]) => expect((await engine.ingestSpans(spans)).errors).toBeUndefined();

  /** The spans table as 1.8 left it. */
  const oldTable = async (partition = 'toYYYYMMDD(time)', sorting = OLD_SPANS_SORTING_KEY) => {
    await command(spansTableDdl('spans').replace(`,\n      ${SPAN_TOTALS_DDL}`, '')
      .replace('PARTITION BY toYYYYMMDD(time)', `PARTITION BY ${partition}`).replace(`ORDER BY (${SPANS_SORTING_KEY})`, `ORDER BY (${sorting})`));
    expect((await rows<{ q: string }>("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'"))[0].q).not.toContain('PROJECTION');
  };

  type Range = { from: Date; to: Date };
  const RANGES: Range[] = [
    { from: at(-DAY), to: at(5 * DAY) },
    { from: at(5 * HOUR + 1234), to: at(2 * DAY + 7 * HOUR + 99_999) },
    { from: at(DAY), to: at(2 * DAY - 1) },
    { from: at(DAY + 1), to: at(DAY + 9 * HOUR) },
  ];
  const READS: Record<string, (e: ClickHouseEngine, r: Range) => Promise<unknown>> = {
    total: (e, r) => e.aggregateSpans({ projectId: 'p1', ...r }),
    groups: (e, r) => e.aggregateSpans({ projectId: ['p1', 'p2'], groupBy: [{ field: 'service' }, { field: 'status' }], bucketSeconds: 3 * 3600, limit: 50, ...r }),
    filtered: (e, r) => e.aggregateSpans({ projectId: 'p1', kind: 'SERVER', statusCode: 'UNSET', groupBy: [{ field: 'operation' }, { field: 'kind' }], minStored: 2, ...r }),
    heatmap: (e, r) => e.getSpanHeatmap({ projectId: 'p1', bucketSeconds: 3600, ...r }),
    operations: (e, r) => e.getOperationStats({ projectId: 'p1', ...r }),
    histogram: (e, r) => e.getLatencyHistogram({ projectId: 'p2', operation: 'op 1', ...r }),
    timeseries: (e, r) => e.getSpanTimeseries({ projectIds: ['p1'], bucket: 'day', groupByService: true, ...r }),
    health: async (e, r) => (await e.getServiceHealthStats('p2', r.from, r.to)).sort((a, b) => (a.serviceName < b.serviceName ? -1 : 1)),
    'health of all time': async (e) => (await e.getServiceHealthStats('p1')).sort((a, b) => (a.serviceName < b.serviceName ? -1 : 1)),
  };
  /** Equal, but for rounding, and for percentiles within half a quantum. */
  const same = (got: unknown, want: unknown, path: string): void => {
    if (typeof want === 'number' && typeof got === 'number') {
      const tolerance = /\.p\d\d/.test(path) ? want / 60 : Math.abs(want) * 1e-9;
      if (Math.abs(got - want) > tolerance + 1e-6) throw new Error(`${path}: ${got} instead of ${want}`);
    } else if (want !== null && typeof want === 'object' && !(want instanceof Date)) {
      expect(Object.keys(got as object), path).toEqual(Object.keys(want));
      for (const [k, v] of Object.entries(want)) if (k !== 'percentiles') same((got as Record<string, unknown>)[k], v, `${path}.${k}`);
    } else {
      expect(got, path).toEqual(want);
    }
  };
  async function compare(spans: ClickHouseEngine, totals: ClickHouseEngine, what: string): Promise<void> {
    for (const [i, range] of RANGES.entries()) {
      for (const [name, read] of Object.entries(READS)) same(await read(totals, range), await read(spans, range), `${what}, ${name} ${i}`);
    }
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('Reading the hourly span totals failed')), 'a read of the totals failed').toEqual([]);
  }

  beforeAll(async () => {
    const bootstrap = createClient({ url: 'http://localhost:18123', username: 'default', password: '' });
    try {
      await bootstrap.command({ query: `CREATE DATABASE IF NOT EXISTS ${DATABASE}` });
      available = true;
    } catch (err) {
      if (process.env.RESERVOIR_CONFORMANCE_REQUIRED === '1') throw err;
    } finally {
      await bootstrap.close();
    }
    if (available) client = createClient({ url: 'http://localhost:18123', username: 'default', password: '', database: DATABASE });
  });
  beforeEach(async (ctx) => {
    if (!available) return ctx.skip();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await command(`DROP DATABASE IF EXISTS ${DATABASE} SYNC`);
    await createEmpty();
  });
  const createEmpty = async () => {
    const bootstrap = createClient({ url: 'http://localhost:18123', username: 'default', password: '' });
    await bootstrap.command({ query: `CREATE DATABASE ${DATABASE}` });
    await bootstrap.close();
  };
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(engines.splice(0).map((e) => e.disconnect()));
  });
  afterAll(async () => {
    if (!available) return;
    await command(`DROP DATABASE IF EXISTS ${DATABASE} SYNC`);
    await client.close();
  });

  it('computes quanta and percentiles like duration-quantum.ts, and the buckets of the latency bounds', async () => {
    await start();
    const r = random(7);
    const durations = [
      ...Array.from({ length: 300 }, (_, i) => i), ...LATENCY_HISTOGRAM_BOUNDS_MS.flatMap((b) => [b - 1, b, b + 1]),
      ...Array.from({ length: 26 }, (_, i) => [2 ** (i + 6) - 1, 2 ** (i + 6), 2 ** (i + 6) + 1]).flat(), 2 ** 32 - 1,
      ...Array.from({ length: 3000 }, () => Math.floor(Math.exp(r() * 22))),
    ];
    await client.insert({ table: 'spans', format: 'JSONEachRow', values: durations.map((duration_ms, i) => ({ time: BASE, span_id: String(duration_ms), trace_id: String(i), project_id: 'q', service_name: 's', operation_name: `o${duration_ms}`, start_time: BASE, end_time: BASE, duration_ms })) });
    const keys = /GROUP BY (.*)\)$/.exec(SPAN_TOTALS_DDL)![1];
    const [quantum, start_] = [keys.slice(keys.indexOf('duration_ms - ')), /roundDown\(duration_ms, \[[^\]]*\]\)/.exec(keys)![0]];
    for (const row of await rows<{ d: number; q: string; s: number }>(`SELECT DISTINCT duration_ms AS d, ${quantum} AS q, ${start_} AS s FROM spans`)) {
      expect(Number(row.q), String(row.d)).toBe(durationQuantum(row.d));
      const below = LATENCY_HISTOGRAM_BOUNDS_MS.filter((b) => b < row.d);
      expect(Number(row.s), String(row.d)).toBe(below.length > 0 ? below[below.length - 1] + 1 : 0);
    }
    const ps = [0, 0.5, 0.95, 0.99, 1];
    for (const n of [1, 2, 3, 20, 101]) {
      const quanta = Array.from({ length: n }, () => [durationQuantum(Math.exp(r() * 15)), 1 + Math.floor(r() * 4)] as const);
      const [row] = await rows<{ p: number[] }>(`SELECT ${totalsQuantilesSql(ps)} AS p FROM (SELECT x.1 AS t_q, toUInt64(x.2) AS t_n FROM (SELECT arrayJoin([${quanta.map(([q, c]) => `(toUInt32(${q}), ${c})`).join(', ')}]) AS x))`);
      quantilesOfQuanta(quanta, ps)!.forEach((want, i) => expect(row.p[i]).toBeCloseTo(want, 6));
    }
  });

  it('stores the totals in wide parts too: every file name fits a file system', async () => {
    const engine = await start();
    await command('ALTER TABLE spans MODIFY SETTING min_bytes_for_wide_part = 0, min_rows_for_wide_part = 0');
    await ingest(engine, randomSpans(1, 200));
    expect(await count(`system.projection_parts WHERE ${here} AND active AND part_type = 'Wide'`)).toBeGreaterThan(0);
    const columns = await rows<{ c: string }>(`SELECT DISTINCT column AS c FROM system.projection_parts_columns WHERE ${here}`);
    expect(columns.length).toBe(13);
    for (const { c } of columns) expect(c.replace(/\W/g, '%00').length, c).toBeLessThan(220);
  });

  it('every read uses the totals, and no read of a short range does', async () => {
    const engine = await start();
    await ingest(engine, randomSpans(1, 400));
    const used = async (read: () => Promise<unknown>) => {
      await command('SYSTEM FLUSH LOGS');
      const before = await count(`system.query_log WHERE type = 'QueryFinish' AND current_database = '${DATABASE}' AND has(projections, '${DATABASE}.spans.${SPAN_TOTALS_PROJECTION}')`);
      await read();
      await command('SYSTEM FLUSH LOGS');
      return (await count(`system.query_log WHERE type = 'QueryFinish' AND current_database = '${DATABASE}' AND has(projections, '${DATABASE}.spans.${SPAN_TOTALS_PROJECTION}')`)) - before;
    };
    for (const [name, read] of Object.entries(READS)) expect(await used(() => read(engine, RANGES[1])), name).toBeGreaterThan(0);
    expect(warn).not.toHaveBeenCalled();
    for (const [name, read] of Object.entries(READS)) {
      if (name !== 'health of all time') expect(await used(() => read(engine, { from: at(DAY), to: at(DAY + 6 * HOUR) })), name).toBe(0);
    }
  }, 60_000);

  it('builds the history of an existing install newest first, right at every step', async () => {
    await oldTable();
    const spans = await start({ spanTotals: false });
    for (let i = 0; i < 4; i++) await ingest(spans, randomSpans(10 + i, 300));
    const totals = await start();
    expect(await bare()).toBeGreaterThan(0);
    await compare(spans, totals, 'before');
    for (let i = 0, done = false; !done; i++) {
      expect(i).toBeLessThan(200);
      done = await totals.refreshSpanTotals();
      if (i < 6) await compare(spans, totals, `step ${i}`);
    }
    expect(await bare()).toBe(0);
    const built = await rows<{ c: string }>(`SELECT command AS c FROM system.mutations WHERE ${here} ORDER BY create_time, mutation_id`);
    expect(built.map((b) => /'(\d+)'/.exec(b.c)![1])).toEqual(['20261102', '20261101', '20261031', '20261030']);
    await compare(spans, totals, 'after');
  }, 120_000);

  it('several builders, a writer, deletes and merges at once', async () => {
    await oldTable();
    const spans = await start({ spanTotals: false });
    await ingest(spans, randomSpans(20, 600));
    const totals = await start();
    const other = await start();
    await Promise.all([
      refreshed({ refresh: () => totals.refreshSpanTotals() }),
      refreshed({ refresh: () => other.refreshSpanTotals() }),
      (async () => { for (let i = 0; i < 15; i++) await ingest(spans, randomSpans(30 + i, 40)); })(),
      (async () => { for (let i = 0; i < 5; i++) await command('OPTIMIZE TABLE spans').catch(() => undefined); })(),
      totals.deleteSpansByTimeRange({ projectId: 'p1', from: at(0), to: at(9 * HOUR + 1234) }),
      other.deleteSpansByTimeRange({ projectId: 'p1', serviceName: 'db', from: at(DAY), to: at(2 * DAY) }),
    ]);
    await settled();
    await compare(spans, totals, 'mixed');
    await refreshed({ refresh: () => totals.refreshSpanTotals() });
    await settled();
    expect(await bare()).toBe(0);
    await compare(spans, totals, 'finished');
  }, 120_000);

  it('late spans, retention, service deletes and purges show at the same moment as in the spans', async () => {
    const totals = await start();
    const spans = await start({ spanTotals: false });
    await ingest(totals, randomSpans(40, 600));
    await compare(spans, totals, 'written');
    await ingest(totals, randomSpans(41, 50, 0, 5 * HOUR));
    await compare(spans, totals, 'late');
    await command('SYSTEM STOP MERGES spans');
    await totals.deleteSpansByTimeRange({ projectId: 'p1', from: new Date(0), to: at(DAY + 2 * HOUR + 777) });
    await totals.deleteSpansByTimeRange({ projectId: 'p1', serviceName: ['api'], from: at(2 * DAY), to: at(3 * DAY) });
    await compare(spans, totals, 'delete not done yet');
    await command('SYSTEM START MERGES spans');
    await settled();
    await compare(spans, totals, 'deleted');
    await totals.dropOlderThan(at(2 * DAY + HOUR));
    await compare(spans, totals, 'dropped');
    await totals.deleteSpansByTimeRange({ projectId: 'p2', from: new Date(0), to: new Date('2100-01-01T00:00:00Z') });
    await settled();
    await compare(spans, totals, 'purged');
    // Only the totals can answer this one, and they know nothing of p2 either.
    expect(await rows("SELECT project_id AS p, count() AS n FROM spans WHERE project_id = 'p2' GROUP BY p SETTINGS force_optimize_projection = 1")).toEqual([]);
    expect(await rows("SELECT project_id AS p FROM spans WHERE project_id = 'p1' GROUP BY p SETTINGS force_optimize_projection = 1")).toEqual([{ p: 'p1' }]);
  }, 120_000);

  it('cancels a build that fails, so deletes go on, and tries again later', async () => {
    await oldTable();
    const engine = await start();
    await command(`ALTER TABLE spans DROP PROJECTION ${SPAN_TOTALS_PROJECTION}`);
    await ingest(engine, randomSpans(50, 200, 0, 5 * HOUR));
    await command('SYSTEM STOP MERGES spans');
    const log: string[] = [];
    let fails = false;
    const totals = new SpanTotals({
      command,
      rows: async <T>(query: string, params?: Record<string, unknown>) => {
        const result = await rows<T>(query, params);
        return fails && query.includes('system.mutations') ? result.map((m) => ({ ...m, reason: 'no memory' })) : result;
      },
    }, (m) => log.push(m));
    expect(await totals.refresh(0)).toBe(false);
    expect(await totals.refresh(0)).toBe(false); // still running
    expect(await pending()).toBe(1);
    await engine.deleteSpansByTimeRange({ projectId: 'p1', from: at(0), to: at(HOUR) });
    expect(await pending()).toBe(2);
    fails = true;
    await totals.refresh(0);
    fails = false;
    expect(log.join()).toContain('no memory');
    expect((await rows<{ c: string }>(`SELECT command AS c FROM system.mutations WHERE ${here} AND NOT is_done`)).map((m) => m.c.slice(0, 6))).toEqual(['DELETE']);
    expect(await totals.refresh(0)).toBe(true); // a delete is waiting: nothing is started in front of the next one
    await command('SYSTEM START MERGES spans');
    await settled();
    expect(await totals.refresh(1)).toBe(true);
    expect(await bare()).toBe(1);
    expect(await totals.refresh(11 * 60_000)).toBe(false);
    await settled();
    expect(await bare()).toBe(0);
  }, 60_000);

  it('does not build without free disk space', async () => {
    await oldTable();
    await ingest(await start({ spanTotals: false }), randomSpans(60, 50));
    const log: string[] = [];
    const totals = new SpanTotals({
      command,
      rows: async <T>(query: string, params?: Record<string, unknown>) => (await rows<T>(query, params)).map((r) => ('free' in (r as object) ? { ...r, free: '1' } : r)),
    }, (m) => log.push(m));
    while (!(await totals.refresh(0)));
    expect(log.length).toBe(4);
    expect(await count(`system.mutations WHERE ${here}`)).toBe(0);
  }, 60_000);

  it('switched off, it reads the spans and leaves the table alone', async () => {
    await oldTable();
    const engine = await start({ spanTotals: false });
    await ingest(engine, randomSpans(70, 100));
    expect(await engine.refreshSpanTotals()).toBe(true);
    expect((await engine.aggregateSpans({ projectId: 'p1', ...RANGES[0] })).percentiles).toBe('exact');
    expect(await count(`system.tables WHERE database = currentDatabase() AND name = 'spans' AND position(create_table_query, '${SPAN_TOTALS_PROJECTION}') > 0`)).toBe(0);
  }, 60_000);

  it('off by default and switched off on a new install: no totals, and file names are shortened all the same', async () => {
    const byDefault = await start({ spanTotals: undefined });
    const [first] = await rows<{ q: string }>("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'");
    expect(first.q).not.toContain(SPAN_TOTALS_PROJECTION);
    expect(first.q).toContain('replace_long_file_name_to_hash = 1');
    await ingest(byDefault, randomSpans(71, 200));
    expect(await byDefault.refreshSpanTotals()).toBe(true);
    expect(await count(`system.mutations WHERE ${here}`)).toBe(0);
    expect((await byDefault.aggregateSpans({ projectId: 'p1', ...RANGES[0] })).percentiles).toBe('exact');
    await command('DROP TABLE spans SYNC');
    await start({ spanTotals: false });
    const [table] = await rows<{ q: string }>("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'");
    expect(table.q).not.toContain(SPAN_TOTALS_PROJECTION);
    expect(table.q).toContain('replace_long_file_name_to_hash = 1');
    await command('DROP TABLE spans SYNC');
    await start();
    const [again] = await rows<{ q: string }>("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'");
    expect(again.q).toContain(SPAN_TOTALS_PROJECTION);
    expect(again.q).toContain('replace_long_file_name_to_hash = 1');
    // Switched off again: the totals stay, are kept up to date, and are not read.
    const off = await start({ spanTotals: undefined });
    await ingest(off, randomSpans(72, 200));
    const [still] = await rows<{ q: string }>("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'");
    expect(still.q).toContain(SPAN_TOTALS_PROJECTION);
    expect(await bare()).toBe(0);
    expect((await off.aggregateSpans({ projectId: 'p1', ...RANGES[0] })).percentiles).toBe('exact');
    expect(await off.refreshSpanTotals()).toBe(true);
  }, 60_000);

  it('an older version may write and delete next to it, also while the totals are switched off or gone', async () => {
    const totals = await start();
    const spans = await start({ spanTotals: false });
    await ingest(totals, randomSpans(75, 300));
    // The statements of 1.8: no column of 1.9, no knowledge of the totals.
    const old = async (seed: number) => {
      await client.insert({
        table: 'spans', format: 'JSONEachRow',
        values: randomSpans(seed, 100).map((s) => ({
          time: insertTime(s.time), span_id: s.spanId, trace_id: s.traceId, parent_span_id: s.parentSpanId ?? null, project_id: s.projectId, service_name: s.serviceName,
          operation_name: s.operationName, start_time: insertTime(s.startTime), end_time: insertTime(s.endTime), duration_ms: s.durationMs, kind: s.kind ?? null, status_code: s.statusCode ?? null,
        })),
      });
    };
    // Mutations run in the background: compare only once they are done, or the two reads
    // of a comparison can see the data before and after one.
    const oldDelete = async (seed: number) => {
      await command("ALTER TABLE spans DELETE WHERE project_id = 'p1' AND time <= {to:DateTime64(3)}", { to: (BASE + seed * HOUR / 10) / 1000 });
      await command("ALTER TABLE spans DELETE IN PARTITION ID '20261101' WHERE project_id = 'p2'");
    };
    await old(76);
    await compare(spans, totals, 'next to an older version');
    await oldDelete(76);
    await settled();
    await compare(spans, totals, 'deleted by an older version');
    await command(`ALTER TABLE spans DROP PROJECTION ${SPAN_TOTALS_PROJECTION}`);
    await settled();
    await old(150);
    await oldDelete(150);
    await settled();
    const again = await start();
    await compare(spans, again, 'switched on again');
    await refreshed({ refresh: () => again.refreshSpanTotals() });
    await settled();
    expect(await bare()).toBe(0);
    await compare(spans, again, 'built again');
  }, 120_000);

  it.each([
    { sorted: 'by trace', sorting: OLD_SPANS_SORTING_KEY, cutUsesTotals: false }, // the cut ends read their whole days: the totals would only add
    { sorted: 'by hour', sorting: SPANS_SORTING_KEY, cutUsesTotals: true }, // they read their hours
  ])('uses the totals only where they save work, spans sorted $sorted', async ({ sorting, cutUsesTotals }) => {
    await oldTable(undefined, sorting);
    const engine = await start({ spanTotalsMinSpans: 1 });
    await command(`ALTER TABLE spans DROP PROJECTION ${SPAN_TOTALS_PROJECTION}`);
    // A busy day: many spans, few operations and durations, so the totals are far fewer rows.
    const busy = (seed: number, day: number) => Array.from({ length: 80_000 }, (_, i) => {
      const time = at(day * DAY + Math.floor((i * DAY) / 80_000));
      return {
        time, startTime: time, endTime: time, durationMs: 100 + (i % 3), spanId: `b${seed}-${i}`, traceId: `bt${seed}-${i % 997}`,
        projectId: 'p1', serviceName: 'api', operationName: `op ${i % 2}`,
      } satisfies SpanRecord;
    });
    for (let day = 0; day < 3; day++) await ingest(engine, busy(day, day));
    // Whether a read went to the totals (its percentiles are approximate either way: 80,000 spans a group).
    const approximate = async (range: Range, e = engine) => {
      const inner = e as unknown as { runQuery(args: { query: string }, ...rest: unknown[]): Promise<unknown> };
      const original = inner.runQuery;
      let used = false;
      inner.runQuery = (args, ...rest) => {
        used ||= args.query.includes('sum(t_n)');
        return original.call(e, args, ...rest);
      };
      try {
        await e.aggregateSpans({ projectId: 'p1', ...range });
        return used;
      } finally {
        inner.runQuery = original;
      }
    };
    const wholeDays = { from: at(0), to: at(3 * DAY - 1) };
    const cut = { from: at(DAY + 2 * HOUR + 1), to: at(3 * DAY - HOUR) };
    expect(await approximate(wholeDays)).toBe(false); // no totals yet
    await refreshed({ refresh: () => engine.refreshSpanTotals() });
    const fresh = await start({ spanTotalsMinSpans: 1 }); // the first engine keeps its choice for a minute
    expect(await approximate(wholeDays, fresh)).toBe(true);
    expect(await approximate(cut, fresh)).toBe(cutUsesTotals);
    expect(await approximate(wholeDays, await start({ spanTotalsMinSpans: undefined }))).toBe(false); // a small install
    expect(warn).not.toHaveBeenCalled();
  }, 60_000);

  it('the reads of one page agree, and a server that cannot plan reads the spans once', async () => {
    const engine = await start({ spanTotalsMinSpans: 1 });
    await ingest(engine, randomSpans(85, 300));
    const plans: string[] = [];
    const inner = engine as unknown as { runQuery(args: { query: string }, ...rest: unknown[]): Promise<unknown> };
    const original = inner.runQuery.bind(engine);
    inner.runQuery = (args, ...rest) => {
      if (args.query.includes('EXPLAIN json')) plans.push(args.query);
      return original(args, ...rest);
    };
    const range = RANGES[1];
    await engine.aggregateSpans({ projectId: 'p1', ...range, groupBy: [{ field: 'service' }], bucketSeconds: 3600 });
    await engine.getSpanHeatmap({ projectId: 'p1', ...range, bucketSeconds: 3600 });
    await engine.getOperationStats({ projectId: 'p1', ...range });
    expect(plans.length).toBe(2); // one decision, two plans
    const readonly = await start({ spanTotalsMinSpans: 1 });
    const queries: string[] = [];
    const other = readonly as unknown as { runQuery(args: { query: string }, ...rest: unknown[]): Promise<unknown> };
    const run = other.runQuery.bind(readonly);
    other.runQuery = (args, ...rest) => {
      queries.push(args.query);
      return args.query.includes('EXPLAIN json') ? Promise.reject(new Error('Cannot execute query in readonly mode')) : run(args, ...rest);
    };
    expect((await readonly.aggregateSpans({ projectId: 'p1', ...range })).percentiles).toBe('exact');
    expect((await readonly.aggregateSpans({ projectId: 'p1', ...range, groupBy: [{ field: 'kind' }] })).percentiles).toBe('exact');
    expect(queries.filter((q) => q.includes('sum(t_n)'))).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('the group without a kind or status is found in parts with totals', async () => {
    const totals = await start();
    const spans = await start({ spanTotals: false });
    await ingest(totals, randomSpans(88, 800));
    const range = RANGES[0];
    for (const read of [
      (e: ClickHouseEngine) => e.aggregateSpans({ projectId: 'p1', ...range, groupBy: [{ field: 'kind' }], onlyGroups: [[null]], bucketSeconds: 3600 }),
      (e: ClickHouseEngine) => e.aggregateSpans({ projectId: 'p1', ...range, groupBy: [{ field: 'service' }, { field: 'kind' }], onlyGroups: [['db', null]] }),
      (e: ClickHouseEngine) => e.aggregateSpans({ projectId: 'p1', ...range, statusCode: 'UNSET', groupBy: [{ field: 'kind' }] }),
      (e: ClickHouseEngine) => e.getSpanHeatmap({ projectId: 'p1', ...range, statusCode: ['UNSET'], bucketSeconds: 3600 }),
    ]) {
      const want = await read(spans);
      expect(JSON.stringify(want)).toMatch(/"count":[1-9]/);
      same(await read(totals), want, 'null group');
    }
    expect(warn).not.toHaveBeenCalled();
  }, 60_000);

  for (const switched of ['on', 'off after a crash', 'off by default'] as const) {
    it(`a delete that keeps failing is queued again and cancelled, with the totals ${switched}`, async () => {
      const engine = await start({ spanDeletePatienceS: 0, spanTotals: switched === 'on' ? true : switched === 'off after a crash' ? false : undefined });
      if (switched !== 'on') await command(addSpanTotalsSqlForTest());
      await ingest(engine, randomSpans(89, 400));
      // Fails until the gate has a row, like a delete short of memory until the totals of its partition are gone.
      await command('CREATE TABLE gate (x UInt8) ENGINE = MergeTree ORDER BY x');
      await command("ALTER TABLE spans DELETE IN PARTITION ID '20261031' WHERE project_id = 'p1' AND throwIf((SELECT count() FROM gate) = 0) = 0");
      await expect.poll(() => count(`system.mutations WHERE ${here} AND NOT is_done AND latest_fail_reason != ''`), { timeout: 20_000 }).toBe(1);
      const [stuck] = await rows<{ id: string; command: string }>(`SELECT mutation_id AS id, command FROM system.mutations WHERE ${here} AND NOT is_done`);
      // Whatever the switch, the next span delete looks first; the refresh does so too while the totals are on.
      if (switched === 'on') expect(await engine.refreshSpanTotals()).toBe(true); // a delete is pending: nothing to build
      await engine.deleteSpansByTimeRange({ projectId: 'p2', from: at(2 * DAY), to: at(3 * DAY - 1) });
      const queued = await rows<{ id: string; c: string; done: number }>(`SELECT mutation_id AS id, command AS c, is_done AS done FROM system.mutations WHERE ${here} ORDER BY create_time, mutation_id`);
      expect(queued.map((m) => m.id)).not.toContain(stuck.id); // cancelled
      const commands = queued.map((m) => m.c);
      expect(commands).toContain(stuck.command); // queued again
      expect(commands.indexOf("CLEAR PROJECTION proj_span_totals IN PARTITION ID '20261031'")).toBeLessThan(commands.indexOf(stuck.command));
      await command('INSERT INTO gate VALUES (1)');
      await settled();
      expect(await count("spans WHERE project_id = 'p1' AND time >= '2026-10-31 00:00:00' AND time < '2026-11-01 00:00:00'")).toBe(0);
      expect(await count("spans WHERE project_id = 'p2' AND time >= '2026-11-01 00:00:00' AND time < '2026-11-02 00:00:00'")).toBe(0);
      expect(await count("spans WHERE project_id = 'p2' AND time >= '2026-10-31 00:00:00' AND time < '2026-11-01 00:00:00'")).toBeGreaterThan(0);
      await refreshed({ refresh: () => (engine as unknown as { spanTotalsOf(): SpanTotals }).spanTotalsOf().refresh(Date.now() + DAY) });
      await settled();
      expect(await bare()).toBe(0);
      await compare(await start({ spanTotals: false }), await start(), 'after the delete');
    }, 90_000);
  }

  it('without the totals on the table, a failing delete is left to ClickHouse', async () => {
    const engine = await start({ spanDeletePatienceS: 0, spanTotals: undefined });
    await ingest(engine, randomSpans(91, 200));
    await command('CREATE TABLE gate (x UInt8) ENGINE = MergeTree ORDER BY x');
    await command("ALTER TABLE spans DELETE IN PARTITION ID '20261031' WHERE project_id = 'p1' AND throwIf((SELECT count() FROM gate) = 0) = 0");
    await expect.poll(() => count(`system.mutations WHERE ${here} AND NOT is_done AND latest_fail_reason != ''`), { timeout: 20_000 }).toBe(1);
    const before = await rows<{ id: string }>(`SELECT mutation_id AS id FROM system.mutations WHERE ${here}`);
    expect(await engine.refreshSpanTotals()).toBe(true);
    await engine.deleteSpansByTimeRange({ projectId: 'p2', from: at(DAY), to: at(2 * DAY - 1) });
    const after = await rows<{ id: string; c: string }>(`SELECT mutation_id AS id, command AS c FROM system.mutations WHERE ${here} ORDER BY create_time, mutation_id`);
    expect(after.map((m) => m.id).slice(0, before.length)).toEqual(before.map((m) => m.id)); // nothing cancelled
    expect(after.filter((m) => m.c.startsWith('CLEAR')).length).toBe(0);
    expect(after.length).toBe(before.length + 1); // the new delete only
    await command('INSERT INTO gate VALUES (1)');
    await settled();
  }, 60_000);

  it('a delete that fails whatever the totals is queued again a few times, then left alone, and nothing piles up', async () => {
    const engine = await start({ spanDeletePatienceS: 0 });
    await ingest(engine, randomSpans(92, 200));
    await command('CREATE TABLE gate (x UInt8) ENGINE = MergeTree ORDER BY x');
    const failing = "ALTER TABLE spans DELETE IN PARTITION ID '20261031' WHERE project_id = 'p1' AND throwIf((SELECT count() FROM gate) = 0) = 0";
    await command(failing);
    await expect.poll(() => count(`system.mutations WHERE ${here} AND NOT is_done AND latest_fail_reason != ''`), { timeout: 20_000 }).toBe(1);
    // A healthy retention delete of the same partition, behind it.
    await engine.deleteSpansByTimeRange({ projectId: 'p2', from: at(DAY), to: at(2 * DAY - 1) });
    const log: string[] = [];
    const totals = new SpanTotals(run, (m) => log.push(m), 0);
    const sizes: number[] = [];
    for (let round = 0; round < 7; round++) {
      await expect.poll(() => count(`system.mutations WHERE ${here} AND NOT is_done AND latest_fail_reason = ''`), { timeout: 20_000 }).toBe(0); // all failed once
      await totals.unblockDeletes(0);
      const now = await rows<{ c: string }>(`SELECT command AS c FROM system.mutations WHERE ${here} AND NOT is_done`);
      sizes.push(now.length);
      expect(now.filter((m) => m.c.startsWith('CLEAR')).length, `round ${round}`).toBeLessThanOrEqual(1);
      expect(now.filter((m) => m.c.includes('throwIf')).length, `round ${round}`).toBe(1);
    }
    expect(Math.max(...sizes)).toBeLessThanOrEqual(4);
    expect(sizes.slice(-3)).toEqual([sizes[sizes.length - 1], sizes[sizes.length - 1], sizes[sizes.length - 1]]); // settled: nothing is queued any more
    // Three times each: the bad delete, and the retention delete that fails with it (ClickHouse runs the mutations of a part together).
    expect(log.filter((m) => m.includes('it is queued again')).length).toBe(6);
    expect(log.filter((m) => m.includes('left as it is')).length).toBe(2);
    await command('INSERT INTO gate VALUES (1)');
    await settled();
    expect(await count("spans WHERE time >= '2026-10-31 00:00:00' AND time < '2026-11-01 00:00:00'")).toBe(0);
  }, 120_000);

  it('no removal of the totals is queued while a healthy mutation or another removal is pending', async () => {
    const sent: string[] = [];
    const failingDelete = { id: 'm1', command: "DELETE IN PARTITION ID '20261031' WHERE project_id = 'p1'", reason: 'Memory limit exceeded', old: 1 };
    for (const other of [
      { id: 'm2', command: "DELETE IN PARTITION ID '20261101' WHERE project_id = 'p2'", reason: '', old: 0 },
      { id: 'm2', command: `CLEAR PROJECTION ${SPAN_TOTALS_PROJECTION} IN PARTITION ID '20261031'`, reason: 'Memory limit exceeded', old: 0 },
    ]) {
      sent.length = 0;
      const totals = new SpanTotals({
        command: async (query: string) => { sent.push(query); },
        rows: async <T>(query: string) => (query.includes('system.tables') ? [{ ddl: SPAN_TOTALS_DDL }] : query.includes('system.mutations') && !query.includes('count()') ? [failingDelete, other] : [{ n: 1 }]) as T[],
      }, () => undefined, 0);
      await totals.unblockDeletes(0);
      expect(sent.filter((q) => q.includes('CLEAR PROJECTION')), other.command).toEqual([]);
      expect(sent).toContain(`ALTER TABLE spans ${failingDelete.command}`);
    }
  });

  it('replaces a failing delete also where the server puts parentheses around commands', async () => {
    const sent: string[] = [];
    const totals = new SpanTotals({
      command: async (query: string) => { sent.push(query); },
      rows: async <T>(query: string) => (query.includes('system.tables') ? [{ ddl: SPAN_TOTALS_DDL }]
        : query.includes('count()') ? [{ n: 1 }] : [{ id: '7', command: "(DELETE WHERE project_id = 'p1')", reason: 'Memory limit exceeded', old: 1 }]) as T[],
    }, () => undefined, 0);
    await totals.unblockDeletes(0);
    expect(sent).toContain("ALTER TABLE spans DELETE WHERE project_id = 'p1'");
  });

  it('a failing build is cancelled at once, and a refresh never throws for a mutation', async () => {
    const engine = await start({ spanDeletePatienceS: 600 });
    await ingest(engine, randomSpans(90, 200));
    const log: string[] = [];
    const totals = new SpanTotals({
      command: async (query: string, params?: Record<string, unknown>) => {
        if (query.startsWith('KILL')) throw new Error('not allowed');
        await command(query, params);
      },
      rows: async <T>(query: string, params?: Record<string, unknown>) => {
        const result = await rows<T>(query, params);
        return query.includes('system.mutations') && !query.includes('create_time') ? result.map((m) => ({ ...m, reason: 'Memory limit exceeded' })) : result;
      },
    }, (m) => log.push(m));
    await command('SYSTEM STOP MERGES spans');
    await command(`ALTER TABLE spans MATERIALIZE PROJECTION ${SPAN_TOTALS_PROJECTION} IN PARTITION ID '20261031'`);
    await expect(totals.refresh()).resolves.toBe(false);
    expect(log.join()).toContain('not allowed');
    await command('SYSTEM START MERGES spans');
    await settled();
  }, 60_000);

  it('a monthly table gets the totals with its move to daily partitions', async () => {
    await oldTable('toYYYYMM(time)');
    const spans = await start({ spanTotals: false });
    await ingest(spans, randomSpans(90, 500));
    const totals = await start({ autoRepartition: true, repartitionOptions: { settleMs: 50, log: () => undefined } });
    await totals.repartitionSettled();
    expect(await rows("SELECT partition_key AS k FROM system.tables WHERE database = currentDatabase() AND name = 'spans'")).toEqual([{ k: 'toYYYYMMDD(time)' }]);
    expect(await bare()).toBe(0);
    await compare(spans, totals, 'moved');
  }, 60_000);

  it('falls back to the spans when the read of the totals fails', async () => {
    const engine = await start();
    await ingest(engine, randomSpans(95, 100));
    const inner = engine as unknown as { runNativeTimed(native: { query: string }, ...rest: unknown[]): Promise<unknown> };
    const original = inner.runNativeTimed.bind(engine);
    inner.runNativeTimed = (native, ...rest) => (native.query.includes('t_w') ? Promise.reject(new Error('broken')) : original(native, ...rest));
    const result = await engine.aggregateSpans({ projectId: 'p1', ...RANGES[0] });
    expect(result.percentiles).toBe('exact');
    expect(result.groups[0].stored).toBe(75);
    expect(warn).toHaveBeenCalled();
  }, 60_000);
});
