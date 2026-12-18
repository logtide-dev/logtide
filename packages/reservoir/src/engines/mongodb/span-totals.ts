// ============================================================================
// MongoDB hourly span totals
// ============================================================================
// Span analytics over days read every span of the range. This keeps, in
// `span_totals`, documents per hour, project, service, operation, kind, status
// and root flag. A totals document reads like a span (same field names, `time`
// is the start of its hour) that stands for `n` spans, so the filters and group
// expressions of apm-queries.ts work on both:
//
//   n   stored spans          w   sum of the sample weights
//   wd  sum of weight x ms    mw  largest weight
//   b   [{ b, w }]            weight per latency bucket (bucketIndexExpr)
//   q   bytes                 stored spans per duration quantum (quanta.ts)
//   t   sum of the milliseconds into the hour, for the self check
//
// Which hours a read may take from the totals:
//
// - hours in [floor, watermark) are built. The first refresh starts at the
//   last finished hour; the watermark then follows the clock and the floor
//   goes back through the history, newest hour first;
// - an hour with a mark (span-marks.ts) is read from the spans.
//
// Writers mark the hours of spans older than FRESH_MS, and of every delete,
// before they write, and leave the mark after. Newer spans need none: their
// hour is not built before TOTALS_LAG_MS after its end. A write whose outcome
// is unknown stays in its mark, so the hour stays raw until that times out.
//
// A rebuild inserts the documents of an hour under a new version `v` and then
// deletes the other versions, inside a mark of its own. If its lease was lost
// meanwhile another refresher may have built the same hour: the mark then
// stays, and the hour is built again. So a slow refresher can neither double an
// hour nor bring back deleted spans.
//
// Some writes place no mark: those of an older version running beside or after
// this one, and those whose mark could not be written by a process that then
// ended. For them every refresh compares a few built hours with the spans and
// marks the ones that differ.

import { ObjectId, type Collection, type Db, type Document } from 'mongodb';
import { asQueryTimeout } from '../../core/errors.js';
import type { StaleSpan } from '../../core/log-volume.js';
import { encodeQuanta, quantumIndex } from './quanta.js';
import { RollupLedger, ServerClock, type RollupState } from './rollup-ledger.js';
import { rangesOf, SpanMarks, type MarkedRange, type MarkToken, type SpanMark } from './span-marks.js';
import { hourlyTotalsPipeline, SPAN_TIME_INDEX } from './span-source.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** An hour is built once the MongoDB server clock is this far past its end. */
export const TOTALS_LAG_MS = 10 * MINUTE;
/**
 * Spans newer than this (by the clock of the server) are written without a
 * mark. Safe while an insert takes less than TOTALS_LAG_MS minus this (5
 * minutes): the hour of such a span cannot be built before the span is there.
 */
export const FRESH_MS = 5 * MINUTE;
/**
 * A marked hour is rebuilt once its mark waits for this long, so an hour that
 * gets late spans all the time is rebuilt every few minutes and not at every run.
 */
const SETTLE_MS = 5 * MINUTE;
/** A changed hour is rebuilt once nobody changed it for this long, or when its first change waited CHANGE_MAX_MS. */
const CHANGE_QUIET_MS = 5 * MINUTE;
const CHANGE_MAX_MS = 30 * MINUTE;
/** Time budget of one refresh run; an hour under way is finished. */
const RUN_BUDGET_MS = 10_000;
/**
 * Server limit of one statement, below the 30 s after which the client gives up
 * on it (socketTimeoutMS) while the server goes on. Far below the lease too,
 * which is renewed between statements.
 */
export const STATEMENT_MS = 25_000;
/** A large hour is grouped in slices of about this many spans. */
const SLICE_SPANS = 200_000;
/** An hour with more spans than this counts as this many. */
const COUNT_LIMIT = 12_000_000;
const MIN_SLICE_MS = 1_000;
/**
 * Totals documents of an hour kept in memory to add the next slice to. Past it
 * they are written as they are: reads add up documents with the same
 * dimensions anyway.
 */
