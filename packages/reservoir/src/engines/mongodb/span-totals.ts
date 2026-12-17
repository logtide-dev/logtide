// ============================================================================
// MongoDB hourly span totals
// ============================================================================
// Span analytics over days read every span of the range. This keeps, in
// `span_totals`, one document per hour, project, service, operation, kind,
// status and root flag. A totals document reads like a span (same field names,
// `time` is the start of its hour) that stands for `n` spans, so the filters
// and group expressions of apm-queries.ts work on both:
//
//   n   stored spans          w   sum of the sample weights
//   wd  sum of weight x ms    mw  largest weight
//   b   [{ b, w }]            weight per latency bucket (bucketIndexExpr)
//   q   [{ q, n }]            stored spans per duration quantum
//
// Quanta are kept in the document: one document per quantum would be about
// twenty times as many, each with its own index entry.
//
// Which hours a read may take from the totals (RollupLedger has the marks):
//
// - hours in [floor, watermark) are built. The first refresh starts at the
//   last finished hour; the watermark then follows the clock and the floor
//   goes back through the history, newest hour first;
// - an hour touched by a mark is read from the spans, whoever placed the mark.
//
// Writers mark the hours of spans older than FRESH_MS, and of every delete,
// before they write and release the mark after. Newer spans need none: their
// hour is not built before TOTALS_LAG_MS after its end. A write whose outcome is
// unknown keeps its mark pending, so the hour stays raw until it times out.
//
// A rebuild inserts the documents of an hour under a new version `v` and then
// deletes the other versions, while a mark of its own keeps the hour raw. If
// its lease was lost meanwhile another refresher may have built the same hour:
// the mark then stays, and the hour is built again. So a slow refresher can
// neither double an hour nor bring back deleted spans.

import { ObjectId, type Collection, type Db, type Document } from 'mongodb';
import { asQueryTimeout } from '../../core/errors.js';
import type { StaleSpan } from '../../core/log-volume.js';
import { hourlyTotalsPipeline } from './span-source.js';
import { RollupLedger, type DirtyMark } from './rollup-ledger.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** An hour is built once the MongoDB server clock is this far past its end. */
export const TOTALS_LAG_MS = 10 * MINUTE;
/**
 * Spans newer than this are written without a mark. Safe while the clock of the
 * writer plus the time its insert takes stay within TOTALS_LAG_MS minus this (5
 * minutes): the hour of such a span cannot be built before the span is there.
 */
const FRESH_MS = 5 * MINUTE;
/**
 * A marked hour is rebuilt once its oldest mark has this age, so an hour that
 * gets late spans all the time is rebuilt every few minutes and not at every run.
 */
const SETTLE_MS = 5 * MINUTE;
/** Time budget of one refresh run; a rebuild under way is finished. */
const RUN_BUDGET_MS = 10_000;
/**
 * A very large hour is grouped in slices of about this many spans: the client
 * gives up on a statement after 30 s (socketTimeoutMS), at every try again.
 */
const SLICE_SPANS = 200_000;
const MAX_SLICES = 60;
/** Server limit of the grouping of one slice, below that of the client. */
const SLICE_TIMEOUT_MS = 25_000;
/**
 * Totals documents of an hour kept in memory to add the next slice to. Past it
 * they are written as they are: reads add up documents with the same
 * dimensions anyway.
 */
const MAX_PENDING_DOCS = 20_000;
/** A rebuild that took this long gives up: its mark is about to time out. */
const REBUILD_MAX_MS = 30 * MINUTE;
const WRITE_BATCH = 1_000;
/** Marks handled by one run. */
const MARKS_PER_RUN = 5_000;

/** Before any span. */
const BEGINNING = new Date(-8.64e15);

const floorHour = (ms: number): number => Math.floor(ms / HOUR) * HOUR;
const timeOf = (t: Date | string | number): number => new Date(t).getTime();

type Timed = { projectId: string; time: Date | string };

/** A totals document being built: its dimensions and hour, its measures, and its buckets and quanta by index. */
interface Building {
  id: Document;
  n: number;
  w: number;
  wd: number;
  mw: number;
  b: Map<number, number>;
  q: Map<number, number>;
}

export class MongoSpanTotals {
  readonly ledger: RollupLedger;
  /** See SETTLE_MS (tests set 0). */
  settleMs = SETTLE_MS;
  /** See SLICE_SPANS (tests make it small). */
  sliceSpans = SLICE_SPANS;

  constructor(
    private readonly db: Db,
    private readonly spans: () => Collection,
    readOpts: () => Document = () => ({}),
  ) {
    this.ledger = new RollupLedger(db, 'span_totals', readOpts);
  }

