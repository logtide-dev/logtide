// ============================================================================
// MongoDB hourly span totals: what the shared suite cannot see
// ============================================================================
// The conformance suite (span-totals.ts) compares every read with the reference
// engine. MongoDB percentiles are always approximate, so it cannot tell whether
// a read used the totals: here the commands sent to the server say so. The rest
// covers the bookkeeping: history, crashes, writes and deletes in flight,
// several refreshers. Database `tot190_mongo_totals` (override with
// RESERVOIR_MG_TOTALS_DATABASE), dropped before and after.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MongoClient, ObjectId, type Document } from 'mongodb';
import { isConformanceRequired } from '../../conformance/index.js';
import { ReferenceEngine } from '../../conformance/reference-engine.js';
import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { durationQuantum, quantilesOfQuanta } from '../../core/duration-quantum.js';
import { latencyBucketIndex } from '../../core/aggregation-helpers.js';
import type { SpanRecord, StorageConfig } from '../../core/types.js';
import { MongoDBEngine } from './mongodb-engine.js';
import { PENDING_TIMEOUT_MS } from './rollup-ledger.js';
import { bucketIndexExpr, durationQuantumExpr, quantaPercentilesPipeline } from './span-source.js';
import { TOTALS_LAG_MS, type MongoSpanTotals } from './span-totals.js';

const DATABASE = process.env.RESERVOIR_MG_TOTALS_DATABASE ?? 'tot190_mongo_totals';
const CONFIG: StorageConfig = { host: 'localhost', port: 27017, database: DATABASE, username: '', password: '' };
const HOUR = 3_600_000;
const P1 = 'totals-1';
const P2 = 'totals-2';

