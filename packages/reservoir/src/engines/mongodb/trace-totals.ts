// ============================================================================
// MongoDB hourly trace totals
// ============================================================================
// The total of the trace list, the facets, the volume and the stats of a long
// range read every trace of it. This keeps, in `trace_totals`, documents per
// start hour, project, service, root service, root operation and error, and the
// same for all operations together (`detail` false) for the reads that do not
// ask for one:
//
//   n       traces                   spans   sum of their span counts
//   ms      sum of their durations   max_ms  longest duration
//
// Which hours a read may take from them, how they are built, marked and
// checked is what span-totals.ts does for the spans. What differs is the
// writer: a summary is rewritten by every batch with some of its spans, and
// moves when an earlier span arrives. The hours a batch changes are therefore
// those its traces are in before the write, and any hour they were in until
// it was over, which other writers may have moved them through meanwhile. An
// update that moves a summary leaves that trail in it (`left_starts`), and a
// batch looks at the summaries before it writes, and after it at those that
// were there already.

import { MongoBulkWriteError, type AnyBulkWriteOperation, type BulkWriteOptions, type Collection, type Db, type Document, type ObjectId } from 'mongodb';
import { asQueryTimeout } from '../../core/errors.js';
import { splitByStaleMinutes, type VolumeRange } from '../../core/log-volume.js';
import { SPAN_TOTALS_MIN_RANGE_MS } from '../../core/duration-quantum.js';
import type { TraceQueryParams, TraceRecord, TraceVolumeParams } from '../../core/types.js';
import { bucketStartMs, buildTraceFilter, isTraceSpanMatchActive, ROOT_SERVICE_EXPR, type TraceFacetKind } from './apm-queries.js';
import { BEGINNING, floorHour, FRESH_MS, MongoSpanTotals, SPAN_TOTALS_MAX_RAW_SHARE, STATEMENT_MS, timeOf, WRITE_BATCH, type Announced } from './span-totals.js';

const HOUR = 3_600_000;
/**
 * A read takes the totals only when they save it real work: from this many
 * traces in the built hours of its range on, with at least
 * TRACE_TOTALS_MIN_RATIO traces per document of operations, and with most of
 * the range built (SPAN_TOTALS_MAX_RAW_SHARE). Below, the traces answer about
 * as fast.
 */
export const TRACE_TOTALS_MIN_TRACES = 100_000;
export const TRACE_TOTALS_MIN_RATIO = 2;
/** Both are judged by the newest traces of the range. */
const SAMPLE_TRACES = 10_000;
/** How long the decision for a range holds, so that the reads of one page agree. */
const WORTH_CACHE_MS = 60_000;
const FAILED: Document = { $eq: ['$error', true] };

/** Start and trail of a stored summary. */
interface Place {
  start: number;
  left: number[];
}

const keyOf = (projectId: string, traceId: string): string => `${projectId}|${traceId}`;

/**
 * `left_starts` in the update of upsertTraces: the starts a summary had
 * before, `start` being the start of the batch. The starts and not their
 * hours: the hour of a date in an update expression cost more than the rest of
 * the update together (36 ms more for a batch of 200).
 */
export function leftStartsExpr(start: Date): Document {
  return { $cond: [{ $lt: [start, '$start_time'] }, { $concatArrays: [{ $ifNull: ['$left_starts', []] }, ['$start_time']] }, '$left_starts'] };
}

export class MongoTraceTotals extends MongoSpanTotals {
  constructor(db: Db, traces: () => Collection, readOpts: () => Document = () => ({})) {
    super(db, traces, readOpts, { name: 'trace_totals', time: 'start_time' });
  }

  override async ensureIndexes(): Promise<void> {
    await this.totals().createIndex({ project_id: 1, detail: 1, time: 1 }, { name: 'idx_totals_read' });
    await this.totals().createIndex({ time: 1 }, { name: 'idx_totals_time' });
    await this.marks.ensureIndexes();
  }

  private sourceReady = false;

