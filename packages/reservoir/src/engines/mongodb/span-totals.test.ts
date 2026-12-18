// ============================================================================
// MongoDB hourly span totals: what the shared suite cannot see
// ============================================================================
// The conformance suite (span-totals.ts) compares every read with the reference
// engine. MongoDB percentiles are always approximate, so it cannot tell whether
// a read used the totals: here the commands sent to the server say so. The rest
// covers the bookkeeping: history, crashes, writes and deletes in flight,
// several refreshers. Database `tot190_mongo_totals` (override with
// RESERVOIR_MG_TOTALS_DATABASE), dropped before and after.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MongoClient, ObjectId, type Document } from 'mongodb';
import { isConformanceRequired } from '../../conformance/index.js';
import { ReferenceEngine } from '../../conformance/reference-engine.js';
import { LATENCY_HISTOGRAM_BOUNDS_MS } from '../../core/constants.js';
import { durationQuantum, quantilesOfQuanta } from '../../core/duration-quantum.js';
import { latencyBucketIndex } from '../../core/aggregation-helpers.js';
import type { SpanRecord, StorageConfig } from '../../core/types.js';
import { MongoDBEngine } from './mongodb-engine.js';
import { encodeQuanta, QUANTA_LIMITS, QuantaSums, quantumAt, quantumIndex, TooManyQuantaError } from './quanta.js';
import { PENDING_TIMEOUT_MS, rangesOf } from './span-marks.js';
import { bucketIndexExpr, durationQuantumExpr } from './span-source.js';
import { TOTALS_LAG_MS, type MongoSpanTotals } from './span-totals.js';

const DATABASE = process.env.RESERVOIR_MG_TOTALS_DATABASE ?? 'tot190_mongo_totals';
const CONFIG: StorageConfig = { host: 'localhost', port: 27017, database: DATABASE, username: '', password: '' };
const HOUR = 3_600_000;
/**
 * Marks carry the time of the server as each process estimates it; the clock
 * of the test container drifts by tens of ms a second and is set back now and
 * then. Times the tests set are this far on the safe side.
 */