describe('MongoDB hourly span totals', () => {
  let client: MongoClient | null = null;
  let engine: MongoDBEngine;
  let reference: ReferenceEngine;
  /** Aggregate commands since the last reset: collection, and whether the spans were read too. */
  let reads: { collection: string; pipeline: Document[] }[] = [];
  let nextId = 0;

  const now = Date.now();
  /** Start of the seeded history: 30 hours, the last one finished a few hours ago. */
  const base = Math.floor(now / HOUR) * HOUR - 34 * HOUR;
  const at = (hours: number, ms = 0): Date => new Date(base + hours * HOUR + ms);
  const ALL = { from: at(0), to: at(30) };

  const db = () => client!.db(DATABASE);
  const totalsOf = (e: MongoDBEngine): MongoSpanTotals => (e as unknown as { spanTotals(): MongoSpanTotals }).spanTotals();
  const totals = () => totalsOf(engine);
  const state = () => db().collection('span_totals_state').findOne({});
  const marks = () => db().collection('span_totals_dirty').countDocuments();

  const span = (time: Date, extra: Partial<SpanRecord> = {}): SpanRecord => {
    const durationMs = extra.durationMs ?? (nextId * 37) % 3000;
    const id = nextId++;
    return {
      time, startTime: time, endTime: new Date(time.getTime() + durationMs), durationMs,
      spanId: `s${id}`, traceId: `t${id}`, projectId: P1, serviceName: ['api', 'worker'][id % 2], operationName: `op ${id % 3}`,
      kind: 'SERVER', statusCode: id % 5 === 0 ? 'ERROR' : 'OK', ...extra,
    };
  };
  /** The document ingestSpans writes, to put a span there without the bookkeeping. */
  const insertRaw = async (spans: SpanRecord[]): Promise<void> => {
    await db().collection('spans').insertMany(spans.map((s) => ({
      time: s.time, start_time: s.startTime, end_time: s.endTime, duration_ms: s.durationMs, span_id: s.spanId, trace_id: s.traceId,
      parent_span_id: null, project_id: s.projectId, service_name: s.serviceName, operation_name: s.operationName, kind: s.kind,
      status_code: s.statusCode, sample_weight: null,
    })));
    await reference.ingestSpans(spans);
  };
  const ingest = async (spans: SpanRecord[]): Promise<void> => {
    expect((await engine.ingestSpans(spans)).failed).toBe(0);
    await reference.ingestSpans(spans);
  };
  const refreshAll = async (): Promise<void> => {
    for (let i = 0; i < 50; i++) if (await engine.refreshSpanTotals()) return;
    throw new Error('never finished');
  };

  /** Counts per service and hour, and the total, as the reference has them. */
  const expectExact = async (range = ALL, projectId: string | string[] = [P1, P2]): Promise<void> => {
    const params = { projectId, ...range, groupBy: [{ field: 'service' as const }, { field: 'operation' as const }], bucketSeconds: 3600, limit: 50 };
    const shape = (r: Awaited<ReturnType<MongoDBEngine['aggregateSpans']>>) =>
      [r.totalGroups, r.groups.map((g) => [g.values, g.count, g.errorCount, g.stored, g.sumMs, g.series?.map((s) => [s.time.getTime(), s.count, s.stored])])];
    expect(shape(await engine.aggregateSpans(params))).toEqual(shape(await reference.aggregateSpans(params)));
  };
  const usedTotals = async (range = ALL, projectId: string | string[] = P1): Promise<boolean> => {
    reads = [];
    await engine.aggregateSpans({ projectId, ...range });
    return reads.some((r) => r.collection === 'span_totals');
  };

  beforeAll(async () => {
    const c = new MongoClient(`mongodb://${CONFIG.host}:${CONFIG.port}`, { serverSelectionTimeoutMS: 3000, monitorCommands: true });
    try {
      await c.connect();
      await c.db(DATABASE).dropDatabase();
    } catch (err) {
      await c.close().catch(() => undefined);
      if (isConformanceRequired()) throw err;
      console.warn('MongoDB not available at localhost:27017 - skipping span totals tests');
      return;
    }
    client = c;
    c.on('commandStarted', (e) => {
      if (e.commandName === 'aggregate') reads.push({ collection: String(e.command.aggregate), pipeline: e.command.pipeline as Document[] });
    });
    engine = new MongoDBEngine(CONFIG, { client: c });
    await engine.initialize();
    totals().settleMs = 0;
  }, 60_000);

  afterAll(async () => {
    await client?.db(DATABASE).dropDatabase().catch(() => undefined);
    await client?.close();
  });

  beforeEach(async ({ skip }) => {
    if (!client) skip();
    for (const name of ['spans', 'traces', 'span_totals', 'span_totals_state', 'span_totals_dirty']) await db().collection(name).deleteMany({});
    reference = new ReferenceEngine();
    const seeded: SpanRecord[] = [];
    for (let i = 0; i < 240; i++) seeded.push(span(at(0, i * 450_000 + 17), i % 4 === 0 ? { projectId: P2 } : {}));
    await ingest(seeded);
  });

  afterEach(() => {
    if (client) totals().settleMs = 0;
  });

  // --------------------------------------------------------------------------
  // Expressions
  // --------------------------------------------------------------------------

  it('the server computes the quantum and the bucket of core, around every power of two', async () => {
    const values = [-5, 0, 0.4, 1, 1.5, 63, 63.9, 64, 65, 99.5, 100, 100.5, 101, 60_000, 60_000.5, 60_001];
    for (let p = 5; p <= 45; p++) values.push(2 ** p - 1, 2 ** p, 2 ** p + 1, Math.floor(2 ** p * 1.37));
    const col = db().collection('quanta_check');
    await col.drop().catch(() => undefined);
    await col.insertMany(values.map((duration_ms) => ({ duration_ms })));
    const rows = await col.aggregate([{ $project: { d: '$duration_ms', q: durationQuantumExpr(), b: bucketIndexExpr() } }]).toArray();
    for (const r of rows) {
      expect([r.d, Number(r.q), r.b]).toEqual([r.d, durationQuantum(r.d), latencyBucketIndex(r.d)]);
    }
    expect(rows).toHaveLength(values.length);
    expect(LATENCY_HISTOGRAM_BOUNDS_MS).toHaveLength(16);
  });

  it('the server ranks quanta like quantilesOfQuanta', async () => {
    const col = db().collection('ranks_check');
    await col.drop().catch(() => undefined);
    const groups = Array.from({ length: 40 }, (_, g) =>
      Array.from({ length: 1 + ((g * 7) % 23) }, (_, i) => ({ q: durationQuantum(((g + 3) * (i + 1) * 7919) % (g % 2 ? 90 : 900_000)), n: 1 + ((g * i) % 11) })));
    // Split over several documents, with quanta repeated between them.
    await col.insertMany(groups.flatMap((q, g) => q.map((e) => ({ g, q: [e, { ...e, n: 2 }] }))));
    const rows = await col.aggregate(quantaPercentilesPipeline([], '$g')).toArray();
    expect(rows).toHaveLength(groups.length);
    for (const r of rows) {
      const quanta = groups[r._id].flatMap((e) => [[e.q, e.n], [e.q, 2]] as [number, number][]);
      expect(r.stored).toBe(quanta.reduce((sum, [, n]) => sum + n, 0));
      quantilesOfQuanta(quanta, [0.5, 0.95, 0.99])!.forEach((v, i) => expect(r.p[i]).toBeCloseTo(v, 6));
    }
  });

  // --------------------------------------------------------------------------
  // Which reads use them
  // --------------------------------------------------------------------------

  it('every long read takes the built hours from the totals and only the rest from the spans', async () => {
    await refreshAll();
    const range = { from: at(1, 600_000), to: at(28, 600_000) };
    const cases: [string, () => Promise<unknown>][] = [
      ['aggregateSpans', () => engine.aggregateSpans({ projectId: P1, ...range, groupBy: [{ field: 'service' }], bucketSeconds: 3600 })],
      ['by a percentile', () => engine.aggregateSpans({ projectId: P1, ...range, groupBy: [{ field: 'operation' }], orderBy: 'p95Ms' })],
      ['getSpanHeatmap', () => engine.getSpanHeatmap({ projectId: P1, ...range, bucketSeconds: 3600 })],
      ['getOperationStats', () => engine.getOperationStats({ projectId: P1, ...range })],
      ['getLatencyHistogram', () => engine.getLatencyHistogram({ projectId: P1, ...range })],
      ['getSpanTimeseries', () => engine.getSpanTimeseries({ projectIds: [P1], ...range, bucket: 'hour' })],
      ['getServiceHealthStats', () => engine.getServiceHealthStats(P1, range.from, range.to)],
    ];
    const edges = [
      { $gte: range.from, $lt: at(2) },
      { $gte: at(28), $lte: range.to },
    ];
    for (const [name, read] of cases) {
      reads = [];
      await read();
      expect(reads.length, name).toBeGreaterThan(0);
      for (const r of reads) {
        expect(r.collection, name).toBe('span_totals');
        expect(r.pipeline[0].$match, name).toMatchObject({ time: { $gte: at(2), $lt: at(28) } });
        const union = r.pipeline[1].$unionWith as { coll: string; pipeline: Document[] };
        expect(union.coll, name).toBe('spans');
        expect((union.pipeline[0].$match.$or as Document[]).map((m) => m.time), name).toEqual(edges);
      }
    }
  });

  it('short ranges, part-hour buckets, durations and attributes read the spans', async () => {
    await refreshAll();
    const cases: [string, () => Promise<unknown>][] = [
      ['6 hours', () => engine.aggregateSpans({ projectId: P1, from: at(2), to: at(8) })],
      ['30 minute buckets', () => engine.getSpanHeatmap({ projectId: P1, ...ALL, bucketSeconds: 1800 })],
      ['duration filter', () => engine.aggregateSpans({ projectId: P1, ...ALL, minDurationMs: 10 })],
      ['attribute dimension', () => engine.aggregateSpans({ projectId: P1, ...ALL, groupBy: [{ attribute: 'x' }] })],
      ['attribute filter', () => engine.getSpanTimeseries({ projectIds: [P1], ...ALL, bucket: 'hour', attributeFilters: [{ key: 'x', op: 'equals', value: '1', include_missing: false }] })],
      ['duration rank', () => engine.getSpanDurationRank({ projectId: P1, serviceName: 'api', operationName: 'op 0', ...ALL, durationMs: 5 })],
    ];
    for (const [name, read] of cases) {
      reads = [];
      await read();
      expect(reads.map((r) => r.collection), name).not.toContain('span_totals');
    }
  });

  it('spanTotals false reads the spans', async () => {
    await refreshAll();
    const off = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotals: false });
    reads = [];
    const result = await off.aggregateSpans({ projectId: P1, ...ALL });
    expect(reads.map((r) => r.collection)).toEqual(['spans']);
    expect(result.groups[0].stored).toBe(180);
  });

  it('broken totals are read around, not reported', async () => {
    await refreshAll();
    await db().collection('span_totals').updateMany({}, { $set: { q: 'x', w: 'y', time: at(5) } });
    await db().collection('span_totals').updateMany({}, [{ $set: { q: [{ q: 'x', n: 1 }] } }]);
    const result = await engine.aggregateSpans({ projectId: P1, ...ALL });
    expect(result.groups[0].stored).toBe(180);
    await db().collection('span_totals_state').updateMany({}, { $unset: { floor: '' } });
    expect(await usedTotals()).toBe(false);
  });

  // --------------------------------------------------------------------------
  // Building
  // --------------------------------------------------------------------------

  it('reads the totals of a built hour, not its spans', async () => {
    await refreshAll();
    // Behind the engine's back: the totals still have them.
    await db().collection('spans').deleteMany({ time: { $gte: at(5), $lt: at(6) } });
    await expectExact();
  });

  it('builds the history newest first, reads what is missing from the spans, and goes on after a crash', async () => {
    const t = totals() as unknown as { rebuild(owner: string, p: string | null, hour: number): Promise<boolean> };
    const rebuild = t.rebuild;
    const built: number[] = [];
    t.rebuild = async function (owner, p, hour) {
      if (built.length === 4) throw new Error('killed');
      built.push(hour);
      return rebuild.call(this, owner, p, hour);
    };
    await expect(engine.refreshSpanTotals()).rejects.toThrow('killed');
    t.rebuild = rebuild;
    expect(built).toEqual([29, 28, 27, 26].map((h) => at(h).getTime()));
    expect((await state())!.floor).toEqual(at(26));
    await expectExact();
    reads = [];
    await engine.aggregateSpans({ projectId: P1, ...ALL });
    expect(reads[0].pipeline[0].$match).toMatchObject({ time: { $gte: at(26), $lt: at(30) } });
    await refreshAll();
    expect((await state())!.floor!.getTime()).toBeLessThan(0);
    await expectExact();
    expect(await marks()).toBe(0);
  });

  it('a build that died half way leaves documents nobody reads, and the next one replaces them', async () => {
    await refreshAll();
    const hour = at(7);
    await db().collection('span_totals').insertOne({ project_id: P1, service_name: 'ghost', operation_name: 'x', kind: null, status_code: null, parent_span_id: null, time: hour, n: 5, w: 5, wd: 5, mw: 1, b: [], q: [], v: new ObjectId() });
    await db().collection('span_totals_dirty').insertOne({ p: null, from: hour, to: at(8), pending: true, at: new Date(Date.now() - PENDING_TIMEOUT_MS - 1000) });
    await expectExact();
    await refreshAll();
    expect(await marks()).toBe(0);
    expect(await db().collection('span_totals').countDocuments({ service_name: 'ghost' })).toBe(0);
    await expectExact();
  });

  it('an hour is built only once it is over for a while, then the watermark follows the clock', async () => {
    await totals().refresh(at(20, TOTALS_LAG_MS - 1).getTime());
    expect((await state())!.watermark).toEqual(at(19));
    await expectExact();
    await totals().refresh(at(22, TOTALS_LAG_MS).getTime());
    expect((await state())!.watermark).toEqual(at(22));
    await expectExact();
  });

  it('several processes refresh together without doubling anything', async () => {
    const others = [1, 2, 3].map(() => {
      const e = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true });
      totalsOf(e).settleMs = 0;
      return e;
    });
    await Promise.all(others.map((e) => e.refreshSpanTotals()));
    await refreshAll();
    await expectExact();
    const keys = await db().collection('span_totals').aggregate([
      { $group: { _id: { p: '$project_id', h: '$time', s: '$service_name', o: '$operation_name', k: '$kind', c: '$status_code', r: '$parent_span_id' }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
    ]).toArray();
    expect(keys).toEqual([]);
  });

  it('a refresher that lost its lease leaves its hour to be read from the spans and built again', async () => {
    await refreshAll();
    const rebuild = (totals() as unknown as { rebuild(owner: string, p: string | null, hour: number): Promise<boolean> }).rebuild.bind(totals());
    const renew = totals().ledger.renew.bind(totals().ledger);
    // Another refresher builds the hour after a delete, while the slow one is about to finish.
    totals().ledger.renew = async () => {
      totals().ledger.renew = renew;
      await db().collection('span_totals').insertOne({ project_id: P1, service_name: 'deleted', operation_name: 'x', kind: null, status_code: null, parent_span_id: null, time: at(9), n: 1, w: 1, wd: 1, mw: 1, b: [], q: [], v: new ObjectId() });
      return false;
    };
    expect(await rebuild('nobody', null, at(9).getTime())).toBe(false);
    expect(await marks()).toBe(1);
    await expectExact();
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('a large hour is grouped in slices that add up', async () => {
    const t = totals();
    const sliceSpans = t.sliceSpans;
    await ingest(Array.from({ length: 200 }, (_, i) => span(at(8, i * 17_900), { sampleWeight: 1 + (i % 3) })));
    t.sliceSpans = 30;
    try {
      reads = [];
      await refreshAll();
      const ofHour = reads.filter((r) => r.collection === 'spans' && r.pipeline[0].$match.time?.$gte >= at(8) && r.pipeline[0].$match.time.$gte < at(9));
      // One of them counts.
      expect(ofHour.length).toBeGreaterThan(6);
    } finally {
      t.sliceSpans = sliceSpans;
    }
    await expectExact();
    const docs = await db().collection('span_totals').find({ time: at(8), project_id: P1 }).toArray();
    expect(docs.reduce((sum, d) => sum + d.n, 0)).toBe(206);
    for (const d of docs) {
      expect(d.q.reduce((sum: number, e: { n: number }) => sum + e.n, 0)).toBe(d.n);
      expect(d.b.reduce((sum: number, e: { w: number }) => sum + e.w, 0)).toBe(d.w);
    }
  });

  // --------------------------------------------------------------------------
  // Late spans
  // --------------------------------------------------------------------------

  it('late spans count at once, in built and in empty hours, and are folded in by a refresh', async () => {
    await refreshAll();
    await ingest([span(at(3, 5)), span(at(4, 5)), span(at(12, 5), { projectId: P2 }), span(at(-200, 5)), span(at(3, 9), { serviceName: 'new one' })]);
    expect(await marks()).toBe(3);
    await expectExact();
    await expectExact({ from: at(-220), to: at(30) });
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact({ from: at(-220), to: at(30) });
    reads = [];
    await engine.aggregateSpans({ projectId: P1, ...ALL });
    expect(reads[0].pipeline[0].$match.time).toEqual({ $gte: at(0), $lt: at(30) });
  });

  it('an hour that keeps getting late spans waits before it is rebuilt', async () => {
    await refreshAll();
    totals().settleMs = 60_000;
    await ingest([span(at(3, 5))]);
    expect(await engine.refreshSpanTotals()).toBe(true);
    expect(await marks()).toBe(1);
    await expectExact();
    await db().collection('span_totals_dirty').updateMany({}, { $set: { at: new Date(Date.now() - 61_000) } });
    await ingest([span(at(3, 6))]);
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('a refresh while late spans are being written does not lose them', async () => {
    await refreshAll();
    const late = [span(at(6, 1)), span(at(6, 2))];
    const token = await totals().beforeInsert(late);
    await refreshAll();
    expect(await marks()).toBe(1);
    await insertRaw(late);
    await expectExact();
    await totals().release(token);
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('a writer that dies after its insert is caught when its mark times out', async () => {
    await refreshAll();
    const late = [span(at(6, 1))];
    await totals().beforeInsert(late);
    await insertRaw(late);
    await expectExact();
    await db().collection('span_totals_dirty').updateMany({}, { $set: { at: new Date(Date.now() - PENDING_TIMEOUT_MS - 1000) } });
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('an hour built while a batch for it is on its way stays marked', async () => {
    await totals().refresh(at(20, TOTALS_LAG_MS).getTime());
    const late = [span(at(20, 5))];
    const token = await totals().beforeInsert(late);
    await totals().refresh(at(21, TOTALS_LAG_MS).getTime());
    expect((await state())!.watermark).toEqual(at(21));
    await insertRaw(late);
    await totals().release(token);
    await expectExact();
    await totals().refresh(at(21, TOTALS_LAG_MS).getTime());
    await expectExact();
  });

  it('a real-time batch writes no mark', async () => {
    await refreshAll();
    await ingest([span(new Date()), span(new Date(Date.now() - 60_000))]);
    expect(await marks()).toBe(0);
  });

  it('an insert the server refuses in part releases its mark, one that fails as a whole keeps it', async () => {
    await refreshAll();
    const col = (engine as unknown as { spansCol(): { insertMany: unknown } }).spansCol;
    (engine as unknown as { spansCol: unknown }).spansCol = () => ({ insertMany: async () => { throw new Error('connection lost'); } });
    const result = await engine.ingestSpans([span(at(3))]);
    (engine as unknown as { spansCol: unknown }).spansCol = col;
    expect(result.failed).toBe(1);
    expect(await db().collection('span_totals_dirty').countDocuments({ pending: true })).toBe(1);
  });

  // --------------------------------------------------------------------------
  // Deletes
  // --------------------------------------------------------------------------

  const deleteBoth = async (params: Parameters<MongoDBEngine['deleteSpansByTimeRange']>[0]): Promise<void> => {
    await engine.deleteSpansByTimeRange(params);
    await reference.deleteSpansByTimeRange(params);
  };

  it('a retention cutoff inside an hour counts at once and after the refresh', async () => {
    await refreshAll();
    await deleteBoth({ projectId: P1, from: new Date(0), to: at(7, 1_700_000) });
    expect(await db().collection('span_totals').countDocuments({ project_id: P1, time: { $lt: at(7) } })).toBe(0);
    await expectExact();
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('a purge leaves no totals and no mark, and its neighbour is untouched', async () => {
    await refreshAll();
    await deleteBoth({ projectId: P2, from: new Date(0), to: new Date('2100-01-01T00:00:00Z') });
    expect(await db().collection('span_totals').countDocuments({ project_id: P2 })).toBe(0);
    await expectExact();
    expect(await usedTotals(ALL, P1)).toBe(true);
    await refreshAll();
    expect(await marks()).toBe(0);
    expect(await db().collection('span_totals').countDocuments({ project_id: P2 })).toBe(0);
    await expectExact();
  });

  it('a service delete keeps the other services', async () => {
    await refreshAll();
    await deleteBoth({ projectId: P1, serviceName: 'worker', from: at(4, 1000), to: at(11, 1000) });
    await expectExact();
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('dropOlderThan takes the totals of every project along', async () => {
    await refreshAll();
    const cutoff = at(9, 1_234_567);
    await engine.dropOlderThan(cutoff);
    for (const projectId of [P1, P2]) await reference.deleteSpansByTimeRange({ projectId, from: new Date(0), to: new Date(cutoff.getTime() - 1) });
    expect(await db().collection('span_totals').countDocuments({ time: { $lt: at(9) } })).toBe(0);
    await expectExact();
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('a rebuild that read the spans before a delete does not bring them back', async () => {
    await refreshAll();
    const original = totals().totals;
    await ingest([span(at(5, 1))]);
    // The delete runs whole between the grouping of the hour and the write of its totals.
    let raced = false;
    (totals() as unknown as { totals: () => unknown }).totals = () => {
      const col = original.call(totals());
      return new Proxy(col, {
        get(target, name) {
          const value = Reflect.get(target, name) as unknown;
          if (name !== 'insertMany' || raced) return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          return async (...args: Parameters<typeof target.insertMany>) => {
            raced = true;
            await deleteBoth({ projectId: P1, from: at(0), to: at(20) });
            return target.insertMany(...args);
          };
        },
      });
    };
    try {
      await engine.refreshSpanTotals();
    } finally {
      totals().totals = original;
    }
    expect(raced).toBe(true);
    await expectExact();
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
    expect(await db().collection('span_totals').countDocuments({ project_id: P1, time: { $lt: at(20) } })).toBe(0);
  });

  it('a delete that fails keeps its hours on the spans', async () => {
    await refreshAll();
    const spansCol = (totals() as unknown as { spans: unknown }).spans;
    const raw = db().collection('spans');
    // The client gives up, the server goes on.
    (totals() as unknown as { spans: unknown }).spans = () => ({
      find: raw.find.bind(raw),
      deleteMany: async (filter: Document) => {
        await raw.deleteMany(filter);
        throw new Error('timed out');
      },
    });
    await expect(engine.deleteSpansByTimeRange({ projectId: P1, from: at(2), to: at(6) })).rejects.toThrow('timed out');
    (totals() as unknown as { spans: unknown }).spans = spansCol;
    await reference.deleteSpansByTimeRange({ projectId: P1, from: at(2), to: at(6) });
    await refreshAll();
    expect(await marks()).toBe(1);
    await expectExact();
  });
});