const MAX_PENDING_DOCS = 20_000;
export const WRITE_BATCH = 1_000;
/** Marks handled by one run, the longest waiting first. */
const MARKS_PER_RUN = 2_000;
/** The self check runs once a minute, for at most this long. */
const CHECK_EVERY_MS = 50_000;
const CHECK_BUDGET_MS = 2_000;
/** Of the hours of the last day one is checked per run; of the history as many as it takes to see all of it in this many runs. */
const CHECK_RECENT_HOURS = 24;
const CHECK_RUNS = 1_200;
/** How soon a mark that could not be written is tried again. */
const RETRY_MS = 10_000;

/**
 * A read takes the totals only when they save it real work: from about this
 * many spans in the built hours on, and with at least SPAN_TOTALS_MIN_RATIO
 * spans per totals document. Below, the spans answer about as fast or faster.
 */
export const SPAN_TOTALS_MIN_SPANS = 100_000;
export const SPAN_TOTALS_MIN_RATIO = 4;
/**
 * Most of a range read from the spans next to the totals. A mixed read groups
 * its raw part up to three times (top groups, group count, percentiles), so
 * with half of it raw it took up to twice as long as the spans alone. A tenth
 * still lets a day use the totals once the history is built: its cut first
 * hour and the hour or so behind the watermark are at most 9 percent of it.
 */
export const SPAN_TOTALS_MAX_RAW_SHARE = 0.1;
/** Both are judged by the newest spans of the range. */
const SAMPLE_SPANS = 10_000;
/**
 * Above this many projects the newest spans cannot be read in order from the
 * index (the planner sorts every key of the range): the totals are judged by
 * a bounded number of their own documents instead.
 */
const SAMPLE_PROJECTS = 50;
/** Server limit of each statement of worthReading. */
const DECIDE_MS = 2_000;

/** Before any span, and after any. */
export const BEGINNING = new Date(-8.64e15);
const END = new Date(8.64e15);

export const floorHour = (ms: number): number => Math.floor(ms / HOUR) * HOUR;
export const timeOf = (t: Date | string | number): number => new Date(t).getTime();

type Timed = { projectId: string; time: Date | string };

/** A totals document being built: its dimensions and hour, its measures, and its buckets and quanta by index. */
interface Building {
  id: Document;
  n: number;
  w: number;
  wd: number;
  mw: number;
  t: number;
  b: Map<number, number>;
  q: Map<number, number>;
}

/** What a writer announced. `token` null: its marks could not be written, and only this process knows of `ranges`. */
export interface Announced {
  token: MarkToken | null;
  ranges: MarkedRange[];
}

/** Prefix of the collections of the totals, and the field of the source collection their hours are cut by. */
export interface TotalsNames {
  name: string;
  time: 'time' | 'start_time';
}

/** The keeper of the span totals. trace-totals.ts keeps those of the traces by the same rules, with its own documents (writeHour, hourSums). */
export class MongoSpanTotals {
  readonly ledger: RollupLedger;
  readonly marks: SpanMarks;
  readonly clock: ServerClock;
  /** See SETTLE_MS (tests set 0). */
  settleMs = SETTLE_MS;
  /** See CHANGE_QUIET_MS (tests set it below 0). */
  quietMs = CHANGE_QUIET_MS;
  /** See SLICE_SPANS (tests make it small). */
  sliceSpans = SLICE_SPANS;
  /** Ranges this process could not mark: it reads them from the spans and goes on trying. `landed` once the write is over. */
  private readonly unmarked = new Map<MarkedRange, { landed: boolean }>();
  private retry: ReturnType<typeof setTimeout> | null = null;

  constructor(
    protected readonly db: Db,
    protected readonly spans: () => Collection,
    protected readonly readOpts: () => Document = () => ({}),
    protected readonly names: TotalsNames = { name: 'span_totals', time: 'time' },
  ) {
    this.ledger = new RollupLedger(db, `${names.name}_state`, readOpts);
    this.clock = new ServerClock(() => this.ledger.serverNow());
    this.marks = new SpanMarks(() => db.collection<SpanMark>(`${names.name}_dirty`), () => this.clock.now(), readOpts);
  }

  totals(): Collection {
    return this.db.collection(this.names.name);
  }