  /**
   * Building and checking look for traces of all projects by their start. On a
   * large collection that index takes longer than the client waits for it:
   * nothing is built until the server has said that it is there.
   */
  override async refresh(nowOverride?: number): Promise<boolean> {
    if (!this.sourceReady) {
      try {
        await this.spans().createIndex({ start_time: 1 }, { name: 'idx_trace_start' });
        this.sourceReady = true;
      } catch {
        return true;
      }
    }
    try {
      await this.dropEmptyHours();
    } catch (err) {
      console.warn('[MongoDB] trace totals of deleted traces are left to their rebuild:', err);
    }
    return super.refresh(nowOverride);
  }

  /**
   * Removes the totals of marked hours whose project has no trace left in
   * them, without waiting for the quiet period: a purge must not leave names
   * behind for minutes, when a build that read the traces before the delete
   * wrote its documents after it. Such an hour is read from the traces anyway
   * while it is marked, and has nothing to count twice.
   */
  /** Tests: runs between finding no trace in an hour and removing its totals. */
  afterLook?: () => Promise<void>;

  private async dropEmptyHours(): Promise<void> {
    const marks = await this.marks.col().find({ p: { $ne: null } }, { projection: { _id: 0, p: 1, from: 1, to: 1 } }).limit(1_000).toArray();
    for (const { p, from, to } of marks) {
      const scope = { project_id: p, time: { $gte: from, $lt: to } };
      // The versions there before the look: a trace that lands after it is built into another version, which stays.
      const versions = await this.totals().distinct('v', scope);
      if (versions.length === 0) continue;
      if (await this.spans().findOne({ project_id: p, start_time: { $gte: from, $lt: to } }, { projection: { _id: 1 } })) continue;
      await this.afterLook?.();
      await this.totals().deleteMany({ ...scope, v: { $in: versions } }, { maxTimeMS: STATEMENT_MS });
    }
  }

  // --------------------------------------------------------------------------
  // Writers
  // --------------------------------------------------------------------------

  private async places(traces: TraceRecord[]): Promise<Map<string, Place>> {
    const docs = await this.spans()
      .find(
        { trace_id: { $in: traces.map((t) => t.traceId) }, project_id: { $in: [...new Set(traces.map((t) => t.projectId))] } },
        { projection: { _id: 0, trace_id: 1, project_id: 1, start_time: 1, left_starts: 1 }, batchSize: traces.length + 1 },
      )
      .toArray();
    return new Map(docs.map((d) => [keyOf(d.project_id, d.trace_id), { start: timeOf(d.start_time), left: ((d.left_starts ?? []) as Date[]).map(timeOf) }]));
  }

  /**
   * Merges `traces` (each once) into their stored summaries, with the hours
   * they touch marked. `op` is the update of one; with `trail` it also writes
   * leftStartsExpr.
   */
  async upsert(
    traces: TraceRecord[],
    op: (trace: TraceRecord, trail: boolean) => AnyBulkWriteOperation<Document>,
    durable: Pick<BulkWriteOptions, 'writeConcern'> = {},
  ): Promise<void> {
    // Without it the hours are all taken from the second look.
    const before = await this.places(traces).catch(() => new Map<string, Place>());
    // From here on no hour is built before this batch is over, see FRESH_MS.
    const open = floorHour((await this.clock.now().catch(() => Infinity)) - FRESH_MS);
    const touched: { projectId: string; time: Date }[] = [];
    const ops = traces.map((t) => {
      const start = before.get(keyOf(t.projectId, t.traceId))?.start ?? Infinity;
      const own = t.startTime.getTime();
      if (start !== Infinity) touched.push({ projectId: t.projectId, time: new Date(start) });
      if (own < start) touched.push({ projectId: t.projectId, time: t.startTime });
      // A start only ever gets earlier: most batches cannot move a summary out of an hour that may be built.
      return op(t, own < start && own < open);
    });
    const write = await this.beforeInsert(touched);
    let inserted: Record<number, unknown> = {};
    try {
      inserted = (await this.spans().bulkWrite(ops, { ...durable, ordered: false })).upsertedIds;
    } catch (err) {
      const answered = err instanceof MongoBulkWriteError;
      if (answered) await this.markMoved(traces, before, touched);
      await (answered ? this.landed(write) : this.uncertain(write));
      throw err;
    }
    // A summary this batch created was nowhere before.
    await this.markMoved(traces.filter((_, i) => !(i in inserted)), before, touched);
    await this.landed(write);
  }

