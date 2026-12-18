// ============================================================================
// MongoDB hourly trace totals
// ============================================================================
// Every read that uses them against the same read of the traces, while
// summaries grow, move to earlier hours, fail late and are deleted. The
// building, the leases and the marks are those of the span totals, covered in
// span-totals.test.ts; here is what the traces add. Database
// `ux16_tstr_totals` (override with RESERVOIR_MG_TRACE_TOTALS_DATABASE),
// dropped before and after.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MongoClient, type Document } from 'mongodb';
import { isConformanceRequired } from '../../conformance/index.js';
import type { StorageConfig, TraceQueryParams, TraceRecord } from '../../core/types.js';
import { MongoDBEngine } from './mongodb-engine.js';
import type { MongoTraceTotals } from './trace-totals.js';

const DATABASE = process.env.RESERVOIR_MG_TRACE_TOTALS_DATABASE ?? 'ux16_tstr_totals';
const CONFIG: StorageConfig = { host: 'localhost', port: 27017, database: DATABASE, username: '', password: '' };
const HOUR = 3_600_000;
const HOURS = 24;
/** Marks are due at once, also when the server clock steps back or two processes read it apart. */
const NO_WAIT = -10_000;
const PROJECTS = ['traces-a', 'traces-b', 'traces-c'];
const [A, B] = PROJECTS;

/** Deterministic random numbers (mulberry32). */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (n: number) => Math.floor(next() * n), of: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] };
}