  async ensureIndexes(): Promise<void> {
    await this.totals().createIndex({ project_id: 1, time: 1, service_name: 1, operation_name: 1 }, { name: 'idx_totals_read' });
    await this.totals().createIndex({ time: 1 }, { name: 'idx_totals_time' });
    await this.marks.ensureIndexes();
  }

  /**
   * Forgets all totals, when writes happened that placed no marks. The state is
   * taken over first: from then on every read takes the spans, a refresher at
   * work cannot renew its lease, and none can start before the totals are gone.
   */
  async reset(): Promise<void> {
    const owner = `reset ${new ObjectId().toHexString()}`;
    if (!(await this.ledger.takeOver(owner, await this.ledger.serverNow()))) return;
    try {
      // Before 7.0 dropping a collection that is not there is an error.
      await this.totals().drop().catch(() => undefined);
      // Marks with a writer stay: a write or a rebuild still at work elsewhere
      // keeps its hour on the spans until it is over, and the first write of a
      // rebuild that lost its lease to this reset lands inside its own mark.
      await this.marks.col().deleteMany({ w: { $size: 0 } });
      await this.ensureIndexes();
    } finally {
      await this.ledger.free(owner);
    }
  }

  // --------------------------------------------------------------------------
  // Writers
  // --------------------------------------------------------------------------

  /**
   * Before inserting spans: marks the hours of those that are not fresh (none
   * for a real-time batch). Never fails: spans are stored whatever happens to
   * their marks (see `unmarked`).
   */
  async beforeInsert(spans: readonly Timed[]): Promise<Announced> {
    let ranges: MarkedRange[] = [];
    try {
      // Without the time of the server every span may be late.
      const before = (await this.clock.now().catch(() => Infinity)) - FRESH_MS;
      ranges = rangesOf(spans.map((s) => ({ projectId: s.projectId, time: timeOf(s.time) })).filter((s) => s.time < before));
      return { token: ranges.length > 0 ? await this.marks.enter(ranges) : null, ranges };
    } catch (err) {
      console.warn('[MongoDB] marking hours of the span totals failed; trying again until it works:', err);
      for (const range of ranges) this.unmarked.set(range, { landed: false });
      return { token: null, ranges };
    }
  }

  /**
   * Before deleting the spans of [from, to] (projects, or null for all). The
   * mark ends an hour or two from now: later hours are not built before the
   * delete is over, and a purge up to 2100 would stay marked. Fails when the
   * mark cannot be written: nothing is deleted then, and the caller repeats it.
   */
  async beforeDelete(projects: string[] | null, from: Date, to: Date): Promise<Announced> {
    const end = Math.min(floorHour(to.getTime()), floorHour(await this.clock.now()) + HOUR) + HOUR;
    const start = Math.max(floorHour(from.getTime()), BEGINNING.getTime());
    if (!(start < end)) return { token: null, ranges: [] };
    const ranges = (projects ?? [null]).map((p) => ({ p, from: new Date(start), to: new Date(end) }));
    return { token: await this.marks.enter(ranges), ranges };
  }

  /** After a write landed. A failure never changes its result: the marks time out and their hours are rebuilt. */
  async landed(write: Announced): Promise<void> {
    try {
      if (write.token) await this.marks.leave(write.token);
    } catch (err) {
      console.warn('[MongoDB] leaving the marks of the span totals failed; they time out and their hours are rebuilt:', err);
    }
    if (!write.token && write.ranges.length > 0) {
      for (const range of write.ranges) if (this.unmarked.has(range)) this.unmarked.set(range, { landed: true });
      await this.markAgain();
    }
  }

  /**
   * After a write whose outcome is unknown: the server may still be at it, so
   * its marks stay until they time out. Ranges without marks get theirs now,
   * since nothing else remembers them.
   */
  async uncertain(write: Announced): Promise<void> {
    if (!write.token) await this.landed(write);
  }

  /** Marks ranges that turned out to be touched by a write that has landed; this process remembers what it cannot mark. */
  protected async markLanded(ranges: MarkedRange[]): Promise<void> {
    for (const range of ranges) this.unmarked.set(range, { landed: true });
    await this.markAgain();
  }

