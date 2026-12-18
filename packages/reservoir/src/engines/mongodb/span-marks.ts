// ============================================================================
// Marks: hours whose span totals may be wrong
// ============================================================================
// `span_totals_dirty` has one document per project and hour (or whole day, or
// the range of a delete), however many writes touch it. A writer enters itself
// BEFORE it writes and leaves AFTER its write landed; `rev` changes with both.
// A rebuild remembers the `rev` it saw without a writer and clears the mark
// only if it is still the same, so a write it may have missed is never
// forgotten. `rev` is a new id at every change, never a count: a mark created
// again after it was cleared must not look like the one a slow refresher read.
// A mark, with or without writers, keeps its hours on the spans.

import { ObjectId, type AnyBulkWriteOperation, type Collection, type Document } from 'mongodb';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A writer in a mark for longer than this is presumed dead. Writes tell when they take longer (touch). */
export const PENDING_TIMEOUT_MS = HOUR;
/** A batch that touches more hours of a project than this marks whole days. */
const MAX_HOURS = 24;

/** Half-open, whole hours; `p` null is every project. */
export interface MarkedRange {
  p: string | null;
  from: Date;
  to: Date;
}

export interface SpanMark extends MarkedRange {
  _id: string;
  /** Writers whose write may not have landed. */
  w: { id: ObjectId; at: Date }[];
  rev: ObjectId;
  /** When the oldest write not yet in the totals was announced. */
  since: Date;
  /** When a writer last entered or left (clock of the server). */
  changed: Date;
  /**
   * The hours from here on are rebuilt already, for a refresher that goes on
   * where another one stopped. Reads keep them on the spans: a read that chose
   * its hours before the mark could count an hour twice while it is rebuilt.
   */
  done?: Date;
}

/** A writer inside its marks. */
export interface MarkToken {
  id: ObjectId;
  keys: string[];
  ranges: MarkedRange[];
}

const keyOf = (r: MarkedRange): string => `${r.p === null ? '*' : `p:${r.p}`}|${r.from.getTime()}|${r.to.getTime()}`;

/** The hours of `times` per project as ranges to mark: an hour each, or whole days when there are many. */
export function rangesOf(times: Iterable<{ projectId: string; time: number }>): MarkedRange[] {
  const hours = new Map<string, Set<number>>();
  for (const { projectId, time } of times) {
    const of = hours.get(projectId) ?? new Set<number>();
    of.add(Math.floor(time / HOUR) * HOUR);
    hours.set(projectId, of);
  }
  return [...hours].flatMap(([p, of]) => {
    const unit = of.size > MAX_HOURS ? DAY : HOUR;
    return [...new Set([...of].map((h) => Math.floor(h / unit) * unit))].map((t) => ({ p, from: new Date(t), to: new Date(t + unit) }));
  });
}

export class SpanMarks {
  constructor(
    readonly col: () => Collection<SpanMark>,
    private readonly now: () => Promise<number>,
    private readonly readOpts: () => Document = () => ({}),
  ) {}

  async ensureIndexes(): Promise<void> {
    await this.col().createIndex({ p: 1, from: 1 }, { name: 'idx_totals_dirty_range' });
    await this.col().createIndex({ since: 1 }, { name: 'idx_totals_dirty_since' });
  }

  private async upsert(entries: [key: string, range: MarkedRange][], since: Date, writer?: { id: ObjectId; at: Date }): Promise<void> {
    const changed = new Date(await this.now());
    const ops = entries.map(([_id, r]): AnyBulkWriteOperation<SpanMark> => ({
      updateOne: {
        filter: { _id },
        update: {
          $setOnInsert: { p: r.p, from: r.from, to: r.to, ...(writer ? {} : { w: [] }) },
          ...(writer ? { $push: { w: writer } } : {}),
          $min: { since },
          $set: { rev: new ObjectId(), changed },
          $unset: { done: '' },
        },
        upsert: true,
      },
    }));
    if (ops.length > 0) await this.col().bulkWrite(ops, { ordered: false });
  }

  /** Enters the marks of `ranges`, before the write. `alone` gives the writer marks of its own, for a rebuild. */
  async enter(ranges: MarkedRange[], alone = false): Promise<MarkToken> {
    const id = new ObjectId();
    const keys = ranges.map((r) => (alone ? `${keyOf(r)}|${id.toHexString()}` : keyOf(r)));
    const at = new Date(await this.now());
    await this.upsert(ranges.map((r, i) => [keys[i], r]), at, { id, at });
    return { id, keys, ranges };
  }