  /** Marks the hours other writers took the traces through between the two looks, when there are any. Never fails. */
  private async markMoved(traces: TraceRecord[], before: Map<string, Place>, touched: { projectId: string; time: Date }[]): Promise<void> {
    if (traces.length === 0) return;
    const ranges = new Map<string, { p: string; from: Date; to: Date }>();
    try {
      const marked = new Set(touched.map((t) => `${t.projectId}|${floorHour(t.time.getTime())}`));
      const after = await this.places(traces);
      const fresh = floorHour((await this.clock.now()) - FRESH_MS);
      for (const t of traces) {
        const key = keyOf(t.projectId, t.traceId);
        const place = after.get(key);
        if (!place) continue;
        const known = new Set(before.get(key)?.left);
        for (const hour of [place.start, ...place.left.filter((s) => !known.has(s))].map(floorHour)) {
          const id = `${t.projectId}|${hour}`;
          if (hour <= fresh && !marked.has(id)) ranges.set(id, { p: t.projectId, from: new Date(hour), to: new Date(hour + HOUR) });
        }
      }
    } catch (err) {
      console.warn('[MongoDB] the hours changed by a batch of traces are not known; all hours of its projects are built again:', err);
      const to = new Date(floorHour(Date.now()) + 2 * HOUR);
      for (const p of new Set(traces.map((t) => t.projectId))) ranges.set(p, { p, from: BEGINNING, to });
    }
    if (ranges.size > 0) await this.markLanded([...ranges.values()]);
  }

  /**
   * Deletes the traces of the projects (null for all) that end in [from, to],
   * a stretch of time per statement: one statement over a large project
   * outlives the socket timeout of the client and goes on in the server,
   * unseen. Traces start at any time before they end, so every hour up to `to`
   * is marked; its totals go, and the hours with traces left are built again.
   */
  async deleteTraces(projects: string[] | null, from: Date, to: Date, marked: boolean, opts: Document): Promise<number> {
    const write: Announced = marked ? await this.beforeDelete(projects, BEGINNING, to) : { token: null, ranges: [] };
    const scope: Document = projects !== null ? { project_id: { $in: projects } } : {};
    const ends = { $gte: from, $lte: to };
    // The index that finds the next ones: by start for projects, by end for all.
    const [field, filter] = projects !== null ? ['start_time', { ...scope, end_time: ends }] : ['end_time', scope];
    let deleted = 0;
    let stretch = 6 * HOUR;
    let since = projects !== null ? BEGINNING : from;
    let beaten = performance.now();
    for (;;) {
      const oldest = await this.spans()
        .find({ ...filter, [field]: { $gte: since, $lte: to } }, { ...opts, projection: { _id: 0, [field]: 1 } })
        .sort({ [field]: 1 })
        .limit(1)
        .next();
      if (!oldest) break;
      if (performance.now() - beaten > 60_000) {
        await this.beat(write);
        beaten = performance.now();
      }
      since = oldest[field] as Date;
      const end = new Date(Math.min(to.getTime(), since.getTime() + stretch));
      const started = performance.now();
      try {
        deleted += (await this.spans().deleteMany({ ...filter, [field]: { $gte: since, $lte: end } }, { ...opts, maxTimeMS: STATEMENT_MS })).deletedCount;
      } catch (err) {
        if (!asQueryTimeout(err, STATEMENT_MS, 'mongodb')) throw err;
        // Out of time, with part of the stretch gone: go on with less.
        stretch = Math.max(60_000, stretch / 4);
        continue;
      }
      since = end;
      const took = performance.now() - started;
      if (took < 2_000) stretch *= 2;
      else if (took > 8_000) stretch = Math.max(60_000, stretch / 2);
    }
    if (marked) {
      await this.deleteWholeHours(scope, BEGINNING, to, write);
      await this.landed(write);
    }
    return deleted;
  }