  /** Marks what could not be marked before its write; what fails again stays, and is tried again later. */
  private async markAgain(): Promise<void> {
    const ranges = [...this.unmarked].filter(([, { landed }]) => landed).map(([range]) => range);
    if (ranges.length === 0) return;
    try {
      await this.marks.add(ranges);
      for (const range of ranges) this.unmarked.delete(range);
    } catch {
      if (this.unmarked.size > 10_000) {
        // Too many to remember one by one: everything is in doubt.
        this.unmarked.clear();
        this.unmarked.set({ p: null, from: BEGINNING, to: END }, { landed: true });
      }
      this.retry ??= setTimeout(() => {
        this.retry = null;
        void this.markAgain();
      }, RETRY_MS).unref();
    }
  }

  /**
   * Deletes the documents of `scope` in [from, to] of a collection, oldest
   * first and a stretch of time per statement: one statement over a large
   * project outlives the socket timeout of the client and goes on in the
   * server, unseen. The stretch follows the time a statement takes. `beat`
   * runs about every minute.
   */
  private async deletePieces(col: Collection, scope: Document, from: Date, to: Date, beat: () => Promise<void>, opts: Document = {}): Promise<number> {
    let deleted = 0;
    let stretch = 6 * HOUR;
    let beaten = performance.now();
    for (;;) {
      const oldest = await col
        .find({ ...scope, time: { $gte: from, $lte: to } }, { ...opts, projection: { _id: 0, time: 1 } })
        .sort({ time: 1 })
        .limit(1)
        .next();
      if (!oldest) return deleted;
      if (performance.now() - beaten > MINUTE) {
        await beat();
        beaten = performance.now();
      }
      const end = new Date(Math.min(to.getTime(), timeOf(oldest.time) + stretch));
      const started = performance.now();
      try {
        deleted += (await col.deleteMany({ ...scope, time: { $gte: oldest.time, $lte: end } }, { ...opts, maxTimeMS: STATEMENT_MS })).deletedCount;
      } catch (err) {
        if (!asQueryTimeout(err, STATEMENT_MS, 'mongodb')) throw err;
        // Out of time, with part of the stretch gone: go on with less.
        stretch = Math.max(MINUTE, stretch / 4);
        continue;
      }
      const took = performance.now() - started;
      if (took < 2_000) stretch *= 2;
      else if (took > 8_000) stretch = Math.max(MINUTE, stretch / 2);
    }
  }

  /** Tells that a long write is still going on. */
  protected async beat(write: Announced): Promise<void> {
    if (write.token) await this.marks.touch(write.token);
  }

  /** Deletes the spans of `scope` in [from, to] under the marks of `write`. */
  async deleteSpans(scope: Document, from: Date, to: Date, write: Announced, opts: Document): Promise<number> {
    return this.deletePieces(this.spans(), scope, from, to, () => this.beat(write), opts);
  }

  /**
   * After deleting the spans of [from, to]: the documents of the whole hours
   * inside it go at once, so a purged project leaves none of its names behind.
   * The hours at the ends are rebuilt by the next refreshes.
   */
  async deleteWholeHours(scope: Document, from: Date, to: Date, write: Announced): Promise<void> {
    const last = new Date(Math.max(BEGINNING.getTime(), to.getTime() - HOUR + 1));
    await this.deletePieces(this.totals(), scope, from, last, () => this.beat(write));
  }

  // --------------------------------------------------------------------------
  // Readers
  // --------------------------------------------------------------------------

  /**
   * Spans of time the totals must not answer for: outside [floor, watermark),
   * and every mark of the projects. `epoch` names the totals they were read
   * with (see stillValid).
   */
  async staleSpans(projects: string[], from: Date, to: Date): Promise<{ stale: StaleSpan[]; epoch: string }> {
    const [state, marks] = await Promise.all([this.ledger.state(), this.marks.touching(projects, from, to)]);
    const epoch = String(state?.epoch ?? '');
    if (!state?.watermark || !state.floor) return { stale: [[-Infinity, Infinity]], epoch };
    const own = [...this.unmarked.keys()].filter((r) => r.p === null || projects.includes(r.p));
    return {
      stale: [
        [-Infinity, state.floor.getTime() - 1],
        [state.watermark.getTime(), Infinity],
        ...[...marks, ...own].map((m): StaleSpan => [m.from.getTime(), m.to.getTime() - 1]),
      ],
      epoch,
    };
  }