  totals(): Collection {
    return this.db.collection('span_totals');
  }

  async ensureIndexes(): Promise<void> {
    await this.totals().createIndex({ project_id: 1, time: 1, service_name: 1, operation_name: 1 }, { name: 'idx_totals_read' });
    await this.totals().createIndex({ time: 1 }, { name: 'idx_totals_time' });
    await this.ledger.dirtyCol().createIndex({ from: 1 }, { name: 'idx_totals_dirty_from' });
  }

  // --------------------------------------------------------------------------
  // Writers
  // --------------------------------------------------------------------------

  /** Before inserting spans: pending marks on the hours of those that are not fresh (none for a real-time batch). */
  async beforeInsert(spans: readonly Timed[]): Promise<ObjectId[]> {
    const before = Date.now() - FRESH_MS;
    const hours = new Map<string, Set<number>>();
    for (const span of spans) {
      const t = timeOf(span.time);
      if (!(t < before)) continue;
      const of = hours.get(span.projectId);
      if (of) of.add(floorHour(t));
      else hours.set(span.projectId, new Set([floorHour(t)]));
    }
    // One mark per run of consecutive hours.
    const marks: { p: string; from: Date; to: Date }[] = [];
    for (const [p, of] of hours) {
      for (const h of [...of].sort((a, b) => a - b)) {
        const last = marks[marks.length - 1];
        if (last?.p === p && last.to.getTime() === h) last.to = new Date(h + HOUR);
        else marks.push({ p, from: new Date(h), to: new Date(h + HOUR) });
      }
    }
    return this.ledger.mark(marks, true);
  }

  /**
   * Before deleting the spans of [from, to] (projects, or null for all): a
   * pending mark. It ends an hour from now: hours after that are not built
   * before the delete is over, and a purge up to 2100 would stay marked.
   */
  async beforeDelete(projects: string[] | null, from: Date, to: Date): Promise<ObjectId[]> {
    const end = Math.min(floorHour(to.getTime()), floorHour(Date.now()) + HOUR) + HOUR;
    const start = floorHour(from.getTime());
    if (!(start < end)) return [];
    const span = { from: Number.isFinite(start) ? new Date(Math.max(start, BEGINNING.getTime())) : BEGINNING, to: new Date(end) };
    return this.ledger.mark((projects ?? [null]).map((p) => ({ p, ...span })), true);
  }

  /**
   * After deleting the spans of [from, to]: the documents of the whole hours
   * inside it go at once, so a purged project leaves none of its names behind.
   * The hours at the ends are rebuilt by the next refreshes.
   */
  async deleteWholeHours(projects: string[] | null, from: Date, to: Date, services?: string[]): Promise<void> {
    await this.totals().deleteMany({
      ...(projects !== null ? { project_id: { $in: projects } } : {}),
      ...(services !== undefined ? { service_name: { $in: services } } : {}),
      time: { $gte: from, $lte: new Date(Math.max(BEGINNING.getTime(), to.getTime() - HOUR + 1)) },
    });
  }

  /**
   * Deletes the spans matching `scope` in [from, to], oldest first and a
   * stretch of time per statement: one statement over a large project outlives
   * the socket timeout of the client and goes on in the server, unseen. The
   * stretch follows the time a statement takes. The marks of the delete are
   * kept alive meanwhile.
   */
  async deleteSpans(scope: Document, from: Date, to: Date, marks: ObjectId[], opts: Document): Promise<number> {
    let deleted = 0;
    let stretch = 6 * HOUR;
    let touched = Date.now();
    for (;;) {
      const oldest = await this.spans()
        .find({ ...scope, time: { $gte: from, $lte: to } }, { ...opts, projection: { _id: 0, time: 1 } })
        .sort({ time: 1 })
        .limit(1)
        .next();
      if (!oldest) return deleted;
      if (Date.now() - touched > MINUTE) {
        await this.ledger.touch(marks);
        touched = Date.now();
      }
      const end = new Date(Math.min(to.getTime(), timeOf(oldest.time) + stretch));
      const started = Date.now();
      try {
        deleted += (await this.spans().deleteMany({ ...scope, time: { $gte: oldest.time, $lte: end } }, { ...opts, maxTimeMS: SLICE_TIMEOUT_MS })).deletedCount;
      } catch (err) {
        // Out of time, with part of the stretch gone: go on with less.
        if (!asQueryTimeout(err, SLICE_TIMEOUT_MS, 'mongodb') || stretch <= MINUTE) throw err;
        stretch /= 4;
        continue;
      }
      const took = Date.now() - started;
      if (took < 2_000) stretch *= 2;
      else if (took > 8_000) stretch = Math.max(MINUTE, stretch / 2);
    }
  }