  // --------------------------------------------------------------------------
  // Refresher
  // --------------------------------------------------------------------------

  protected override async writeHour(scope: Document, hour: number, v: ObjectId, goesOn: () => Promise<boolean>): Promise<boolean> {
    const rows = await this.spans()
      .aggregate(
        [
          { $match: scope },
          {
            $group: {
              _id: {
                project_id: '$project_id',
                service_name: { $ifNull: ['$service_name', null] },
                root_service_name: { $ifNull: [ROOT_SERVICE_EXPR, null] },
                root_operation_name: { $ifNull: ['$root_operation_name', null] },
                error: FAILED,
              },
              ...SUMS_OF_TRACES,
            },
          },
        ],
        { allowDiskUse: true, maxTimeMS: STATEMENT_MS },
      )
      .toArray();
    const details = rows.map(({ _id, ...sums }) => ({ ..._id, ...sums, time: new Date(hour), detail: true, v }) as TotalsDoc);
    const all = new Map<string, TotalsDoc>();
    for (const d of details) {
      const key = JSON.stringify([d.project_id, d.service_name, d.root_service_name, d.error]);
      const sum = all.get(key);
      if (!sum) all.set(key, { ...d, root_operation_name: null, detail: false });
      else {
        sum.n += d.n;
        sum.spans += d.spans;
        sum.ms += d.ms;
        sum.max_ms = Math.max(sum.max_ms, d.max_ms);
      }
    }
    const docs = [...details, ...all.values()];
    for (let i = 0; i < docs.length; i += WRITE_BATCH) {
      // Every batch, the first one too: a rebuild that lost its lease must write nothing more.
      if (!(await goesOn())) return false;
      await this.totals().insertMany(docs.slice(i, i + WRITE_BATCH), { ordered: false });
    }
    return true;
  }

  /** Every batch adds to the span count of its traces, so no missed write leaves all the sums as they were. */
  protected override async hourSums(projects: string[], from: Date, to: Date): Promise<{ stored: Map<string, string>; totals: Map<string, string> }> {
    const range = { $gte: from, $lt: to };
    const sums = async (col: Collection, match: Document, of: Document, failed: Document): Promise<Map<string, string>> => {
      const rows = await col
        .aggregate([{ $match: { project_id: { $in: projects }, ...match } }, { $group: { _id: '$project_id', ...of, failed } }], { maxTimeMS: STATEMENT_MS })
        .toArray();
      return new Map(rows.map((r) => [String(r._id), [r.n, r.spans, r.ms, r.max_ms, r.failed].map(Number).join(' ')]));
    };
    // The traces first: one written in between makes a difference that is not there, never hides one.
    const stored = await sums(this.spans(), { start_time: range }, SUMS_OF_TRACES, { $sum: { $cond: [FAILED, 1, 0] } });
    const totals = await sums(this.totals(), { detail: true, time: range }, SUMS_OF_TOTALS, { $sum: { $cond: [FAILED, '$n', 0] } });
    return { stored, totals };
  }

  // --------------------------------------------------------------------------
  // Readers
  // --------------------------------------------------------------------------