const CLOCK_MARGIN = 60_000;
/** Marks are due at once, whatever the clocks of the processes say. */
const NO_WAIT = -2 * CLOCK_MARGIN;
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
  const announce = (spans: SpanRecord[]) => totals().beforeInsert(spans);
  /** The writers of every mark entered this long ago, and the mark waits since then. */
  const ageMarks = async (ms: number): Promise<void> => {
    const at = new Date(Date.now() - ms);
    await db().collection('span_totals_dirty').updateMany({ 'w.0': { $exists: true } }, { $set: { 'w.$[].at': at } });
    await db().collection('span_totals_dirty').updateMany({}, { $set: { since: at } });
  };
  const ghost = (service: string, hour: Date): Document => ({
    project_id: P1, service_name: service, operation_name: 'x', kind: null, status_code: null, parent_span_id: null, time: hour,
    n: 5, w: 5, wd: 5, mw: 1, t: 0, b: [], q: encodeQuanta(new Map([[1, 5]])), v: new ObjectId(),
  });
  type Private = { rebuild(owner: string, p: string | null, hour: number): Promise<boolean> };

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
    engine = new MongoDBEngine(CONFIG, { client: c, spanTotalsMinSpans: 0 });
    await engine.initialize();
    totals().settleMs = NO_WAIT;
    totals().quietMs = NO_WAIT;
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
    if (client) {
      totals().settleMs = NO_WAIT;
      totals().quietMs = NO_WAIT;
    }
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

  it('stored quanta come back as they were, and add up to the percentiles of quantilesOfQuanta', async () => {
    let last = -1;
    for (let index = 0; index < 1_500; index++) {
      const quantum = quantumAt(index);
      expect(quantum).toBeGreaterThan(last);
      expect(durationQuantum(quantum)).toBe(quantum);
      expect(quantumIndex(quantum)).toBe(index);
      last = quantum;
    }
    const sums = new QuantaSums();
    const expected = new Map<number, [number, number][]>();
    for (let g = 0; g < 40; g++) {
      for (let doc = 0; doc < 3; doc++) {
        const counts = new Map<number, number>();
        for (let i = 0; i < 1 + ((g * 7) % 23); i++) {
          const q = durationQuantum(((g + 3) * (i + 1) * 7919 * (doc + 1)) % (g % 2 ? 90 : 900_000));
          const n = 1 + (g * i * 37) % 70_000;
          counts.set(quantumIndex(q), (counts.get(quantumIndex(q)) ?? 0) + n);
          expected.set(g, [...(expected.get(g) ?? []), [q, n]]);
        }
        sums.addEncoded({ g }, encodeQuanta(counts));
      }
      sums.addSpans({ g }, 100.5, 3);
      expected.get(g)!.push([100, 3]);
    }
    const rows = await sums.percentiles([0.5, 0.95, 0.99]);
    expect(rows).toHaveLength(40);
    for (const r of rows) {
      const quanta = expected.get((r._id as { g: number }).g)!;
      expect(r.stored).toBe(quanta.reduce((sum, [, n]) => sum + n, 0));
      expect(r.p).toEqual(quantilesOfQuanta(quanta, [0.5, 0.95, 0.99]));
    }
    expect(() => new QuantaSums().addEncoded(null, Buffer.from([1, 200]))).toThrow('Truncated');
  });

  it('a read with more groups than fit in memory goes to the spans', async () => {
    const sums = new QuantaSums();
    expect(() => {
      for (let i = 0; i < 400_000; i++) sums.addSpans(i, 1, 1);
    }).toThrow(TooManyQuantaError);
    await refreshAll();
    const add = vi.spyOn(QuantaSums.prototype, 'addEncoded').mockImplementation(() => {
      throw new TooManyQuantaError();
    });
    try {
      await expectExact();
    } finally {
      add.mockRestore();
    }
  }, 30_000);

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
      const count = (collection: string) => reads.filter((r) => r.collection === collection).length;
      expect(count('span_totals'), name).toBeGreaterThan(0);
      expect(count('spans'), name).toBeLessThan(count('span_totals'));
      for (const r of reads) {
        const union = r.pipeline.find((s) => s.$unionWith)?.$unionWith as { coll: string; pipeline: Document[] } | undefined;
        // Percentiles read the two collections side by side.
        const ofSpans = r.collection === 'spans' ? r.pipeline : union?.pipeline;
        if (r.collection === 'span_totals') expect(r.pipeline[0].$match, name).toMatchObject({ time: { $gte: at(2), $lt: at(28) } });
        if (ofSpans) expect((ofSpans[0].$match.$or as Document[]).map((m) => m.time), name).toEqual(edges);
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

  it('the totals are read only when they save work: enough spans, and enough of them per document', async () => {
    // One hour apart from the seed: 30 spans a minute of few operations, then as many of an operation each.
    const dense = Array.from({ length: 1_200 }, (_, i) => span(at(10, i * 2_000), { projectId: 'dense', operationName: `op ${i % 4}` }));
    const thin = Array.from({ length: 1_200 }, (_, i) => span(at(10, i * 2_000), { projectId: 'thin', operationName: `op ${i}` }));
    await ingest([...dense, ...thin]);
    await refreshAll();
    const reader = (spanTotalsMinSpans?: number) => new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans });
    const used = async (e: MongoDBEngine, projectId: string, from = at(9)): Promise<boolean> => {
      reads = [];
      const r = await e.aggregateSpans({ projectId, from, to: at(16) });
      expect(r.groups[0].stored).toBe(1_200);
      return reads.some((x) => x.collection === 'span_totals' && x.pipeline.some((s) => s.$group?.count));
    };
    expect(await used(reader(1_000), 'dense')).toBe(true);
    expect(await used(reader(1_000), 'thin')).toBe(false);
    expect(await used(reader(), 'dense')).toBe(false);
    expect(await used(reader(0), 'thin')).toBe(true);
    // Half of the range not built: the spans alone are faster.
    await db().collection('span_totals_state').updateMany({}, { $set: { floor: at(10) } });
    expect(await used(reader(1_000), 'dense', at(9, 30 * 60_000))).toBe(true);
    expect(await used(reader(1_000), 'dense', at(4))).toBe(false);
    // A sixth of the range raw (1.2 of 7.2 hours) is already too much.
    expect(await used(reader(1_000), 'dense', at(8, 48 * 60_000))).toBe(false);
    expect(await used(reader(0), 'dense', at(4))).toBe(true);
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
    await db().collection('span_totals').updateMany({}, { $set: { q: Buffer.from([200]) } });
    const result = await engine.aggregateSpans({ projectId: P1, ...ALL });
    expect(result.groups[0].stored).toBe(180);
    await db().collection('span_totals_state').updateMany({}, { $unset: { floor: '' } });
    expect(await usedTotals()).toBe(false);
  });

  // --------------------------------------------------------------------------
  // Building
  // --------------------------------------------------------------------------

  it('purgeProject removes the spans, the trace summaries and the totals of the project, of any time, and only those', async () => {
    await refreshAll();
    // After the build: the history of the totals does not go back to year 1.
    await ingest([span(new Date('0001-01-01T00:00:00Z')), span(new Date('1960-06-01T00:00:00Z'))]);
    const count = (name: string, p: string) => db().collection(name).countDocuments({ project_id: p });
    expect(await count('span_totals', P1)).toBeGreaterThan(0);
    const otherSpans = await count('spans', P2);
    const otherTotals = await count('span_totals', P2);

    await engine.purgeProject(P1);

    expect([await count('spans', P1), await count('traces', P1), await count('span_totals', P1)]).toEqual([0, 0, 0]);
    expect([await count('spans', P2), await count('span_totals', P2)]).toEqual([otherSpans, otherTotals]);
    await refreshAll();
    expect(await count('span_totals', P1)).toBe(0);
  });

  it('reads the totals of a built hour, not its spans', async () => {
    await refreshAll();
    // Behind the engine's back: the totals still have them.
    await db().collection('spans').deleteMany({ time: { $gte: at(5), $lt: at(6) } });
    await expectExact();
  });

  it('builds the history newest first, reads what is missing from the spans, and goes on after a crash', async () => {
    const t = totals() as unknown as Private;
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
    await db().collection('span_totals').insertOne(ghost('ghost', hour));
    await totals().marks.enter([{ p: null, from: hour, to: at(8) }], true);
    await expectExact();
    await refreshAll();
    expect(await marks()).toBe(1);
    await ageMarks(PENDING_TIMEOUT_MS + CLOCK_MARGIN);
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
      const e = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans: 0 });
      totalsOf(e).settleMs = NO_WAIT;
      totalsOf(e).quietMs = NO_WAIT;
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
    const rebuild = (totals() as unknown as Private).rebuild.bind(totals());
    const renew = totals().ledger.renew.bind(totals().ledger);
    // Another refresher builds the hour after a delete, while the slow one is about to finish.
    totals().ledger.renew = async () => {
      totals().ledger.renew = renew;
      await db().collection('span_totals').insertOne(ghost('deleted', at(9)));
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
      const sums = new QuantaSums();
      sums.addEncoded(null, d.q.buffer);
      expect((await sums.percentiles([0.5]))[0].stored).toBe(d.n);
      expect(d.t).toBeGreaterThan(0);
      expect(d.b.reduce((sum: number, e: { w: number }) => sum + e.w, 0)).toBe(d.w);
    }
  });

  // --------------------------------------------------------------------------
  // Late spans
  // --------------------------------------------------------------------------

  it('late spans count at once, in built and in empty hours, and are folded in by a refresh', async () => {
    await refreshAll();
    await ingest([span(at(3, 5)), span(at(4, 5)), span(at(12, 5), { projectId: P2 }), span(at(-200, 5)), span(at(3, 9), { serviceName: 'new one' })]);
    expect(await marks()).toBe(4);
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
    await ageMarks(60_000 + CLOCK_MARGIN);
    await ingest([span(at(3, 6))]);
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('a refresh while late spans are being written does not lose them', async () => {
    await refreshAll();
    const late = [span(at(6, 1)), span(at(6, 2))];
    const token = await announce(late);
    await refreshAll();
    expect(await marks()).toBe(1);
    await insertRaw(late);
    await expectExact();
    await totals().landed(token);
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('a writer that dies after its insert is caught when its mark times out', async () => {
    await refreshAll();
    const late = [span(at(6, 1))];
    await announce(late);
    await insertRaw(late);
    await expectExact();
    await ageMarks(PENDING_TIMEOUT_MS + CLOCK_MARGIN);
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('an hour built while a batch for it is on its way stays marked', async () => {
    await totals().refresh(at(20, TOTALS_LAG_MS).getTime());
    const late = [span(at(20, 5))];
    const token = await announce(late);
    await totals().refresh(at(21, TOTALS_LAG_MS).getTime());
    expect((await state())!.watermark).toEqual(at(21));
    await insertRaw(late);
    await totals().landed(token);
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
    expect(await db().collection('span_totals_dirty').countDocuments({ 'w.0': { $exists: true } })).toBe(1);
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

  // --------------------------------------------------------------------------
  // Findings of the review
  // --------------------------------------------------------------------------

  /** Deletes as a version without totals does. */
  const deleteRaw = async (filter: Document, projectId: string, range: { from: Date; to: Date }): Promise<void> => {
    await db().collection('spans').deleteMany(filter);
    await reference.deleteSpansByTimeRange({ projectId, ...range });
  };
  const EVER = { from: new Date(0), to: new Date('2100-01-01T00:00:00Z') };

  it('C1 an older version that ran in between is noticed at the next start, and everything is built again', async () => {
    await refreshAll();
    await insertRaw([span(at(3, 5)), span(at(17, 5))]);
    await deleteRaw({ project_id: P2 }, P2, EVER);
    // What 1.8 leaves at every start.
    await db().collection('spans').createIndex({ project_id: 1, time: -1 }, { name: 'idx_span_time' });
    const next = new MongoDBEngine(CONFIG, { client: client!, spanTotalsMinSpans: 0 });
    await next.initialize();
    expect((await state())?.watermark).toBeUndefined();
    expect(await db().collection('span_totals').countDocuments()).toBe(0);
    await expectExact();
    await refreshAll();
    await expectExact();
    expect(await usedTotals()).toBe(true);
    // A normal start keeps them.
    await new MongoDBEngine(CONFIG, { client: client!, spanTotalsMinSpans: 0 }).initialize();
    expect(await usedTotals()).toBe(true);
  });

  /** Runs the self check as often as it takes to see every hour. */
  const checkAll = async (): Promise<void> => {
    for (let i = 0; i < 40; i++) {
      await db().collection('span_totals_state').updateMany({}, { $unset: { checkedAt: '' } });
      await refreshAll();
    }
  };

  it('C1 the self check finds writes and deletes without a mark, replaced spans, and projects that are gone', async () => {
    await refreshAll();
    await insertRaw([span(at(3, 5)), span(at(25, 5))]);
    await deleteRaw({ project_id: P2 }, P2, EVER);
    // As many spans as before in this hour, but others.
    const hour = { from: at(12), to: at(13, -1) };
    const before = await db().collection('spans').countDocuments({ project_id: P1, time: { $gte: hour.from, $lte: hour.to } });
    await deleteRaw({ project_id: P1, time: { $gte: hour.from, $lte: hour.to } }, P1, hour);
    await insertRaw(Array.from({ length: before }, (_, i) => span(at(12, 1 + i))));
    await checkAll();
    await expectExact();
    expect(await db().collection('span_totals').countDocuments({ project_id: P2 })).toBe(0);
    expect(await marks()).toBe(0);
    expect(await usedTotals()).toBe(true);
  }, 60_000);

  it('C1 the self check looks at the last day more often than at the history, and at nothing twice a minute', async () => {
    await refreshAll();
    const checkHour = vi.spyOn(totals() as unknown as { checkHour(projects: string[], hour: number): Promise<void> }, 'checkHour');
    await engine.refreshSpanTotals();
    expect(checkHour).not.toHaveBeenCalled();
    for (let i = 0; i < 24; i++) {
      await db().collection('span_totals_state').updateMany({}, { $unset: { checkedAt: '' } });
      await engine.refreshSpanTotals();
    }
    const hours = checkHour.mock.calls.map(([, hour]) => hour);
    checkHour.mockRestore();
    const watermark = (await state())!.watermark!.getTime();
    for (let h = 1; h <= 24; h++) expect(hours).toContain(watermark - h * HOUR);
    expect(hours.length).toBe(48);
  });

  it('I1 the old time index goes only after the server confirmed the new one', async () => {
    const spans = db().collection('spans');
    await spans.dropIndex('idx_span_time_id');
    await spans.createIndex({ project_id: 1, time: -1 }, { name: 'idx_span_time' });
    const names = async () => (await spans.indexes()).map((i) => i.name);
    const e = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans: 0 });
    const inner = e as unknown as { spansCol(): unknown; swapTimeIndex(): Promise<void>; timeIndexReady: boolean };
    const spansCol = inner.spansCol.bind(e);
    // The client gives up, the server goes on: the index is listed while it is being built.
    inner.spansCol = () => new Proxy(spans, {
      get(target, name) {
        if (name === 'createIndex') return async (...args: Parameters<typeof spans.createIndex>) => {
          await target.createIndex(...args);
          throw new Error('connection timed out');
        };
        const value = Reflect.get(target, name) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    await expect(inner.swapTimeIndex()).rejects.toThrow('timed out');
    expect(await names()).toEqual(expect.arrayContaining(['idx_span_time', 'idx_span_time_id']));
    expect((await e.querySpans({ projectId: P1, ...ALL, limit: 5 })).spans).toHaveLength(5);
    // The next refresh asks again, and this time gets its answer.
    inner.spansCol = spansCol;
    await e.refreshSpanTotals();
    await expect.poll(() => inner.timeIndexReady).toBe(true);
    expect(await names()).not.toContain('idx_span_time');
  });

  it('I2 a refresher that stalls after taking the lease does not drop marks placed meanwhile', async () => {
    await totals().refresh(at(10, TOTALS_LAG_MS).getTime());
    const other = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans: 0 });
    totalsOf(other).settleMs = NO_WAIT;
    totalsOf(other).quietMs = NO_WAIT;
    const slow = totals();
    const acquire = slow.ledger.acquire.bind(slow.ledger);
    slow.ledger.acquire = async (now) => {
      slow.ledger.acquire = acquire;
      const lease = await acquire(now);
      // Stalled for longer than its lease: another one builds on, then a late span arrives in an hour it built.
      await db().collection('span_totals_state').updateMany({}, { $set: { lockUntil: new Date(0) } });
      await totalsOf(other).refresh(at(20, TOTALS_LAG_MS).getTime());
      await ingest([span(at(15, 5))]);
      return lease;
    };
    await slow.refresh(at(10, TOTALS_LAG_MS).getTime());
    expect(await marks()).toBe(1);
    await expectExact();
    await totalsOf(other).refresh(at(20, TOTALS_LAG_MS).getTime());
    expect(await marks()).toBe(0);
    await expectExact();
  });

  /** The marks collection refuses every write while `run` runs. */
  const withoutMarks = async (run: () => Promise<void>): Promise<void> => {
    await db().command({ collMod: 'span_totals_dirty', validator: { never: true }, validationLevel: 'strict' });
    try {
      await run();
    } finally {
      await db().command({ collMod: 'span_totals_dirty', validator: {} });
    }
  };

  it('I3 spans are stored when their hours cannot be marked, read right at once, and marked as soon as it works', async () => {
    await refreshAll();
    await withoutMarks(async () => {
      await ingest([span(new Date()), span(at(4, 5))]);
      expect(await marks()).toBe(0);
      await expectExact();
    });
    await engine.refreshSpanTotals();
    await refreshAll();
    await expectExact();
    // Any other process reads them from the totals now.
    const other = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans: 0 });
    expect((await other.aggregateSpans({ projectId: P1, ...ALL })).groups[0].stored).toBe(181);
    expect(await marks()).toBe(0);
  });

  it('I3 switched off, writes and deletes touch nothing of the totals, and switching on starts from nothing', async () => {
    await refreshAll();
    const off = new MongoDBEngine(CONFIG, { client: client!, spanTotals: false });
    await off.initialize();
    expect((await state())?.watermark).toBeUndefined();
    const unmarked = [span(at(3, 5))];
    expect((await off.ingestSpans(unmarked)).failed).toBe(0);
    await reference.ingestSpans(unmarked);
    expect(await marks()).toBe(0);
    await withoutMarks(async () => {
      const late = [span(at(4, 5)), span(at(5, 5))];
      expect((await off.ingestSpans(late)).failed).toBe(0);
      await reference.ingestSpans(late);
      await off.deleteSpansByTimeRange({ projectId: P1, from: at(7), to: at(8) });
      await reference.deleteSpansByTimeRange({ projectId: P1, from: at(7), to: at(8) });
      expect(await off.refreshSpanTotals()).toBe(true);
    });
    expect(await db().collection('span_totals').countDocuments()).toBe(0);
    await expectExact();
    await refreshAll();
    await expectExact();
    expect(await usedTotals()).toBe(true);
  });

  it('I4 the lease and the mark are renewed between the slices of an hour, and a lost lease ends the work', async () => {
    await ingest(Array.from({ length: 100 }, (_, i) => span(at(8, i * 35_000))));
    const t = totals();
    const sliceSpans = t.sliceSpans;
    t.sliceSpans = 20;
    const renew = vi.spyOn(t.ledger, 'renew');
    const touch = vi.spyOn(t.marks, 'touch');
    try {
      await refreshAll();
      expect(renew.mock.calls.length).toBeGreaterThan(30 * 2 + 4);
      expect(touch.mock.calls.length).toBeGreaterThan(30 * 2 + 4);
      await expectExact();
      renew.mockClear();
      renew.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await (t as unknown as Private).rebuild('nobody', null, at(8).getTime())).toBe(false);
      expect(renew).toHaveBeenCalledTimes(2);
    } finally {
      t.sliceSpans = sliceSpans;
      renew.mockRestore();
      touch.mockRestore();
    }
    await expectExact();
  });

  it('I4 a slice that runs out of time is cut and grouped again, and counts once', async () => {
    const t = totals() as unknown as { spans: () => object };
    const spans = t.spans;
    let timeouts = 2;
    t.spans = () => new Proxy(spans(), {
      get(target, name) {
        const value = Reflect.get(target, name) as unknown;
        if (name === 'aggregate' && timeouts > 0) {
          timeouts--;
          return () => ({ toArray: () => Promise.reject(Object.assign(new Error('operation exceeded time limit'), { code: 50 })) });
        }
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    try {
      await refreshAll();
    } finally {
      t.spans = spans;
    }
    expect(timeouts).toBe(0);
    await expectExact();
  });

  it('I5 what is recent goes by the clock of the server, not by that of the writer', async () => {
    await refreshAll();
    const behind = 8 * 60_000;
    const real = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => real() - behind);
    try {
      const e = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans: 0 });
      // Four minutes old for the writer, twelve for the server.
      const late = [span(new Date(real() - behind - 4 * 60_000))];
      await e.ingestSpans(late);
      await reference.ingestSpans(late);
      const mark = await db().collection('span_totals_dirty').findOne({});
      expect(mark).not.toBeNull();
      expect(Math.abs(mark!.since.getTime() - real())).toBeLessThan(5_000);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('I5 a clock that jumps is compared with the server again', async () => {
    const serverNow = vi.spyOn(totals().ledger, 'serverNow');
    const real = Date.now;
    try {
      await totals().clock.now();
      serverNow.mockClear();
      await totals().clock.now();
      expect(serverNow).not.toHaveBeenCalled();
      vi.spyOn(Date, 'now').mockImplementation(() => real() + 60_000);
      expect(Math.abs((await totals().clock.now()) - real())).toBeLessThan(5_000);
      expect(serverNow).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
    // Back in step for the tests after this one.
    await totals().clock.now();
  });

  it('I6 however many late batches, one mark per project and hour, or day', async () => {
    await refreshAll();
    for (let i = 0; i < 30; i++) await ingest([span(at(3, i)), span(at(4, i))]);
    expect(await marks()).toBe(2);
    const many = rangesOf(Array.from({ length: 2_000 }, (_, i) => ({ projectId: P1, time: at(0).getTime() - i * HOUR })));
    expect(many.length).toBeLessThanOrEqual(85);
    for (const r of many) expect(r.to.getTime() - r.from.getTime()).toBe(24 * HOUR);
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('I6 young marks do not hide one that waited long enough', async () => {
    await refreshAll();
    totals().settleMs = 60_000;
    await ingest([span(at(2, 5))]);
    await ageMarks(60_000 + CLOCK_MARGIN);
    const old = await db().collection('span_totals_dirty').findOne({});
    await db().collection('span_totals_dirty').insertMany(Array.from({ length: 5_200 }, (_, i) => ({
      _id: `young ${i}` as never, p: `other ${i}`, from: at(29), to: at(30), w: [], rev: new ObjectId(), since: new Date(), changed: new Date(),
    })));
    expect(await engine.refreshSpanTotals()).toBe(true);
    expect(await db().collection('span_totals_dirty').countDocuments({ _id: old!._id })).toBe(0);
    await expectExact();
  });

  it('a mark entered again while its hour is rebuilt stays', async () => {
    await refreshAll();
    await ingest([span(at(3, 5))]);
    const t = totals() as unknown as Private;
    const rebuild = t.rebuild;
    t.rebuild = async function (owner, p, hour) {
      t.rebuild = rebuild;
      const ok = await rebuild.call(this, owner, p, hour);
      await ingest([span(at(3, 6))]);
      return ok;
    };
    await engine.refreshSpanTotals();
    t.rebuild = rebuild;
    expect(await marks()).toBe(1);
    await expectExact();
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('M1 a rebuild that wakes up after its mark timed out marks its hour again', async () => {
    await refreshAll();
    const t = totals();
    const renew = t.ledger.renew.bind(t.ledger);
    const other = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans: 0 });
    totalsOf(other).settleMs = NO_WAIT;
    totalsOf(other).quietMs = NO_WAIT;
    const insertMany = t.totals;
    let frozen = false;
    // Frozen after its last lease check, before the write: meanwhile spans are deleted and the hour is built by another.
    t.totals = () => new Proxy(insertMany.call(t), {
      get(target, name) {
        const value = Reflect.get(target, name) as unknown;
        if (name !== 'insertMany' || frozen) return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        return async (...args: Parameters<typeof target.insertMany>) => {
          frozen = true;
          await deleteBoth({ projectId: P1, from: at(6), to: at(7) });
          await ageMarks(PENDING_TIMEOUT_MS + CLOCK_MARGIN);
          await totalsOf(other).refresh();
          expect(await marks()).toBe(0);
          return target.insertMany(...args);
        };
      },
    });
    // The lease holds until the freeze; after it, it is lost.
    t.ledger.renew = async () => !frozen;
    try {
      expect(await (t as unknown as Private).rebuild('frozen', P1, at(6).getTime())).toBe(false);
    } finally {
      t.totals = insertMany;
      t.ledger.renew = renew;
    }
    expect(frozen).toBe(true);
    expect(await marks()).toBe(1);
    await expectExact();
    await refreshAll();
    expect(await marks()).toBe(0);
    await expectExact();
  });

  it('M2 slow marked hours do not hold back the clock', async () => {
    await totals().refresh(at(20, TOTALS_LAG_MS).getTime());
    await ingest([span(at(3, 5))]);
    const t = totals() as unknown as { rebuildMarked(): Promise<boolean> };
    const rebuildMarked = t.rebuildMarked;
    // The marks take the whole run.
    t.rebuildMarked = async () => {
      vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 60_000);
      return false;
    };
    try {
      await totals().refresh(at(25, TOTALS_LAG_MS).getTime());
      vi.restoreAllMocks();
      await totals().refresh(at(25, TOTALS_LAG_MS).getTime());
    } finally {
      vi.restoreAllMocks();
      t.rebuildMarked = rebuildMarked;
    }
    expect((await state())!.watermark).toEqual(at(22));
    await expectExact();
  });

  it('M3 spans of the same millisecond come by span id ascending in both directions, whatever the pages cut', async () => {
    const spans = [...'hbfdagce'].map((spanId, i) => span(at(31, i < 5 ? 0 : 1), { spanId, ...(i % 3 === 0 ? { projectId: P2 } : {}) }));
    spans.push(span(at(30, 59), { spanId: 'x' }), span(at(32), { spanId: 'b2' }));
    await ingest(spans);
    const range = { from: at(30, 1), to: at(33) };
    for (const projectId of [P1, [P1, P2]]) {
      for (const sortOrder of ['asc', 'desc'] as const) {
        for (const limit of [1, 2, 3, 4, 20]) {
          for (let offset = 0; offset < 11; offset++) {
            const p = { projectId, ...range, sortBy: 'start_time' as const, sortOrder, limit, offset };
            const [got, want] = [await engine.querySpans(p), await reference.querySpans(p)];
            expect(got.spans.map((s) => s.spanId), JSON.stringify(p)).toEqual(want.spans.map((s) => s.spanId));
          }
        }
      }
    }
  }, 30_000);

  it('M4 a server before 5.0 is left alone', async () => {
    const old = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans: 0 });
    (old as unknown as { serverMajor: number }).serverMajor = 4;
    expect(await old.refreshSpanTotals()).toBe(true);
    expect(await state()).toBeNull();
  });

  it('M6 a purge takes spans from before 1970 along', async () => {
    await ingest([span(new Date(Date.UTC(1969, 5, 1)), { projectId: P2, serviceName: 'old name' })]);
    await refreshAll();
    await engine.deleteSpansByTimeRange({ projectId: P2, ...EVER });
    expect(await db().collection('spans').countDocuments({ project_id: P2 })).toBe(0);
    expect(await db().collection('span_totals').countDocuments({ project_id: P2 })).toBe(0);
  });

  // --------------------------------------------------------------------------
  // Findings of the second review
  // --------------------------------------------------------------------------

  it('N1 a mark made again after it was cleared is not the one a slow refresher read', async () => {
    await refreshAll();
    await ingest([span(at(3, 5))]);
    const [read] = await totals().marks.due(new Date(Date.now() + 60_000), new Date(Date.now() + 60_000), new Date(0), 10);
    // Another refresher cleared it, and a late batch made it again: entered and left once, like the one read.
    await totals().marks.col().deleteOne({ _id: read._id });
    await ingest([span(at(3, 6))]);
    await totals().marks.clear(read, new Date());
    expect(await marks()).toBe(1);
    await expectExact();
  });

  it('N2 hours the self check finds wait like any other mark, and a half rebuilt mark keeps all its hours raw', async () => {
    await refreshAll();
    await insertRaw([span(at(3, 5))]);
    totals().settleMs = 60_000;
    await checkAll();
    const mark = await db().collection('span_totals_dirty').findOne({});
    expect(mark).not.toBeNull();
    expect(mark!.since.getTime()).toBeGreaterThan(Date.now() - 60_000);
    await expectExact();
    totals().settleMs = NO_WAIT;
    await refreshAll();
    await expectExact();
    // A mark half processed by a refresher that ran out of time.
    await ingest([span(at(8, 5))]);
    const [late] = await totals().marks.due(new Date(Date.now() + 60_000), new Date(Date.now() + 60_000), new Date(0), 10);
    await totals().marks.progress(late, at(8, 30 * 60_000));
    expect(await totals().marks.touching([P1], at(0), at(30))).toEqual([{ p: P1, from: at(8), to: at(9) }]);
  });

  it('N3 a reset holds the lease until the totals are gone, so no refresher builds in between', async () => {
    await refreshAll();
    const other = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans: 0 });
    totalsOf(other).settleMs = NO_WAIT;
    const t = totals();
    const drop = t.totals;
    let ran: boolean | null = null;
    t.totals = () => {
      const col = drop.call(t);
      return new Proxy(col, {
        get(target, name) {
          const value = Reflect.get(target, name) as unknown;
          if (name !== 'drop') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          return async () => {
            // Another worker's refresh between the takeover and the drop.
            ran = await totalsOf(other).refresh();
            return target.drop();
          };
        },
      });
    };
    try {
      await t.reset();
    } finally {
      t.totals = drop;
    }
    expect(ran).toBe(true);
    expect((await state())?.watermark).toBeUndefined();
    expect((await state())?.lockUntil?.getTime()).toBeLessThan(Date.now());
    await expectExact();
    await refreshAll();
    await expectExact();
    expect(await usedTotals()).toBe(true);
  });

  it('N4 the self check goes on past an hour it cannot check', async () => {
    await refreshAll();
    await insertRaw([span(at(3, 5))]);
    const watermark = (await state())!.watermark!.getTime();
    // The newest hour of the history always fails.
    const proto = totals() as unknown as { checkHour(projects: string[], hour: number): Promise<void> };
    const checkHour = proto.checkHour.bind(totals());
    const seen: number[] = [];
    proto.checkHour = async (projects, hour) => {
      seen.push(hour);
      if (hour === watermark - HOUR) throw new Error('too large');
      return checkHour(projects, hour);
    };
    try {
      await checkAll();
    } finally {
      delete (proto as { checkHour?: unknown }).checkHour;
    }
    expect(seen).toContain(at(3).getTime());
    await refreshAll();
    await expectExact();
  }, 60_000);

  it('N5 percentiles let other work run, and a read with too many counters goes to the spans', async () => {
    const sums = new QuantaSums();
    for (let g = 0; g < 10_000; g++) sums.addSpans(g, g % 500, 1);
    let ran = false;
    setImmediate(() => {
      ran = true;
    });
    const rows = sums.percentiles([0.5]);
    expect(ran).toBe(false);
    expect(await rows).toHaveLength(10_000);
    expect(ran).toBe(true);
    // 400,000 groups of 32 counters each are over the limit.
    const many = new QuantaSums();
    expect(() => {
      for (let g = 0; g < 400_000; g++) many.addSpans(g, 1, 1);
    }).toThrow(TooManyQuantaError);
  });

  it('N6 an hour that keeps getting late spans is rebuilt when it is quiet, or when it waited too long', async () => {
    await refreshAll();
    totals().quietMs = 5 * 60_000;
    const rebuild = vi.spyOn(totals() as unknown as Private, 'rebuild');
    try {
      for (let i = 0; i < 3; i++) {
        await ingest([span(at(3, 10 + i))]);
        await engine.refreshSpanTotals();
      }
      expect(rebuild).not.toHaveBeenCalled();
      expect(await marks()).toBe(1);
      await expectExact();
      // Quiet for long enough.
      await db().collection('span_totals_dirty').updateMany({}, { $set: { changed: new Date(Date.now() - 6 * 60_000) } });
      await engine.refreshSpanTotals();
      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(await marks()).toBe(0);
      // Never quiet, but waiting for more than half an hour.
      await ingest([span(at(4, 5))]);
      await db().collection('span_totals_dirty').updateMany({}, { $set: { since: new Date(Date.now() - 31 * 60_000) } });
      await engine.refreshSpanTotals();
      expect(rebuild).toHaveBeenCalledTimes(2);
    } finally {
      rebuild.mockRestore();
    }
    await expectExact();
  });

  // --------------------------------------------------------------------------
  // Follow-ups of the third review
  // --------------------------------------------------------------------------

  /** An engine that applies the rule of SPAN_TOTALS_MIN_SPANS, with a limit these few spans reach. */
  const ruled = (spanTotalsMinSpans = 100) => {
    const e = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans });
    totalsOf(e).settleMs = NO_WAIT;
    return e;
  };

  it('F1 one decision for the reads of one page, kept for a minute', async () => {
    await refreshAll();
    const e = ruled();
    const decide = vi.spyOn(totalsOf(e), 'worthReading');
    const page = { projectId: P1, ...ALL };
    await e.aggregateSpans({ ...page, groupBy: [{ field: 'service' }] });
    await e.getSpanHeatmap({ ...page, bucketSeconds: 3600 });
    await e.getOperationStats(page);
    expect(decide).toHaveBeenCalledTimes(1);
    await e.aggregateSpans({ projectId: P2, ...ALL });
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it('F2 the decision runs under a time limit and the comment of the request, and many projects are judged by the totals', async () => {
    await refreshAll();
    const decisions: Document[] = [];
    const listen = (event: { commandName: string; command: Document }) => {
      if (['find', 'count', 'aggregate'].includes(event.commandName) && JSON.stringify(event.command).includes('"$in"')) decisions.push(event.command);
    };
    client!.on('commandStarted', listen);
    try {
      await ruled().aggregateSpans({ projectId: P1, ...ALL });
      // A sample of the spans, then a limited count of the totals.
      const few = decisions.filter((c) => c.find === 'spans' || (c.aggregate === 'span_totals' && JSON.stringify(c.pipeline).includes('$limit')));
      expect(few.map((c) => c.find ?? c.aggregate)).toEqual(['spans', 'span_totals']);
      // Its own limit, far below the 30 s of the read it decides for.
      for (const c of few) expect(c.maxTimeMS).toBeLessThanOrEqual(2_000);
      decisions.length = 0;
      const many = [P1, ...Array.from({ length: 60 }, (_, i) => `nobody ${i}`)];
      reads = [];
      await ruled().aggregateSpans({ projectId: many, ...ALL });
      expect(decisions.some((c) => c.find === 'spans')).toBe(false);
      expect(decisions.some((c) => c.aggregate === 'span_totals' && c.maxTimeMS <= 2_000)).toBe(true);
    } finally {
      client!.off('commandStarted', listen);
    }
    // 180 spans of P1 in about 170 documents: too thin, whatever the way of judging.
    expect(await totalsOf(engine).worthReading([P1, ...Array.from({ length: 60 }, (_, i) => `x${i}`)], at(0), at(30), 100)).toBe(false);
    expect(await totalsOf(engine).worthReading([P1, ...Array.from({ length: 60 }, (_, i) => `x${i}`)], at(0), at(30), 0)).toBe(true);
    const dense = Array.from({ length: 1_200 }, (_, i) => span(at(10, i * 2_000), { projectId: 'dense', operationName: `op ${i % 4}` }));
    await ingest(dense);
    await refreshAll();
    expect(await totalsOf(engine).worthReading(['dense', ...Array.from({ length: 60 }, (_, i) => `x${i}`)], at(0), at(30), 1_000)).toBe(true);
  });

  it('F3 the spans of a mixed read are grouped by millisecond, and quantized here', async () => {
    await refreshAll();
    reads = [];
    await engine.aggregateSpans({ projectId: P1, ...ALL, groupBy: [{ field: 'service' }], bucketSeconds: 3600 });
    const ofQuanta = reads.filter((r) => r.collection === 'spans' && JSON.stringify(r.pipeline).includes('"ms"'));
    expect(ofQuanta.length).toBeGreaterThan(0);
    // The quantum expression binds `ms`.
    for (const r of ofQuanta) expect(JSON.stringify(r.pipeline)).not.toContain('$$ms');
    await expectExact();
    const sums = new QuantaSums();
    sums.addSpans('g', 100.7, 2);
    sums.addSpans('g', 101, 1);
    expect((await sums.percentiles([0.5]))[0]).toEqual({ _id: 'g', stored: 3, p: quantilesOfQuanta([[100, 3]], [0.5]) });
  });

  it('F4 a read with too many groups goes to the spans before any quanta are read', async () => {
    await refreshAll();
    const limits = { ...QUANTA_LIMITS };
    const add = vi.spyOn(QuantaSums.prototype, 'addEncoded');
    try {
      // Room for 20 groups: hourly points of one service over 30 hours are more.
      QUANTA_LIMITS.counters = 20 * QUANTA_LIMITS.perGroup;
      reads = [];
      const r = await engine.getSpanTimeseries({ projectIds: [P1], ...ALL, bucket: 'hour' });
      expect(add).not.toHaveBeenCalled();
      expect(r.length).toBe(30);
      expect(reads.at(-1)!.collection).toBe('spans');
      await engine.getServiceHealthStats(P1, ALL.from, ALL.to);
      expect(add).toHaveBeenCalled();
    } finally {
      Object.assign(QUANTA_LIMITS, limits);
      add.mockRestore();
    }
    await expectExact();
  });

  it('F5 a read during a reset does not count dropped totals as nothing', async () => {
    await refreshAll();
    const e = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans: 0 });
    const inner = e as unknown as { runSpans(src: unknown, pipeline: Document[]): Promise<Document[]> };
    const runSpans = inner.runSpans.bind(e);
    let reset = false;
    inner.runSpans = async (src, pipeline) => {
      // The hours are chosen; the totals go before they are read.
      if (!reset && (src as { collection: string }).collection === 'span_totals') {
        reset = true;
        await totals().reset();
        // A refresher starts again at once: a range, but none of its hours built yet.
        await db().collection('span_totals_state').updateOne({}, { $set: { watermark: at(30), floor: at(0) } });
      }
      return runSpans(src, pipeline);
    };
    const r = await e.aggregateSpans({ projectId: P1, ...ALL, groupBy: [{ field: 'service' }] });
    expect(reset).toBe(true);
    const want = await reference.aggregateSpans({ projectId: P1, ...ALL, groupBy: [{ field: 'service' }] });
    expect(r.groups.map((g) => [g.values, g.stored])).toEqual(want.groups.map((g) => [g.values, g.stored]));
  });

  it('F1 a rebuild that loses its lease to a reset writes nothing of its old version', async () => {
    await refreshAll();
    await ingest([span(at(6, 5))]);
    const t = totals();
    const other = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, spanTotalsMinSpans: 0 });
    totalsOf(other).settleMs = NO_WAIT;
    totalsOf(other).quietMs = NO_WAIT;
    const spans = (t as unknown as { spans: () => object }).spans;
    const original = t.totals;
    let resetDone = false;
    const seen: unknown[][] = [];
    // Between the grouping of the hour and its write: a reset, and another refresher builds everything again.
    (t as unknown as { spans: () => object }).spans = () => new Proxy(spans(), {
      get(target, name) {
        const value = Reflect.get(target, name) as unknown;
        if (name !== 'aggregate' || resetDone) return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        return (...args: unknown[]) => {
          const cursor = (value as (...a: unknown[]) => { toArray(): Promise<Document[]> }).apply(target, args);
          return {
            toArray: async () => {
              const rows = await cursor.toArray();
              resetDone = true;
              await t.reset();
              for (let i = 0; i < 50; i++) if (await totalsOf(other).refresh()) break;
              return rows;
            },
          };
        };
      },
    });
    // Whatever the old rebuild still writes, reads right after it must stay right.
    t.totals = () => new Proxy(original.call(t), {
      get(target, name) {
        const value = Reflect.get(target, name) as unknown;
        if (name !== 'insertMany' || !resetDone) return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        return async (...args: unknown[]) => {
          const done = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          const p = { projectId: P1, ...ALL };
          seen.push([(await engine.aggregateSpans(p)).groups[0].stored, (await reference.aggregateSpans(p)).groups[0].stored]);
          return done;
        };
      },
    });
    const lease = (await t.ledger.acquire(await t.ledger.serverNow()))!;
    try {
      expect(await (t as unknown as Private).rebuild(lease.owner, null, at(6).getTime())).toBe(false);
    } finally {
      (t as unknown as { spans: unknown }).spans = spans;
      t.totals = original;
    }
    expect(resetDone).toBe(true);
    for (const [got, want] of seen) expect(got).toBe(want);
    await expectExact();
    await refreshAll();
    await expectExact();
  });

  it('F1 a reset keeps the marks of writes still at work, and their hours stay on the spans', async () => {
    await refreshAll();
    const late = [span(at(4, 5))];
    const write = await announce(late);
    await totals().reset();
    expect(await db().collection('span_totals_dirty').countDocuments({ 'w.0': { $exists: true } })).toBe(1);
    // Built again before the write lands: the hour stays on the spans.
    await refreshAll();
    await insertRaw(late);
    await expectExact();
    await totals().landed(write);
    await refreshAll();
    await expectExact();
  });

  it('F1 a rebuild without its lease writes not even its first batch', async () => {
    await refreshAll();
    const t = totals();
    const insertMany = vi.fn();
    const original = t.totals;
    t.totals = () => new Proxy(original.call(t), {
      get(target, name) {
        if (name === 'insertMany') return insertMany;
        const value = Reflect.get(target, name) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const renew = vi.spyOn(t.ledger, 'renew').mockResolvedValue(false);
    try {
      expect(await (t as unknown as Private).rebuild('nobody', null, at(6).getTime())).toBe(false);
    } finally {
      t.totals = original;
      renew.mockRestore();
    }
    expect(insertMany).not.toHaveBeenCalled();
    await expectExact();
  });
});