  async release(marks: ObjectId[]): Promise<void> {
    await this.ledger.release(marks);
  }

  // --------------------------------------------------------------------------
  // Readers
  // --------------------------------------------------------------------------

  /** Spans of time the totals must not answer for: outside [floor, watermark), and every mark of the projects. */
  async staleSpans(projects: string[], from: Date, to: Date): Promise<StaleSpan[]> {
    const [state, marks] = await Promise.all([this.ledger.state(), this.ledger.marksIn(projects, from, to)]);
    if (!state?.watermark || !state.floor) return [[-Infinity, Infinity]];
    return [
      [-Infinity, state.floor.getTime() - 1],
      [state.watermark.getTime(), Infinity],
      ...marks.map((m): StaleSpan => [m.from.getTime(), m.to.getTime() - 1]),
    ];
  }

  // --------------------------------------------------------------------------
  // Refresher
  // --------------------------------------------------------------------------

  /** Builds one hour (one project or all) from the spans; false when the lease was lost, and the hour stays marked. */
  private async rebuild(owner: string, p: string | null, hour: number): Promise<boolean> {
    const started = Date.now();
    const [from, to] = [new Date(hour), new Date(hour + HOUR)];
    const scope: Document = { ...(p !== null ? { project_id: p } : {}), time: { $gte: from, $lt: to } };
    const guard = await this.ledger.mark([{ p, from, to }], true);
    const v = new ObjectId();
    const pending = new Map<string, Building>();
    const flush = async (): Promise<void> => {
      if (Date.now() - started > REBUILD_MAX_MS) throw new Error(`Building the span totals of ${from.toISOString()} took too long`);
      const docs = [...pending.values()].map(({ id, b, q, ...measures }) => ({
        ...id,
        ...measures,
        b: [...b].map(([index, w]) => ({ b: index, w })),
        q: [...q].map(([quantum, n]) => ({ q: quantum, n })),
        v,
      }));
      pending.clear();
      for (let i = 0; i < docs.length; i += WRITE_BATCH) await this.totals().insertMany(docs.slice(i, i + WRITE_BATCH), { ordered: false });
    };
    const spans = await this.spans().countDocuments(scope, { limit: SLICE_SPANS * MAX_SLICES });
    const slices = Math.max(1, Math.ceil(spans / this.sliceSpans));
    const sliceMs = Math.ceil(HOUR / Math.min(slices, MAX_SLICES));
    for (let at = hour; at < hour + HOUR; at += sliceMs) {
      const slice = { ...scope, time: { $gte: new Date(at), $lt: new Date(Math.min(at + sliceMs, hour + HOUR)) } };
      const cursor = this.spans().aggregate(hourlyTotalsPipeline(slice), { allowDiskUse: true, maxTimeMS: SLICE_TIMEOUT_MS });
      for await (const row of cursor) {
        const id = row._id as Document;
        const key = JSON.stringify(id);
        let doc = pending.get(key);
        if (!doc) {
          doc = { id, n: 0, w: 0, wd: 0, mw: 0, b: new Map(), q: new Map() };
          pending.set(key, doc);
        }
        doc.n += Number(row.n);
        doc.w += Number(row.w);
        doc.wd += Number(row.wd);
        doc.mw = Math.max(doc.mw, Number(row.mw));
        for (const e of row.q as { b: number; q: number; n: number; w: number }[]) {
          doc.b.set(Number(e.b), (doc.b.get(Number(e.b)) ?? 0) + Number(e.w));
          doc.q.set(Number(e.q), (doc.q.get(Number(e.q)) ?? 0) + Number(e.n));
        }
        if (pending.size >= MAX_PENDING_DOCS) await flush();
      }
    }
    await flush();
    await this.totals().deleteMany({ ...scope, v: { $ne: v } });
    if (await this.ledger.renew(owner)) {
      await this.ledger.dirtyCol().deleteMany({ _id: { $in: guard } });
      return true;
    }
    await this.ledger.release(guard);
    return false;
  }

  /** The newest hour of [from, to) with a span, or with totals when one project is asked for; null when there is none. */
  private async newestHour(p: string | null, from: Date, to: Date): Promise<number | null> {
    const scope = { ...(p !== null ? { project_id: p } : {}), time: { $gte: from, $lt: to } };
    const newest = async (col: Collection): Promise<number> => {
      const doc = await col.find(scope, { projection: { _id: 0, time: 1 } }).sort({ time: -1 }).limit(1).next();
      return doc ? floorHour(timeOf(doc.time)) : -Infinity;
    };
    const hour = Math.max(...(await Promise.all([newest(this.spans()), newest(this.totals())])));
    return Number.isFinite(hour) ? hour : null;
  }