  /**
   * Whether totals read under `epoch` were still there all along: a reset
   * (which renews the epoch) in the middle of a read may have dropped them,
   * and a dropped document reads as zero.
   */
  async stillValid(epoch: string): Promise<boolean> {
    const state = await this.ledger.state();
    return state?.watermark !== undefined && String(state.epoch ?? '') === epoch;
  }

  /** Whether the totals of [from, to) save work (see SPAN_TOTALS_MIN_SPANS), at the cost of a few thousand index entries. */
  async worthReading(projects: string[], from: Date, to: Date, minSpans: number): Promise<boolean> {
    if (minSpans <= 0) return true;
    const opts = { ...this.readOpts(), maxTimeMS: DECIDE_MS };
    const scope = { project_id: { $in: projects } };
    if (projects.length > SAMPLE_PROJECTS) {
      // Enough documents to hold minSpans at the least ratio: when they hold
      // fewer spans, either there are not enough or they are too thin.
      const documents = Math.ceil(minSpans / SPAN_TOTALS_MIN_RATIO);
      const [sums] = await this.totals()
        .aggregate([{ $match: { ...scope, time: { $gte: from, $lt: to } } }, { $limit: documents }, { $group: { _id: null, n: { $sum: '$n' }, d: { $sum: 1 } } }], opts)
        .toArray();
      return Number(sums?.n ?? 0) >= minSpans && Number(sums.n) >= SPAN_TOTALS_MIN_RATIO * Number(sums.d);
    }
    const sample = Math.min(SAMPLE_SPANS, minSpans);
    const last = await this.spans()
      .find({ ...scope, time: { $gte: from, $lt: to } }, { ...opts, projection: { _id: 0, time: 1 } })
      .sort({ time: -1 })
      .skip(sample - 1)
      .limit(1)
      .next();
    if (!last) return false;
    const since = timeOf(last.time);
    const spans = (sample * (to.getTime() - from.getTime())) / Math.max(1, to.getTime() - since);
    if (spans < minSpans) return false;
    const enough = Math.floor(sample / SPAN_TOTALS_MIN_RATIO);
    const documents = await this.totals().countDocuments({ ...scope, time: { $gte: new Date(floorHour(since)), $lt: to } }, { ...opts, limit: enough + 1 });
    return documents <= enough;
  }

  // --------------------------------------------------------------------------
  // Refresher
  // --------------------------------------------------------------------------

  /** Builds one hour (one project or all) from the spans; false when the lease was lost, and the hour stays marked. */
  private async rebuild(owner: string, p: string | null, hour: number): Promise<boolean> {
    const [from, to] = [new Date(hour), new Date(hour + HOUR)];
    const scope: Document = { ...(p !== null ? { project_id: p } : {}), [this.names.time]: { $gte: from, $lt: to } };
    const own = await this.marks.enter([{ p, from, to }], true);
    const v = new ObjectId();
    /** Between any two steps: the lease and the mark live on, or this rebuild is over. */
    const goesOn = async (): Promise<boolean> => {
      if (await this.ledger.renew(owner)) {
        await this.marks.touch(own);
        return true;
      }
      await this.marks.leave(own);
      return false;
    };
    if (!(await this.writeHour(scope, hour, v, goesOn))) return false;
    for (;;) {
      if (!(await goesOn())) return false;
      try {
        await this.totals().deleteMany({ ...(p !== null ? { project_id: p } : {}), time: { $gte: from, $lt: to }, v: { $ne: v } }, { maxTimeMS: STATEMENT_MS });
        break;
      } catch (err) {
        if (!asQueryTimeout(err, STATEMENT_MS, 'mongodb')) throw err;
      }
    }
    if (!(await goesOn())) return false;
    await this.marks.withdraw(own);
    return true;
  }

