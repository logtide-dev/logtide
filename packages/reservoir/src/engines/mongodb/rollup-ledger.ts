// ============================================================================
// State, lease and clock shared by the hand-kept MongoDB aggregates
// ============================================================================
// The log volume (log-volume.ts) and the hourly span totals (span-totals.ts)
// keep counts next to the collection they count. Each has one state document
// with how far it is built and a lease, so that one process at a time builds.

import { randomUUID } from 'node:crypto';
import type { Collection, Db, Document } from 'mongodb';

/** A refresher that did not renew its lease for this long is presumed dead. */
const LOCK_MS = 5 * 60_000;

const STATE_ID = 'state';

export interface RollupState {
  _id: string;
  /** Everything from here on is not built yet. */
  watermark?: Date;
  /** Span totals only: everything before this is not built yet. */
  floor?: Date;
  /** Span totals only: when the last self check ran and the hours it looked at last. */
  checkedAt?: Date;
  checkedRecent?: Date;
  checkedPast?: Date;
  /** Renewed by each reset: reads compare it before and after (span totals). */
  epoch?: unknown;
  lockUntil?: Date;
  lockOwner?: string;
}

type Progress = Partial<Pick<RollupState, 'watermark' | 'floor' | 'checkedAt' | 'checkedRecent' | 'checkedPast'>>;

export class RollupLedger {
  constructor(
    private readonly db: Db,
    private readonly name: string,
    /** Options of the read queries ($comment of the request context, analytics maxTimeMS). */
    private readonly readOpts: () => Document = () => ({}),
  ) {}

  private col(): Collection<RollupState> {
    return this.db.collection<RollupState>(this.name);
  }

  async state(): Promise<RollupState | null> {
    return this.col().findOne({ _id: STATE_ID }, this.readOpts());
  }

  /** The MongoDB server clock: snapshots and the watermark never trust a client clock. */
  async serverNow(): Promise<number> {
    const hello = await this.db.command({ hello: 1 });
    return hello.localTime instanceof Date ? hello.localTime.getTime() : Date.now();
  }

  /** Takes the lease: its owner and the state, or null while another refresher holds it. */
  async acquire(serverNow: number): Promise<{ owner: string; state: RollupState } | null> {
    const owner = randomUUID();
    await this.col().updateOne({ _id: STATE_ID }, { $setOnInsert: { _id: STATE_ID } }, { upsert: true });
    const state = await this.col().findOneAndUpdate(
      { _id: STATE_ID, $or: [{ lockUntil: { $exists: false } }, { lockUntil: { $lt: new Date(serverNow) } }] },
      { $set: { lockUntil: new Date(serverNow + LOCK_MS), lockOwner: owner } },
      { returnDocument: 'after' },
    );
    return state ? { owner, state } : null;
  }

  /** Renews the lease; false when another refresher took it (this one then stops). */
  async renew(owner: string): Promise<boolean> {
    const until = new Date((await this.serverNow()) + LOCK_MS);
    const result = await this.col().updateOne({ _id: STATE_ID, lockOwner: owner }, { $set: { lockUntil: until } });
    return result.matchedCount === 1;
  }

  /** Records progress; false when the lease was lost, or the state is not `expected` any more. */
  async advance(owner: string, set: Progress, expected: Progress = {}): Promise<boolean> {
    const result = await this.col().updateOne({ _id: STATE_ID, lockOwner: owner, ...expected }, { $set: set });
    return result.matchedCount === 1;
  }

  async free(owner: string): Promise<void> {
    await this.col().updateOne({ _id: STATE_ID, lockOwner: owner }, { $set: { lockUntil: new Date(0) } });
  }

  /**
   * Forgets what is built and holds the lease, whoever had it: from here on
   * every read takes the raw data, a refresher at work fails to renew, and no
   * other one starts until `free(owner)`. False when there is no state.
   */
  async takeOver(owner: string, serverNow: number): Promise<boolean> {
    const result = await this.col().updateOne(
      { _id: STATE_ID },
      {
        $unset: { watermark: '', floor: '', checkedAt: '', checkedRecent: '', checkedPast: '' },
        $set: { lockOwner: owner, lockUntil: new Date(serverNow + LOCK_MS), epoch: randomUUID() },
      },
    );
    return result.matchedCount === 1;
  }
}

/** How often ServerClock compares itself with the server. */
const CLOCK_SYNC_MS = 5 * 60_000;

/**
 * The time of the MongoDB server without a call each time: what a writer calls
 * recent must not depend on the clock of its machine. Never behind the server
 * by more than the two clocks drift between comparisons.
 */
export class ServerClock {
  private offset: number | null = null;
  private wall = 0;
  private steady = 0;
  private syncing: Promise<void> | null = null;

  constructor(private readonly serverNow: () => Promise<number>) {}

  private sync(): Promise<void> {
    this.syncing ??= (async () => {
      try {
        // The answer is at least this old: from the start of the call the result runs ahead, if anything.
        const steady = performance.now();
        const wall = Date.now();
        this.offset = (await this.serverNow()) - steady;
        this.steady = steady;
        this.wall = wall;
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  async now(): Promise<number> {
    const passed = performance.now() - this.steady;
    // The two clocks of this machine disagree after a suspend or a clock step: ask again.
    const jumped = Math.abs(Date.now() - this.wall - passed) > 1_000;
    if (this.offset === null || jumped) await this.sync();
    else if (passed > CLOCK_SYNC_MS) this.sync().catch(() => undefined);
    return performance.now() + this.offset!;
  }
}