  /**
   * Rebuilds the hours of the settled marks inside [floor, watermark), newest
   * first. True when none is left, false when out of time or the lease is lost.
   */
  private async rebuildMarked(owner: string, floor: number, watermark: number, deadline: number): Promise<boolean> {
    const dirty = this.ledger.dirtyCol();
    const marks = await dirty.find(this.ledger.clearable()).sort({ from: -1 }).limit(MARKS_PER_RUN).toArray();
    // The write of a mark found here has landed: hours outside the built range
    // will be built after it, and need no mark for it.
    const outside = marks.filter((m) => m.from.getTime() >= watermark || m.to.getTime() <= floor);
    if (outside.length > 0) await dirty.deleteMany({ _id: { $in: outside.map((m) => m._id!) } });

    const settled = Date.now() - this.settleMs;
    const runs: { p: string | null; from: number; to: number; due: boolean; marks: DirtyMark[] }[] = [];
    const inside = marks.filter((m) => !outside.includes(m));
    // Overlapping marks of a project are one run, due when its oldest mark is.
    for (const p of new Set(inside.map((m) => m.p))) {
      let last: (typeof runs)[number] | undefined;
      for (const m of inside.filter((x) => x.p === p).sort((a, b) => a.from.getTime() - b.from.getTime())) {
        const from = Math.max(floor, m.from.getTime());
        const to = Math.min(watermark, m.to.getTime());
        const due = m.at.getTime() <= settled;
        if (last && from < last.to) {
          last.to = Math.max(last.to, to);
          last.due ||= due;
          last.marks.push(m);
        } else {
          last = { p, from, to, due, marks: [m] };
          runs.push(last);
        }
      }
    }
    for (const run of runs.filter((r) => r.due).sort((a, b) => b.to - a.to)) {
      const ids = run.marks.map((m) => m._id!);
      for (let to = run.to; ; ) {
        if (Date.now() > deadline) return false;
        const hour = await this.newestHour(run.p, new Date(run.from), new Date(to));
        if (hour === null) break;
        if (!(await this.rebuild(owner, run.p, hour))) return false;
        to = hour;
        // What is done stays done if this run stops here.
        await dirty.updateMany({ _id: { $in: ids }, from: { $lt: new Date(to) } }, { $min: { to: new Date(to) } });
      }
      await dirty.deleteMany({ _id: { $in: ids } });
    }
    return marks.length < MARKS_PER_RUN;
  }

  /**
   * One refresh run: the hours that ended, then those changed since they were
   * built, then the history, newest hour first, within a time budget. Resolves
   * true when nothing is left to do now (or another process is doing it).
   * `nowOverride` replaces the server clock for the watermark (tests).
   */
  async refresh(nowOverride?: number): Promise<boolean> {
    const deadline = Date.now() + RUN_BUDGET_MS;
    const serverNow = await this.ledger.serverNow();
    const lease = await this.ledger.acquire(serverNow);
    if (!lease) return true;
    const { owner, state } = lease;
    try {
      const target = floorHour((nowOverride ?? serverNow) - TOTALS_LAG_MS);
      const started = state.watermark !== undefined && state.floor !== undefined;
      let watermark = started ? state.watermark!.getTime() : target;
      let floor = started ? state.floor!.getTime() : target;
      if (!started && !(await this.ledger.advance(owner, { watermark: new Date(target), floor: new Date(target) }))) return true;
      // Marks first: those outside the built range are dropped because every
      // hour outside it is built after this point.
      const half = Date.now() + RUN_BUDGET_MS / 2;
      const done = await this.rebuildMarked(owner, floor, watermark, half);

      while (watermark < target) {
        if (Date.now() > deadline) return false;
        if (!(await this.rebuild(owner, null, watermark))) return true;
        const next = new Date(watermark + HOUR);
        if (!(await this.ledger.advance(owner, { watermark: next }, { watermark: new Date(watermark) }))) return true;
        watermark = next.getTime();
      }

      while (floor > BEGINNING.getTime()) {
        if (Date.now() > deadline) return false;
        const hour = await this.newestHour(null, BEGINNING, new Date(floor));
        if (hour !== null && !(await this.rebuild(owner, null, hour))) return true;
        const next = hour === null ? BEGINNING : new Date(hour);
        if (!(await this.ledger.advance(owner, { floor: next }, { floor: new Date(floor) }))) return true;
        floor = next.getTime();
      }
      return done;
    } finally {
      await this.ledger.free(owner);
    }
  }
}