  /** Inserts the documents of an hour of `scope` under the version `v`; false as soon as `goesOn` says so. */
  protected async writeHour(scope: Document, hour: number, v: ObjectId, goesOn: () => Promise<boolean>): Promise<boolean> {
    const pending = new Map<string, Building>();
    const flush = async (): Promise<boolean> => {
      const docs = [...pending.values()].map(({ id, b, q, ...measures }) => ({
        ...id,
        ...measures,
        b: [...b].map(([index, w]) => ({ b: index, w })),
        q: encodeQuanta(q),
        v,
      }));
      pending.clear();
      for (let i = 0; i < docs.length; i += WRITE_BATCH) {
        // Every batch, the first one too: a rebuild that lost its lease must write nothing more.
        if (!(await goesOn())) return false;
        await this.totals().insertMany(docs.slice(i, i + WRITE_BATCH), { ordered: false });
      }
      return true;
    };

    const spans = await this.spans().countDocuments(scope, { limit: COUNT_LIMIT, maxTimeMS: STATEMENT_MS }).catch((err) => {
      if (asQueryTimeout(err, STATEMENT_MS, 'mongodb')) return COUNT_LIMIT;
      throw err;
    });
    let sliceMs = Math.ceil(HOUR / Math.max(1, Math.ceil(spans / this.sliceSpans)));
    for (let at = hour; at < hour + HOUR; ) {
      const end = Math.min(at + sliceMs, hour + HOUR);
      let rows: Document[];
      try {
        // Whole before any of it counts: a slice that runs out of time is grouped again.
        rows = await this.spans()
          .aggregate(hourlyTotalsPipeline({ ...scope, time: { $gte: new Date(at), $lt: new Date(end) } }), { allowDiskUse: true, maxTimeMS: STATEMENT_MS })
          .toArray();
      } catch (err) {
        if (!asQueryTimeout(err, STATEMENT_MS, 'mongodb') || end - at <= MIN_SLICE_MS) throw err;
        sliceMs = Math.max(MIN_SLICE_MS, Math.ceil((end - at) / 4));
        if (!(await goesOn())) return false;
        continue;
      }
      for (const row of rows) addSlice(pending, row);
      at = end;
      if (at < hour + HOUR && !(await goesOn())) return false;
      if (pending.size >= MAX_PENDING_DOCS && !(await flush())) return false;
    }
    return flush();
  }

  /** The newest hour of [from, to) with a span or with totals (one project or all), null when there is none. */
  private async newestHour(p: string | null, from: Date, to: Date): Promise<number | null> {
    const newest = async (col: Collection, time: string): Promise<number> => {
      const scope = { ...(p !== null ? { project_id: p } : {}), [time]: { $gte: from, $lt: to } };
      const doc = await col.find(scope, { projection: { _id: 0, [time]: 1 } }).sort({ [time]: -1 }).limit(1).next();
      return doc ? floorHour(timeOf(doc[time])) : -Infinity;
    };
    const hour = Math.max(...(await Promise.all([newest(this.spans(), this.names.time), newest(this.totals(), 'time')])));
    return Number.isFinite(hour) ? hour : null;
  }

  /**
   * Rebuilds the hours of the marks that waited long enough, inside [floor,
   * watermark): the others are built after these marks were read. True when
   * none is left, false when out of time, null when the lease is lost.
   */
  private async rebuildMarked(owner: string, floor: number, watermark: number, deadline: number): Promise<boolean | null> {
    const now = await this.clock.now();
    const due = await this.marks.due(new Date(now - this.settleMs), new Date(now - this.quietMs), new Date(now - CHANGE_MAX_MS), MARKS_PER_RUN);
    /** Hours rebuilt by this call, after every mark of it was read: overlapping marks share them. */
    const rebuilt = new Set<string>();
    for (const mark of due) {
      const started = new Date(await this.clock.now());
      const from = new Date(Math.max(floor, mark.from.getTime()));
      let to = Math.min(watermark, (mark.done ?? mark.to).getTime());
      while (to > from.getTime()) {
        const hour = await this.newestHour(mark.p, from, new Date(to));
        if (hour === null) break;
        if (!rebuilt.has(`*${hour}`) && !rebuilt.has(`${mark.p ?? '*'}${hour}`)) {
          if (performance.now() > deadline) {
            await this.marks.progress(mark, new Date(to));
            return false;
          }
          if (!(await this.rebuild(owner, mark.p, hour))) return null;
          rebuilt.add(`${mark.p ?? '*'}${hour}`);
        }
        to = hour;
      }
      // With the lease still held, the range this call was given is the true one.
      if (!(await this.ledger.renew(owner))) return null;
      await this.marks.clear(mark, started);
    }
    return due.length < MARKS_PER_RUN;
  }