describe('MongoDB hourly trace totals', () => {
  let client: MongoClient | null = null;
  let engine: MongoDBEngine;
  /** The same traces read without the totals. It only reads: a refresh of it would drop them. */
  let tracesOnly: MongoDBEngine;
  let reads: string[] = [];
  let finds: Document[] = [];
  let serial = 0;

  /** Start of the seeded day, over since a few hours. */
  const base = Math.floor(Date.now() / HOUR) * HOUR - (HOURS + 6) * HOUR;
  const at = (hours: number, ms = 0): Date => new Date(base + hours * HOUR + ms);
  const ALL: TraceQueryParams = { projectId: A, from: at(0), to: at(HOURS) };
  const db = () => client!.db(DATABASE);
  const totals = (): MongoTraceTotals => (engine as unknown as { traceTotals(): MongoTraceTotals }).traceTotals();
  const marks = () => db().collection('trace_totals_dirty').countDocuments();

  const trace = (projectId: string, start: Date, extra: Partial<TraceRecord> = {}): TraceRecord => {
    const durationMs = extra.durationMs ?? 100;
    return {
      traceId: `t${serial++}`, projectId, serviceName: 'api', rootServiceName: 'api', rootOperationName: 'GET /', startTime: start,
      endTime: new Date(start.getTime() + durationMs), durationMs, spanCount: 1, error: false, ...extra,
    };
  };
  const refresh = async (): Promise<void> => {
    for (let i = 0; i < 50; i++) if (await engine.refreshSpanTotals()) return;
    throw new Error('never finished');
  };

  async function readAll(e: MongoDBEngine, p: TraceQueryParams, bucketSeconds = 3600) {
    const list = await e.queryTraces({ ...p, limit: 5 });
    return {
      total: list.total, ids: list.traces.map((t) => t.traceId), hasMore: list.hasMore,
      stats: await e.getTraceStats(p), volume: await e.getTraceVolume({ ...p, bucketSeconds }), facets: await e.getTraceFacets(p),
    };
  }
  const expectEqual = async (p: TraceQueryParams = ALL, bucketSeconds?: number): Promise<void> =>
    expect(await readAll(engine, p, bucketSeconds)).toEqual(await readAll(tracesOnly, p, bucketSeconds));
  const usesTotals = async (p: TraceQueryParams = ALL, bucketSeconds?: number): Promise<number> => {
    reads = [];
    await readAll(engine, p, bucketSeconds);
    return reads.filter((c) => c === 'trace_totals').length;
  };

  beforeAll(async () => {
    const c = new MongoClient(`mongodb://${CONFIG.host}:${CONFIG.port}`, { serverSelectionTimeoutMS: 3000, monitorCommands: true });
    try {
      await c.connect();
      await c.db(DATABASE).dropDatabase();
    } catch (err) {
      await c.close().catch(() => undefined);
      if (isConformanceRequired()) throw err;
      console.warn('MongoDB not available at localhost:27017 - skipping trace totals tests');
      return;
    }
    client = c;
    c.on('commandStarted', (e) => {
      if (e.commandName === 'aggregate') reads.push(String(e.command.aggregate));
      if (e.commandName === 'find' && e.command.find === 'traces') finds.push(e.command);
    });
    engine = new MongoDBEngine(CONFIG, { client: c, traceTotalsMinTraces: 0 });
    tracesOnly = new MongoDBEngine(CONFIG, { client: c, spanTotals: false });
    await engine.initialize();
  }, 60_000);

  afterAll(async () => {
    await client?.db(DATABASE).dropDatabase().catch(() => undefined);
    await client?.close();
  });

  beforeEach(async ({ skip }) => {
    if (!client) return skip();
    totals().settleMs = NO_WAIT;
    totals().quietMs = NO_WAIT;
    for (const name of ['traces', 'trace_totals', 'trace_totals_state', 'trace_totals_dirty']) await db().collection(name).deleteMany({});
    await engine.upsertTraces(PROJECTS.flatMap((p) =>
      Array.from({ length: HOURS * 4 }, (_, i) => trace(p, at(0, i * (HOUR / 4)), { durationMs: 10 + i, error: i % 7 === 0, spanCount: 1 + (i % 3) }))));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers every read of a long range from the totals, with the edges from the traces', async () => {
    await refresh();
    const p = { ...ALL, from: at(1, 60_000), to: at(20, 1_800_000) };
    expect(await usesTotals(p)).toBe(6);
    await expectEqual(p);
    await db().collection('trace_totals').updateMany({}, { $inc: { n: 1 } });
    expect((await engine.getTraceStats(p)).total).toBeGreaterThan((await tracesOnly.getTraceStats(p)).total);
  });

  it('purgeProject removes the trace summaries and trace totals of the project, of any time, and only those', async () => {
    await refresh();
    // After the build: the history of the totals does not go back to year 1.
    await engine.upsertTraces([trace(A, new Date('0001-01-01T00:00:00Z')), trace(A, new Date('1960-06-01T00:00:00Z'))]);
    const count = (name: string, p: string) => db().collection(name).countDocuments({ project_id: p });
    expect(await count('trace_totals', A)).toBeGreaterThan(0);
    const other = [await count('traces', B), await count('trace_totals', B)];

    await engine.purgeProject(A);

    expect([await count('traces', A), await count('trace_totals', A)]).toEqual([0, 0]);
    expect([await count('traces', B), await count('trace_totals', B)]).toEqual(other);
    await refresh();
    expect(await count('trace_totals', A)).toBe(0);
  });

  it('reads the traces for short ranges, filters without totals, small buckets, and when switched off', async () => {
    await refresh();
    expect(await usesTotals({ ...ALL, to: at(6) })).toBe(0);
    expect(await usesTotals({ ...ALL, minDurationMs: 20 })).toBe(0);
    expect(await usesTotals({ ...ALL, maxDurationMs: 20 })).toBe(0);
    expect(await usesTotals({ ...ALL, operation: 'GET /' })).toBe(0);
    reads = [];
    await engine.getTraceVolume({ ...ALL, bucketSeconds: 900 });
    await readAll(tracesOnly, ALL);
    expect(reads).not.toContain('trace_totals');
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
    const partial = (t: TraceRecord): TraceRecord => {
      const startTime = new Date(t.startTime.getTime() + (r.int(3) === 0 ? -r.int(4 * HOUR) : r.int(HOUR)));
      const durationMs = r.int(2 * HOUR);
      return { ...t, startTime, durationMs, endTime: new Date(startTime.getTime() + durationMs), spanCount: 1, error: r.int(8) === 0, rootServiceName: r.of([undefined, 'web']), rootOperationName: r.of(operations) };
    };
    for (let step = 0; step < 60; step++) {
      const what = r.int(20);
      if (what < 10) {
        const batch = Array.from({ length: 1 + r.int(8) }, () => (known.length > 0 && r.int(2) === 0 ? partial(r.of(known)) : newTrace()));
        await engine.upsertTraces(batch);
        known.push(...batch);
      } else if (what < 17) await refresh();
      else if (what === 17) {
        const from = r.int(HOURS);
        await engine.deleteSpansByTimeRange({ projectId: r.of(PROJECTS), from: at(from, r.int(HOUR)), to: at(from + r.int(6) + 1, r.int(HOUR)) });
      } else if (what === 18) await engine.dropOlderThan(at(r.int(6), r.int(HOUR)));
      else await engine.deleteSpansByTimeRange({ projectId: r.of(PROJECTS), from: new Date(0), to: new Date() });

      const from = r.int(10) - 2;
      const p: TraceQueryParams = {
        projectId: r.of([A, B, PROJECTS]), from: at(from, r.int(2) * r.int(HOUR)), to: at(from + 7 + r.int(20), r.int(2) * r.int(HOUR)),
        ...(r.int(3) === 0 ? { error: r.int(2) === 0 } : {}),
        ...(r.int(4) === 0 ? { serviceName: r.of(services) } : {}),
        ...(r.int(4) === 0 ? { rootServiceName: [r.of(services), r.of(services)] } : {}),
        ...(r.int(4) === 0 ? { operationExact: r.of(['GET /', 'job']) } : {}),
      };
      const bucketSeconds = r.of([3600, 7200, 86400]);
      if ((await usesTotals(p, bucketSeconds)) > 0) used++;
      await expectEqual(p, bucketSeconds);
    }
    expect(used).toBeGreaterThan(15);
    await refresh();
    expect(await marks()).toBe(0);
    const perHour = async (e: MongoDBEngine) => e.getTraceVolume({ ...ALL, projectId: PROJECTS, from: at(-10), to: at(HOURS + 5), bucketSeconds: 3600 });
    expect(await usesTotals({ ...ALL, projectId: PROJECTS, from: at(-10), to: at(HOURS + 5) })).toBe(6);
    expect(await perHour(engine)).toEqual(await perHour(tracesOnly));
  }, 180_000);

  it('a late batch of a trace takes the hour it started in to the traces, also when it names a later time', async () => {
    const t = trace(A, at(3, 5));
    await engine.upsertTraces([t]);
    await refresh();
    // Minutes old or fresh: the summary that changes is the one in the old hour.
    await engine.upsertTraces([{ ...t, startTime: new Date(), endTime: new Date(), error: true }]);
    expect(await marks()).toBe(1);
    await expectEqual();
    await refresh();
    expect(await usesTotals()).toBe(6);
    await expectEqual();
  });

  it('marks the hour a summary is in before the write, so a crash right after it leaves it marked', async () => {
    const t = trace(A, at(3, 5));
    await engine.upsertTraces([t]);
    await refresh();
    const traces = db().collection('traces');
    const bulkWrite = traces.constructor.prototype.bulkWrite;
    const during: number[] = [];
    vi.spyOn(traces.constructor.prototype, 'bulkWrite').mockImplementation(async function (this: { collectionName: string }, ...args: unknown[]) {
      if (this.collectionName === 'traces') during.push(await db().collection('trace_totals_dirty').countDocuments({ p: A, from: { $lte: at(3) }, to: { $gt: at(3) } }));
      return bulkWrite.apply(this, args);
    });
    await engine.upsertTraces([{ ...t, startTime: at(9), endTime: at(9, 10), error: true }]);
    expect(during).toEqual([1]);
  });

  it('places no mark for new traces', async () => {
    await refresh();
    await engine.upsertTraces([trace(A, new Date()), trace(B, new Date(Date.now() - 60_000))]);
    expect(await marks()).toBe(0);
  });

  it('marks the hours other writers move a trace through while a batch is written', async () => {
    const t = trace(A, at(10));
    await engine.upsertTraces([t]);
    await refresh();
    // Between the first look of the batch and its write the trace moves twice,
    // and both hours are built again before the batch lands.
    const other = new MongoDBEngine(CONFIG, { client: client! });
    const self = totals();
    const beforeInsert = self.beforeInsert.bind(self);
    vi.spyOn(self, 'beforeInsert').mockImplementationOnce(async (touched) => {
      const write = await beforeInsert(touched);
      await other.upsertTraces([{ ...t, startTime: at(8) }]);
      return write;
    });
    const places = (self as unknown as { places: (x: TraceRecord[]) => Promise<unknown> }).places.bind(self);
    let looks = 0;
    vi.spyOn(self as unknown as { places: (x: TraceRecord[]) => Promise<unknown> }, 'places').mockImplementation(async (x) => {
      // Before the second look: gone from the hour the batch landed in, which was built before that.
      if (++looks === 2) {
        await db().collection('trace_totals_dirty').deleteMany({});
        await other.upsertTraces([{ ...t, startTime: at(6) }]);
        await db().collection('trace_totals_dirty').deleteMany({});
      }
      return places(x);
    });
    await engine.upsertTraces([{ ...t, startTime: at(10, 5), error: true }]);
    const from = (await db().collection('trace_totals_dirty').find({}).toArray()).map((m) => (m.from as Date).getTime()).sort();
    expect(from).toEqual(expect.arrayContaining([at(6).getTime(), at(8).getTime()]));
    vi.restoreAllMocks();
    await expectEqual();
    await refresh();
    await expectEqual();
  });

  it('stores traces when nothing can be marked, and reads them right', async () => {
    const t = trace(A, at(3, 5));
    await engine.upsertTraces([t]);
    await refresh();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await db().command({ collMod: 'trace_totals_dirty', validator: { never: true } });
    try {
      await engine.upsertTraces([{ ...t, error: true }, trace(A, at(5))]);
      expect((await engine.getTraceById(t.traceId, A))?.error).toBe(true);
      await expectEqual();
    } finally {
      await db().command({ collMod: 'trace_totals_dirty', validator: {} });
    }
    await refresh();
    await expectEqual();
    expect(await usesTotals()).toBe(6);
  });

  it('marks everything of the project when the second look fails', async () => {
    const t = trace(A, at(3));
    await engine.upsertTraces([t]);
    await refresh();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const self = totals() as unknown as { places: (x: TraceRecord[]) => Promise<unknown> };
    const places = self.places.bind(self);
    vi.spyOn(self, 'places').mockImplementationOnce(places).mockRejectedValueOnce(new Error('gone'));
    await engine.upsertTraces([{ ...t, error: true }]);
    expect(await usesTotals()).toBe(0);
    await expectEqual();
    await refresh();
    expect(await usesTotals()).toBe(6);
    await expectEqual();
  });

  it('a purged project leaves no names behind', async () => {
    await engine.upsertTraces([trace(A, new Date(Date.UTC(1965, 0, 1)))]);
    await refresh();
    await engine.deleteSpansByTimeRange({ projectId: A, from: new Date(0), to: new Date() });
    for (const name of ['traces', 'trace_totals']) expect(await db().collection(name).countDocuments({ project_id: A })).toBe(0);
    await refresh();
    expect(await db().collection('trace_totals').countDocuments({ project_id: A })).toBe(0);
    expect(await marks()).toBe(0);
    await expectEqual({ ...ALL, projectId: B });
  });

  it('the check finds what a version without totals wrote and deleted', async () => {
    const t = trace(A, at(3, 5));
    await engine.upsertTraces([t]);
    await refresh();
    await tracesOnly.upsertTraces([{ ...t, error: true, spanCount: 2 }, trace('traces-new', at(7))]);
    await db().collection('traces').deleteMany({ project_id: B });
    for (let i = 0; i < HOURS + 3; i++) {
      await db().collection('trace_totals_state').updateOne({}, { $set: { checkedAt: new Date(0) } });
      await engine.refreshSpanTotals();
    }
    await refresh();
    for (const projectId of [A, B, 'traces-new']) await expectEqual({ ...ALL, projectId });
    expect(await db().collection('trace_totals').countDocuments({ project_id: B })).toBe(0);
  });

  it('several processes refresh and write at once', async () => {
    const r = random(7);
    const others = [1, 2].map(() => {
      const e = new MongoDBEngine(CONFIG, { client: client!, traceTotalsMinTraces: 0 });
      const keeper = (e as unknown as { traceTotals(): MongoTraceTotals }).traceTotals();
      keeper.settleMs = NO_WAIT;
      keeper.quietMs = NO_WAIT;
      return e;
    });
    let writing = true;
    const ids = Array.from({ length: 30 }, (_, i) => `shared-${i}`);
    const writer = async () => {
      for (let i = 0; i < 40; i++) {
        await engine.upsertTraces(Array.from({ length: 5 }, () => trace(A, at(r.int(HOURS), r.int(HOUR)), { traceId: r.of(ids), error: r.int(20) === 0 })));
      }
    };
    const refreshers = others.map(async (e) => { while (writing) await e.refreshSpanTotals(); });
    await Promise.all([writer(), writer()]);
    writing = false;
    await Promise.all(refreshers);
    await expectEqual();
    await refresh();
    expect(await marks()).toBe(0);
    expect(await usesTotals()).toBe(6);
    await expectEqual();
  }, 120_000);

  it('building and reading use indexes', async () => {
    finds = [];
    await refresh();
    await readAll(engine, ALL);
    const stages = (plan: unknown): string => JSON.stringify(plan);
    const p = { ...ALL, from: at(1, 60_000), to: at(20, 1_800_000) };
    // No minimum: this data set is far below the size where reads use the totals.
    const split = (await totals().split(p, 0))!;
    const { splitStatsPipeline } = await import('./trace-totals.js');
    const explained = stages(await db().collection('trace_totals').aggregate(splitStatsPipeline(p, split)).explain('queryPlanner'));
    expect(explained).toContain('idx_totals_read');
    expect(explained).toContain('idx_trace');
    expect(explained).not.toContain('COLLSCAN');
    const sorted = new Map(finds.filter((f) => f.sort).map((f) => [JSON.stringify([Object.keys(f.filter as Document), f.sort]), f]));
    expect(sorted.size).toBeGreaterThan(2);
    for (const command of sorted.values()) {
      const plan = stages(await db().collection('traces').find(command.filter as Document).sort(command.sort as Document).explain('queryPlanner'));
      expect(plan).not.toContain('COLLSCAN');
    }
  });

  it.each(['start_time', 'duration'] as const)('reads a page by %s without sorting the range', async (sortBy) => {
    const p = { ...ALL, sortBy, limit: 5 };
    // Ties at the edge of every page: ten traces of one start and duration.
    await engine.upsertTraces(Array.from({ length: 10 }, (_, i) => trace(A, at(5), { traceId: `tie-${(i * 7) % 10}`, durationMs: 50 })));
    for (const sortOrder of ['asc', 'desc'] as const) {
      const all = (await engine.queryTraces({ ...p, sortOrder, limit: 200 })).traces;
      const key = (t: TraceRecord) => (sortBy === 'duration' ? t.durationMs : t.startTime.getTime()) * (sortOrder === 'asc' ? 1 : -1);
      expect(all).toEqual([...all].sort((a, b) => key(a) - key(b) || (a.traceId < b.traceId ? -1 : 1)));
      expect(all).toHaveLength(HOURS * 4 + 10);
      finds = [];
      for (let offset = 0; offset < 110; offset += 5) expect((await engine.queryTraces({ ...p, sortOrder, offset })).traces).toEqual(all.slice(offset, offset + 5));
      for (const f of finds.filter((x) => x.limit === 1)) {
        const plan = await db().collection('traces').find(f.filter as Document).sort(f.sort as Document).skip(Number(f.skip ?? 0)).limit(1).explain('queryPlanner');
        expect(JSON.stringify(plan.queryPlanner.winningPlan)).not.toContain('"SORT"');
        break;
      }
    }
  }, 30_000);

  it('a changed hour waits until it is quiet, or until its first change is old', async () => {
    await refresh();
    const keeper = totals();
    keeper.quietMs = 5 * 60_000;
    try {
      await engine.upsertTraces([{ ...trace(A, at(3)), error: true }]);
      await engine.upsertTraces([trace(A, at(3, 9))]);
      await engine.refreshSpanTotals();
      expect(await marks()).toBe(1);
      expect(await usesTotals()).toBe(6);
      await expectEqual();
      await db().collection('trace_totals_dirty').updateMany({}, { $set: { changed: new Date(Date.now() - 6 * 60_000) } });
      await refresh();
      expect(await marks()).toBe(0);
      await expectEqual();
    } finally {
      keeper.quietMs = NO_WAIT;
    }
  });

  it('reads the traces when the totals would not save work, and decides once for the reads of a page', async () => {
    await refresh();
    const small = new MongoDBEngine(CONFIG, { client: client!, traceTotalsMinTraces: 1_000_000 });
    reads = [];
    await readAll(small, ALL);
    expect(reads).not.toContain('trace_totals');
    const late = new MongoDBEngine(CONFIG, { client: client!, traceTotalsMinTraces: HOURS * 4 + 10 });
    reads = [];
    await late.getTraceStats(ALL);
    expect(reads).not.toContain('trace_totals');
    await engine.upsertTraces(Array.from({ length: 20 }, (_, i) => trace(A, at(5, i))));
    await refresh();
    // Decided at the first read of the range: the reads that follow within a minute agree.
    reads = [];
    await readAll(late, ALL);
    expect(reads).not.toContain('trace_totals');
    ((late as unknown as { traceTotals(): { worthFor: Map<string, unknown> } }).traceTotals()).worthFor.clear();
    reads = [];
    await readAll(late, ALL);
    // Six reads, and the count of the decision.
    expect(reads.filter((c) => c === 'trace_totals')).toHaveLength(7);
    await expectEqual();
  });

  it('a page stays whole when a trace above its edge moves past it between the two reads', async () => {
    const p = { ...ALL, skipTotal: true, limit: 5 };
    const before = await engine.queryTraces(p);
    expect(before.hasMore).toBe(true);
    const top = before.traces[0];
    const proto = Object.getPrototypeOf(engine) as { tracesCol(this: MongoDBEngine): unknown };
    const tracesCol = proto.tracesCol;
    let moved = false;
    vi.spyOn(proto, 'tracesCol').mockImplementation(function (this: MongoDBEngine) {
      const col = tracesCol.call(this) as { find: (...a: unknown[]) => { toArray: () => Promise<unknown[]> } };
      return new Proxy(col, {
        get(target, name, receiver) {
          if (name !== 'find') return Reflect.get(target, name, receiver);
          return (...args: unknown[]) => {
            const cursor = target.find(...args) as unknown as { limit(n: number): unknown; toArray: () => Promise<unknown[]> };
            const toArray = cursor.toArray.bind(cursor);
            cursor.toArray = async () => {
              const rows = await toArray();
              if (!moved && (args[1] as { projection?: Record<string, unknown> })?.projection?.start_time === 1) {
                moved = true;
                await tracesOnly.upsertTraces([{ ...top, startTime: at(0, 1), endTime: at(0, 2), spanCount: 0 }]);
              }
              return rows;
            };
            return cursor;
          };
        },
      });
    });
    const during = await engine.queryTraces(p);
    vi.restoreAllMocks();
    expect(moved).toBe(true);
    expect(during.traces).toHaveLength(5);
    expect(during.hasMore).toBe(true);
  });

  it('a purged project leaves no totals after the next refresh, also when a build wrote them after the delete', async () => {
    await refresh();
    const keeper = totals();
    keeper.quietMs = 5 * 60_000;
    keeper.settleMs = 5 * 60_000;
    try {
      // What a build that read the traces before the purge writes after it.
      const late = await db().collection('trace_totals').find({ project_id: A }).toArray();
      expect(late.length).toBeGreaterThan(0);
      await engine.deleteSpansByTimeRange({ projectId: A, from: new Date(0), to: new Date() });
      expect(await db().collection('trace_totals').countDocuments({ project_id: A })).toBe(0);
      await db().collection('trace_totals').insertMany(late);
      expect((await engine.getTraceStats(ALL)).total).toBe(0);
      await engine.refreshSpanTotals();
      expect(await db().collection('trace_totals').countDocuments({ project_id: A })).toBe(0);
      // A project with traces left keeps its totals until its hours are built again.
      const kept = await db().collection('trace_totals').countDocuments({ project_id: B });
      await engine.upsertTraces([{ ...trace(B, at(4)), error: true }]);
      await engine.refreshSpanTotals();
      expect(await db().collection('trace_totals').countDocuments({ project_id: B })).toBe(kept);
      await expectEqual({ ...ALL, projectId: B });
    } finally {
      keeper.quietMs = NO_WAIT;
      keeper.settleMs = NO_WAIT;
    }
  });

  it('removing the totals of an hour without traces keeps a version built after the look', async () => {
    await refresh();
    const keeper = totals();
    keeper.quietMs = 5 * 60_000;
    keeper.settleMs = 5 * 60_000;
    const other = new MongoDBEngine(CONFIG, { client: client!, traceTotalsMinTraces: 0 });
    const builder = (other as unknown as { traceTotals(): MongoTraceTotals }).traceTotals();
    try {
      // The purge leaves a mark and, from a build that read before it, documents of the project.
      const late = await db().collection('trace_totals').find({ project_id: A, time: at(3) }).toArray();
      await engine.deleteSpansByTimeRange({ projectId: A, from: new Date(0), to: new Date() });
      await db().collection('trace_totals').insertMany(late);
      // The refresher finds no trace and stalls; meanwhile a trace lands and another refresher builds its hour.
      keeper.afterLook = async () => {
        keeper.afterLook = undefined;
        await engine.upsertTraces([trace(A, at(3, 7))]);
        builder.settleMs = NO_WAIT;
        builder.quietMs = NO_WAIT;
        await db().collection('trace_totals_dirty').updateMany({}, { $set: { since: new Date(0), changed: new Date(0) } });
        for (let i = 0; i < 20; i++) if (await other.refreshSpanTotals()) break;
      };
      await engine.refreshSpanTotals();
      keeper.quietMs = NO_WAIT;
      keeper.settleMs = NO_WAIT;
      await expectEqual({ ...ALL, projectId: A });
      expect(await usesTotals({ ...ALL, projectId: A })).toBe(6);
    } finally {
      keeper.afterLook = undefined;
      keeper.quietMs = NO_WAIT;
      keeper.settleMs = NO_WAIT;
    }
  });

  it('a rebuild without its lease writes not even its first batch', async () => {
    await refresh();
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
    vi.spyOn(t.ledger, 'renew').mockResolvedValue(false);
    try {
      const rebuild = (t as unknown as { rebuild(owner: string, p: string | null, hour: number): Promise<boolean> }).rebuild.bind(t);
      expect(await rebuild('nobody', null, at(2).getTime())).toBe(false);
    } finally {
      t.totals = original;
    }
    expect(insertMany).not.toHaveBeenCalled();
    await expectEqual();
  });

  it('a read during a reset does not count dropped totals as nothing', async () => {
    await refresh();
    const e = new MongoDBEngine(CONFIG, { client: client!, skipInitialize: true, traceTotalsMinTraces: 0 });
    const inner = e as unknown as { runSplit(pipeline: Document[]): Promise<Document[]> };
    const runSplit = inner.runSplit.bind(e);
    let reset = false;
    inner.runSplit = async (pipeline) => {
      // The hours are chosen; the totals go before they are read.
      if (!reset) {
        reset = true;
        await totals().reset();
        // A refresher starts again at once: a range, but none of its hours built yet.
        await db().collection('trace_totals_state').updateOne({}, { $set: { watermark: at(HOURS), floor: at(0) } });
      }
      return runSplit(pipeline);
    };
    // Only the read in flight: later ones choose their hours after the reset.
    const got = await e.getTraceStats(ALL);
    expect(reset).toBe(true);
    expect(got).toEqual(await tracesOnly.getTraceStats(ALL));
  });
});