  /** Marks `ranges` for writes that have landed; `since` in the past makes their rebuild due at once. */
  async add(ranges: MarkedRange[], since?: Date): Promise<void> {
    await this.upsert(ranges.map((r) => [keyOf(r), r]), since ?? new Date(await this.now()));
  }

  /** Leaves the marks, after the write landed. A mark that gave this writer up meanwhile may be gone: it is placed again. */
  async leave(token: MarkToken): Promise<void> {
    if (token.keys.length === 0) return;
    const result = await this.col().updateMany(
      { _id: { $in: token.keys }, 'w.id': token.id },
      { $pull: { w: { id: token.id } }, $set: { rev: new ObjectId(), changed: new Date(await this.now()) }, $unset: { done: '' } },
    );
    if (result.matchedCount < token.keys.length) await this.add(token.ranges);
  }

  /** Takes back marks entered `alone`. */
  async withdraw(token: MarkToken): Promise<void> {
    await this.col().deleteMany({ _id: { $in: token.keys } });
  }

  /** Tells that the write is still going on. */
  async touch(token: MarkToken): Promise<void> {
    if (token.keys.length === 0) return;
    await this.col().updateMany(
      { _id: { $in: token.keys } },
      { $set: { 'w.$[own].at': new Date(await this.now()) } },
      { arrayFilters: [{ 'own.id': token.id }] },
    );
  }

  /** The marked ranges of the projects that touch [from, to]. */
  async touching(projects: string[], from: Date, to: Date): Promise<{ p: string | null; from: Date; to: Date }[]> {
    const marks = await this.col()
      .find({ p: { $in: [null, ...projects] }, from: { $lte: to }, to: { $gt: from } } as Document, { ...this.readOpts(), projection: { _id: 0, p: 1, from: 1, to: 1 } })
      .toArray();
    return marks.map((m) => ({ p: m.p, from: m.from, to: m.to }));
  }

  // --------------------------------------------------------------------------
  // For the refresher
  // --------------------------------------------------------------------------

  /** The marks nobody is writing under. */
  private async idle(): Promise<Document> {
    return { w: { $not: { $elemMatch: { at: { $gte: new Date((await this.now()) - PENDING_TIMEOUT_MS) } } } } };
  }

  /** At most `limit` idle marks wholly outside [floor, watermark), as they are now. */
  async outside(floor: Date, watermark: Date, limit: number): Promise<SpanMark[]> {
    return this.col().find({ ...(await this.idle()), $or: [{ from: { $gte: watermark } }, { to: { $lte: floor } }] }).limit(limit).toArray();
  }

  /** Drops marks that did not change since they were read. */
  async drop(marks: SpanMark[]): Promise<void> {
    if (marks.length > 0) await this.col().bulkWrite(marks.map(({ _id, rev }) => ({ deleteOne: { filter: { _id, rev } } })), { ordered: false });
  }

  /**
   * At most `limit` idle marks to rebuild now, the longest waiting first: those
   * waiting since `settled` that nobody changed since `quiet`, and any waiting
   * since `overdue`. An hour that gets late spans all the time is rebuilt
   * every `overdue` then, not at every refresh.
   */
  async due(settled: Date, quiet: Date, overdue: Date, limit: number): Promise<SpanMark[]> {
    return this.col()
      .find({ ...(await this.idle()), since: { $lte: settled }, $or: [{ changed: { $lte: quiet } }, { since: { $lte: overdue } }] })
      .sort({ since: 1 })
      .limit(limit)
      .toArray();
  }

  /** The hours of `mark` from `hour` on are rebuilt, for a rebuild that has to stop before the end. */
  async progress(mark: SpanMark, hour: Date): Promise<void> {
    await this.col().updateOne({ _id: mark._id, rev: mark.rev }, { $set: { done: hour } });
  }

  /** Clears a mark whose hours were rebuilt after it was read; one that changed meanwhile waits from `rebuilt` on. */
  async clear(mark: SpanMark, rebuilt: Date): Promise<void> {
    const { deletedCount } = await this.col().deleteOne({ _id: mark._id, rev: mark.rev });
    if (deletedCount === 0) await this.col().updateOne({ _id: mark._id }, { $max: { since: rebuilt } });
  }
}