  /** What a read takes from the totals and what from the traces; null when the traces have to answer all of it. */
  /**
   * What a read takes from the totals and what from the traces; null when the
   * traces have to answer all of it, or would answer as fast. Whether the
   * totals are worth it is decided once for the reads of a page
   * (WORTH_CACHE_MS), so that they agree.
   *
   * The marks are read before the read itself, and a standalone server has no
   * snapshot for both: a summary that moves between hours in that moment can
   * be counted twice or not at all by that one response.
   */
  async split(p: TraceQueryParams & { bucketSeconds?: number }, minTraces = TRACE_TOTALS_MIN_TRACES): Promise<TraceSplit | null> {
    if (!traceTotalsCanAnswer(p)) return null;
    const projects = [p.projectId ?? []].flat();
    const key = JSON.stringify([[...projects].sort(), Math.floor(p.from.getTime() / 60_000), Math.floor(p.to.getTime() / 60_000)]);
    const now = Date.now();
    const known = this.worthFor.get(key);
    const decided = known && now - known.at < WORTH_CACHE_MS ? known.worth : undefined;
    if (decided === false) return null;
    const { stale, epoch } = await this.staleSpans(projects, p.from, p.to);
    const { aggregate, raw } = splitByStaleMinutes({ from: p.from, to: p.to }, stale, HOUR);
    if (aggregate.length === 0) return null;
    if (decided === undefined) {
      const rawMs = raw.reduce((sum, r) => sum + r.to.getTime() - r.from.getTime(), 0);
      const worth =
        minTraces <= 0 ||
        (rawMs <= SPAN_TOTALS_MAX_RAW_SHARE * (p.to.getTime() - p.from.getTime()) &&
          (await this.tracesWorthReading(projects, aggregate[0].from, aggregate[aggregate.length - 1].to, minTraces)));
      if (this.worthFor.size > 1_000) this.worthFor.clear();
      this.worthFor.set(key, { worth, at: now });
      if (!worth) return null;
    }
    return { built: aggregate, raw, epoch };
  }

  private readonly worthFor = new Map<string, { worth: boolean; at: number }>();

  /** worthReading for the traces, at the cost of a few thousand index entries. */
  private async tracesWorthReading(projects: string[], from: Date, to: Date, minTraces: number): Promise<boolean> {
    const sample = Math.min(SAMPLE_TRACES, minTraces);
    const scope = { project_id: { $in: projects } };
    const last = await this.spans()
      .find({ ...scope, start_time: { $gte: from, $lt: to } }, { projection: { _id: 0, start_time: 1 } })
      .sort({ start_time: -1 })
      .skip(sample - 1)
      .limit(1)
      .next();
    if (!last) return false;
    const since = timeOf(last.start_time);
    const traces = (sample * (to.getTime() - from.getTime())) / Math.max(1, to.getTime() - since);
    if (traces < minTraces) return false;
    const enough = Math.floor(sample / TRACE_TOTALS_MIN_RATIO);
    const documents = await this.totals().countDocuments({ ...scope, detail: true, time: { $gte: new Date(floorHour(since)), $lt: to } }, { limit: enough + 1 });
    return documents <= enough;
  }
}

interface TotalsDoc extends Document {
  n: number;
  spans: number;
  ms: number;
  max_ms: number;
}

const SUMS_OF_TRACES: Document = {
  n: { $sum: 1 },
  spans: { $sum: '$span_count' },
  ms: { $sum: '$duration_ms' },
  max_ms: { $max: '$duration_ms' },
};

const SUMS_OF_TOTALS: Document = { n: { $sum: '$n' }, spans: { $sum: '$spans' }, ms: { $sum: '$ms' }, max_ms: { $max: '$max_ms' } };

// ----------------------------------------------------------------------------
// Pipelines
// ----------------------------------------------------------------------------

export interface TraceSplit {
  built: { from: Date; to: Date }[];
  raw: VolumeRange[];
  /** The totals the hours were chosen with: a read checks after it ends that a reset has not dropped them (stillValid). */
  epoch: string;
}

/** Whether the totals know every filter and bucket of a read over a long range. */
export function traceTotalsCanAnswer(p: TraceQueryParams & { bucketSeconds?: number }): boolean {
  return (
    [p.projectId ?? []].flat().length > 0 && !p.organizationId?.length && !isTraceSpanMatchActive(p) &&
    p.minDurationMs === undefined && p.maxDurationMs === undefined && !p.durationComparisons?.length && !p.spanCountComparisons?.length &&
    p.to.getTime() - p.from.getTime() > SPAN_TOTALS_MIN_RANGE_MS && (p.bucketSeconds === undefined || p.bucketSeconds % 3600 === 0)
  );
}

/** One branch per range, each with the projects, so that each is a range of the index. */
function inRanges(filter: Document, field: string, ranges: Document[]): Document {
  const { start_time: _range, project_id, ...rest } = filter;
  const branches = ranges.map((range) => ({ project_id, [field]: range }));
  return branches.length === 1 ? { ...rest, ...branches[0] } : { $and: [{ $or: branches }, rest] };
}