  /**
   * Compares the stored spans of some built hours with their totals, per
   * project: the number of spans and the sum of their times, both read from the
   * index alone. Hours that differ are marked as due. One hour of the last day
   * per run, and as many of the history as it takes to see all of it in a day.
   */
  private async selfCheck(owner: string, state: RollupState, floor: number, watermark: number, now: number): Promise<void> {
    if (state.checkedAt && now - state.checkedAt.getTime() < CHECK_EVERY_MS) return;
    const deadline = performance.now() + CHECK_BUDGET_MS;
    const projects = new Set([...(await this.spans().distinct('project_id')), ...(await this.totals().distinct('project_id'))] as string[]);

    const oldestRecent = Math.max(floor, watermark - CHECK_RECENT_HOURS * HOUR);
    let recent = (state.checkedRecent?.getTime() ?? watermark) - HOUR;
    if (recent < oldestRecent || recent >= watermark) recent = watermark - HOUR;
    if (recent >= floor) await this.checkOrSkip([...projects], recent);

    const oldest = await this.spans().find({}, { projection: { _id: 0, [this.names.time]: 1 } }).sort({ [this.names.time]: 1 }).limit(1).next();
    const hours = oldest ? (watermark - Math.max(floor, timeOf(oldest[this.names.time]))) / HOUR : 0;
    let past = Math.min(watermark, state.checkedPast?.getTime() ?? watermark);
    for (let left = Math.max(1, Math.ceil(hours / CHECK_RUNS)); left > 0 && performance.now() < deadline; left--) {
      const hour = await this.newestHour(null, new Date(floor), new Date(past));
      // At the end, again from the newest hour at the next run.
      past = hour ?? watermark;
      if (hour === null) break;
      await this.checkOrSkip([...projects], hour);
    }
    await this.ledger.advance(owner, { checkedAt: new Date(now), checkedRecent: new Date(recent), checkedPast: new Date(past) });
  }

  /** An hour that cannot be checked (too large, gone wrong) is left for the next pass; the check goes on. */
  private async checkOrSkip(projects: string[], hour: number): Promise<void> {
    try {
      await this.checkHour(projects, hour);
    } catch (err) {
      // BadValue: the index of the hint is still being built; that stops the check (see refresh).
      if ((err as { code?: unknown }).code === 2) throw err;
      console.warn(`[MongoDB] the self check of the span totals skips ${new Date(hour).toISOString()}:`, err);
    }
  }

  private async checkHour(projects: string[], hour: number): Promise<void> {
    const [from, to] = [new Date(hour), new Date(hour + HOUR)];
    const { stored: spans, totals } = await this.hourSums(projects, from, to);
    const differ = projects.filter((p) => spans.get(p) !== totals.get(p));
    if (differ.length === 0) return;
    const marked = await this.marks.touching(differ, from, new Date(hour + HOUR - 1));
    const known = new Set(marked.map((m) => m.p));
    if (known.has(null)) return;
    // Waiting like any other mark: a read that chose its hours before this one
    // could count an hour twice while it is rebuilt.
    await this.marks.add(differ.filter((p) => !known.has(p)).map((p) => ({ p, from, to })));
  }

  /** What the self check compares, per project: from the source, then from the totals. */
  protected async hourSums(projects: string[], from: Date, to: Date): Promise<{ stored: Map<string, string>; totals: Map<string, string> }> {
    const range = { $gte: from, $lt: to };
    const sums = async (col: Collection, n: unknown, t: unknown, hint?: string): Promise<Map<string, string>> => {
      const rows = await col
        .aggregate(
          [{ $match: { project_id: { $in: projects }, time: range } }, { $group: { _id: '$project_id', n: { $sum: n }, t: { $sum: t } } }],
          { maxTimeMS: STATEMENT_MS, ...(hint ? { hint } : {}) },
        )
        .toArray();
      return new Map(rows.map((r) => [String(r._id), `${Number(r.n)} ${Number(r.t)}`]));
    };
    // The spans first: one written in between makes a difference that is not there, never hides one.
    const stored = await sums(this.spans(), 1, { $subtract: ['$time', from] }, SPAN_TIME_INDEX);
    const totals = await sums(this.totals(), '$n', '$t');
    return { stored, totals };
  }

