// ============================================================================
// Bookkeeping shared by the hand-kept MongoDB aggregates
// ============================================================================
// The log volume (log-volume.ts) and the hourly span totals (span-totals.ts)
// keep counts next to the collection they count. Both need to know which time
// spans their counts must not answer for, and to let one process at a time
// rebuild them. For an aggregate called <prefix>:
//
// - <prefix>_dirty: marks on time spans whose counts may be wrong. A writer
//   places its mark `pending` BEFORE writing and releases it AFTER the write
//   landed; a rebuild may only clear a released mark (or an abandoned one, see
//   PENDING_TIMEOUT_MS), so a span is never cleared before the write it covers
//   has been counted.
// - <prefix>_state: one document with how far the aggregate is built and the
//   lease lock of the refresher.

import { randomUUID } from 'node:crypto';
import type { Collection, Db, Document, ObjectId } from 'mongodb';

/** A refresher that did not renew its lease for this long is presumed dead. */
const LOCK_MS = 5 * 60_000;
/** A pending mark older than this belongs to a writer presumed dead. */
export const PENDING_TIMEOUT_MS = 60 * 60_000;

const STATE_ID = 'state';

export interface RollupState {
  _id: string;
  /** Everything from here on is not built yet. */
  watermark?: Date;
  /** Span totals only: everything before this is not built yet. */
  floor?: Date;
  lockUntil?: Date;
  lockOwner?: string;
}

export interface DirtyMark {
  _id?: ObjectId;
  /** Project, or null for every project. */
  p: string | null;
  /** Half-open, aligned to the unit of the aggregate. */
  from: Date;
  to: Date;
  /** Set while the write it covers is in flight. */
  pending: boolean;
  at: Date;
}

export class RollupLedger {
  constructor(
    private readonly db: Db,
    private readonly prefix: string,
    /** Options of the read queries ($comment of the request context, analytics maxTimeMS). */
    private readonly readOpts: () => Document = () => ({}),
  ) {}

  stateCol(): Collection<RollupState> {
    return this.db.collection<RollupState>(`${this.prefix}_state`);
  }

  dirtyCol(): Collection<DirtyMark> {
    return this.db.collection<DirtyMark>(`${this.prefix}_dirty`);
  }

  async state(): Promise<RollupState | null> {
    return this.stateCol().findOne({ _id: STATE_ID }, this.readOpts());
  }

  /** The MongoDB server clock: snapshots and the watermark never trust a client clock. */
  async serverNow(): Promise<number> {
    const hello = await this.db.command({ hello: 1 });
    return hello.localTime instanceof Date ? hello.localTime.getTime() : Date.now();
  }

  // --------------------------------------------------------------------------
  // Marks
  // --------------------------------------------------------------------------

  async mark(spans: { p: string | null; from: Date; to: Date }[], pending: boolean): Promise<ObjectId[]> {
    if (spans.length === 0) return [];
    const at = new Date();
    const result = await this.dirtyCol().insertMany(spans.map(({ p, from, to }) => ({ p, from, to, pending, at })));
    return Object.values(result.insertedIds);
  }

  async release(marks: ObjectId[]): Promise<void> {
    if (marks.length > 0) await this.dirtyCol().updateMany({ _id: { $in: marks } }, { $set: { pending: false } });
  }

  /** Tells that the write of pending marks is still going on, so they do not time out under it. */
  async touch(marks: ObjectId[]): Promise<void> {
    if (marks.length > 0) await this.dirtyCol().updateMany({ _id: { $in: marks } }, { $set: { at: new Date() } });
  }

  /** Every mark (pending or not) of the projects that touches [from, to]. */
  async marksIn(projects: string[], from: Date, to: Date): Promise<DirtyMark[]> {
    return this.dirtyCol()
      .find({ from: { $lte: to }, to: { $gt: from }, $or: [{ p: null }, { p: { $in: projects } }] }, this.readOpts())
      .toArray();
  }

  /** The filter of the marks a rebuild may clear: released ones, and those whose writer is presumed dead. */
  clearable(): Document {
    return {
      $or: [{ pending: false }, { pending: { $exists: false } }, { at: { $lt: new Date(Date.now() - PENDING_TIMEOUT_MS) } }],
    };
  }

  // --------------------------------------------------------------------------
  // Lease and progress
  // --------------------------------------------------------------------------

  /** Takes the lease: its owner and the state, or null while another refresher holds it. */
  async acquire(serverNow: number): Promise<{ owner: string; state: RollupState } | null> {
    const owner = randomUUID();
    await this.stateCol().updateOne({ _id: STATE_ID }, { $setOnInsert: { _id: STATE_ID } }, { upsert: true });
    const state = await this.stateCol().findOneAndUpdate(
      { _id: STATE_ID, $or: [{ lockUntil: { $exists: false } }, { lockUntil: { $lt: new Date(serverNow) } }] },
      { $set: { lockUntil: new Date(serverNow + LOCK_MS), lockOwner: owner } },
      { returnDocument: 'after' },
    );
    return state ? { owner, state } : null;
  }

  /** Renews the lease; false when another refresher took it (this one then stops). */
  async renew(owner: string): Promise<boolean> {
    const until = new Date((await this.serverNow()) + LOCK_MS);
    const result = await this.stateCol().updateOne({ _id: STATE_ID, lockOwner: owner }, { $set: { lockUntil: until } });
    return result.matchedCount === 1;
  }

  /** Records progress; false when the lease was lost, or the state is not `expected` any more. */
  async advance(owner: string, set: Partial<Pick<RollupState, 'watermark' | 'floor'>>, expected: Partial<RollupState> = {}): Promise<boolean> {
    const result = await this.stateCol().updateOne({ _id: STATE_ID, lockOwner: owner, ...expected }, { $set: set });
    return result.matchedCount === 1;
  }

  async free(owner: string): Promise<void> {
    await this.stateCol().updateOne({ _id: STATE_ID, lockOwner: owner }, { $set: { lockUntil: new Date(0) } });
  }
}