/** What the reads group by: the start (or its hour), root service, root operation and error of a trace. */
interface GroupFields {
  start: '$time' | '$start_time';
  service: unknown;
  operation: string;
  failed: unknown;
}

const IN_TOTALS: GroupFields = { start: '$time', service: '$root_service_name', operation: '$root_operation_name', failed: '$error' };
const IN_TRACES: GroupFields = { start: '$start_time', service: ROOT_SERVICE_EXPR, operation: '$root_operation_name', failed: FAILED };

type Sum = 'n' | 'errors' | 'spans' | 'ms' | 'max_ms';
const OF_TOTALS: Record<Sum, Document> = { ...(SUMS_OF_TOTALS as Record<Sum, Document>), errors: { $sum: { $cond: [FAILED, '$n', 0] } } };
const OF_TRACES: Record<Sum, Document> = { ...(SUMS_OF_TRACES as Record<Sum, Document>), errors: { $sum: { $cond: [FAILED, 1, 0] } } };

/**
 * The stages (on `trace_totals`) that group the matching traces of a split by
 * `id`, with the `sums`: the totals and the traces each on their own, then
 * added up. `operations` when the read groups by root operation.
 */
function splitGroups(params: TraceQueryParams, split: TraceSplit, id: (f: GroupFields) => unknown, sums: Sum[], operations = false): Document[] {
  const filter = buildTraceFilter(params);
  const built = split.built.map((r) => ({ $gte: r.from, $lt: r.to }));
  const raw = split.raw.map((r) => ({ $gte: r.from, [r.toExclusive ? '$lt' : '$lte']: r.to }));
  const pick = (of: (sum: Sum) => Document): Document => Object.fromEntries(sums.map((sum) => [sum, of(sum)]));
  const ofTotals = [
    { $match: { detail: operations || params.operationExact !== undefined, ...inRanges(filter, 'time', built) } },
    { $group: { _id: id(IN_TOTALS), ...pick((sum) => OF_TOTALS[sum]) } },
  ];
  if (raw.length === 0) return ofTotals;
  const ofTraces = [{ $match: inRanges(filter, 'start_time', raw) }, { $group: { _id: id(IN_TRACES), ...pick((sum) => OF_TRACES[sum]) } }];
  return [
    ...ofTotals,
    { $unionWith: { coll: 'traces', pipeline: ofTraces } },
    { $group: { _id: '$_id', ...pick((sum) => ({ [sum === 'max_ms' ? '$max' : '$sum']: `$${sum}` })) } },
  ];
}

/** traceStatsPipeline over a split. */
export const splitStatsPipeline = (params: TraceQueryParams, split: TraceSplit): Document[] => [
  ...splitGroups(params, split, () => null, ['n', 'errors', 'spans', 'ms', 'max_ms']),
  { $project: { total: '$n', errors: 1, spans: 1, avg: { $divide: ['$ms', '$n'] }, max: '$max_ms' } },
];

/** The number of matching traces of a split, as `n`; no row without any. */
export const splitCountPipeline = (params: TraceQueryParams, split: TraceSplit): Document[] => splitGroups(params, split, () => null, ['n']);

/** traceVolumePipeline over a split. */
export const splitVolumePipeline = (params: TraceVolumeParams, split: TraceSplit): Document[] => [
  ...splitGroups(params, split, (f) => bucketStartMs(f.start, params.bucketSeconds), ['n', 'errors']),
  { $project: { n: 1, e: '$errors' } },
  { $sort: { _id: 1 } },
];

/** traceFacetPipeline over a split. */
export function splitFacetPipeline(params: TraceQueryParams, split: TraceSplit, facet: TraceFacetKind, limit: number): Document[] {
  if (facet === 'status') return splitGroups(params, split, (f) => f.failed, ['n']);
  return [
    ...splitGroups(params, split, (f) => (facet === 'services' ? f.service : f.operation), ['n'], facet === 'operations'),
    { $match: { _id: { $type: 'string', $ne: '' } } },
    { $sort: { n: -1, _id: 1 } },
    { $limit: Math.max(1, limit) },
  ];
}