  /**
   * One refresh run within a time budget: an hour that ended, the self check,
   * the hours changed since they were built, the other hours that ended, then
   * the history, newest hour first. Resolves true when nothing is left to do now
   * (or another process is doing it). `nowOverride` replaces the server clock
   * for the watermark (tests).
   */
  async refresh(nowOverride?: number): Promise<boolean> {
    const deadline = performance.now() + RUN_BUDGET_MS;
    await this.markAgain();
    const started = await this.ledger.serverNow();
    // Hours outside the built range are built after the write of a mark that
    // was there before the range was read, whoever builds them: such a mark is
    // not needed. Listed after the lease, a mark could be younger than the range
    // this process believes in. Not by time stamps: server clocks step back.
    const before = await this.ledger.state();
    const outside = before?.floor && before.watermark ? await this.marks.outside(before.floor, before.watermark, MARKS_PER_RUN) : [];
    const lease = await this.ledger.acquire(started);
    if (!lease) return true;
    const { owner, state } = lease;
    try {
      const target = floorHour((nowOverride ?? started) - TOTALS_LAG_MS);
      const begun = state.watermark !== undefined && state.floor !== undefined;
      let watermark = begun ? state.watermark!.getTime() : target;
      let floor = begun ? state.floor!.getTime() : target;
      if (!begun && !(await this.ledger.advance(owner, { watermark: new Date(target), floor: new Date(target) }))) return true;
      await this.marks.drop(outside.filter((m) => m.from.getTime() >= watermark || m.to.getTime() <= floor));

      const buildNext = async (): Promise<boolean> => {
        if (!(await this.rebuild(owner, null, watermark))) return false;
        const next = new Date(watermark + HOUR);
        if (!(await this.ledger.advance(owner, { watermark: next }, { watermark: new Date(watermark) }))) return false;
        watermark = next.getTime();
        return true;
      };
      // One at every run, so slow marked hours cannot hold back the clock.
      if (watermark < target && !(await buildNext())) return true;
      try {
        await this.selfCheck(owner, state, floor, watermark, started);
      } catch (err) {
        // BadValue: the index of the hint is still being built.
        if ((err as { code?: unknown }).code !== 2) console.warn('[MongoDB] the self check of the span totals failed; the next refresh tries again:', err);
      }
      const done = await this.rebuildMarked(owner, floor, watermark, performance.now() + RUN_BUDGET_MS / 2);
      if (done === null) return true;

      while (watermark < target) {
        if (performance.now() > deadline) return false;
        if (!(await buildNext())) return true;
      }
      while (floor > BEGINNING.getTime()) {
        if (performance.now() > deadline) return false;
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

/** Adds a row of hourlyTotalsPipeline to the documents being built. */
function addSlice(pending: Map<string, Building>, row: Document): void {
  const id = row._id as Document;
  const key = JSON.stringify(id);
  let doc = pending.get(key);
  if (!doc) {
    doc = { id, n: 0, w: 0, wd: 0, mw: 0, t: 0, b: new Map(), q: new Map() };
    pending.set(key, doc);
  }
  doc.n += Number(row.n);
  doc.w += Number(row.w);
  doc.wd += Number(row.wd);
  doc.mw = Math.max(doc.mw, Number(row.mw));
  doc.t += Number(row.t);
  for (const e of row.q as { b: number; q: number; n: number; w: number }[]) {
    doc.b.set(Number(e.b), (doc.b.get(Number(e.b)) ?? 0) + Number(e.w));
    const index = quantumIndex(Number(e.q));
    doc.q.set(index, (doc.q.get(index) ?? 0) + Number(e.n));
  }
}
