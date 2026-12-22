/**
 * Who synchronizes what, and when. A source is taken by one worker at a time,
 * and only one git repository is read at a time over the whole instance: each
 * may cost hundreds of megabytes while it lasts.
 */

import { createHash } from 'node:crypto';
import { sql, type Selectable, type UpdateObject } from 'kysely';
import { db } from '../../../database/connection.js';
import type { Database, SigmaRepositoriesTable } from '../../../database/types.js';
import { SourceError } from './errors.js';

export type SourceRow = Selectable<SigmaRepositoriesTable>;

const RENEW_MS = 30_000;
/** A claim not renewed for this long belongs to a worker that is gone. */
export const STALE_CLAIM_MS = 3 * 60_000;
export const RETRY_MS = 60 * 60_000;

const NIGHT_HOUR = 2;
const NIGHT_MINUTE = 30;
const NIGHT_SPREAD_MS = 3 * 60 * 60_000;

/** The next night, each source at a time of its own between 2:30 and 5:30. */
export function nextNight(sourceId: string, now: Date = new Date()): Date {
  const spread = createHash('sha256').update(sourceId).digest().readUInt32BE(0) % NIGHT_SPREAD_MS;
  const next = new Date(now);
  next.setHours(NIGHT_HOUR, NIGHT_MINUTE, 0, 0);
  next.setTime(next.getTime() + spread);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next;
}

export function staleBefore(now: Date): Date {
  return new Date(now.getTime() - STALE_CLAIM_MS);
}

export function isClaimed(row: Pick<SourceRow, 'claimed_at'>, now: Date = new Date()): boolean {
  return row.claimed_at !== null && new Date(row.claimed_at) > staleBefore(now);
}

/**
 * Takes the next source that is due, or null. Among repositories the
 * organization that has waited longest goes first, so that one with many of
 * them, or with a slow server, does not keep the others waiting.
 */
export async function claimNext(kind: SourceRow['kind'], now: Date = new Date()): Promise<SourceRow | null> {
  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext('sigma-source-claims'))`.execute(trx);
    if (kind === 'git') {
      const busy = await sql<{ busy: boolean }>`
        SELECT EXISTS (SELECT 1 FROM sigma_repositories WHERE kind = 'git' AND claimed_at > ${staleBefore(now)}) AS busy
      `.execute(trx);
      if (busy.rows[0]?.busy) return null;
    }
    const due = await sql<{ id: string; organization_id: string }>`
      SELECT r.id, r.organization_id
      FROM sigma_repositories r
      JOIN organizations o ON o.id = r.organization_id AND o.deleted_at IS NULL
      WHERE r.kind = ${kind} AND r.enabled AND r.next_check_at <= ${now}
        AND (r.claimed_at IS NULL OR r.claimed_at <= ${staleBefore(now)})
      ORDER BY (
        SELECT max(x.last_checked_at) FROM sigma_repositories x
        WHERE x.organization_id = r.organization_id AND x.kind = r.kind
      ) ASC NULLS FIRST, r.next_check_at, r.id
      LIMIT 1
    `.execute(trx);
    const found = due.rows[0];
    if (!found) return null;
    const row = await trx
      .updateTable('sigma_repositories')
      .set({
        claimed_at: now,
        last_checked_at: now,
        // Set before it starts: one that ends the process is not tried again and again.
        next_check_at: nextNight(found.id, now),
      })
      .where('id', '=', found.id)
      .where('organization_id', '=', found.organization_id)
      .where((eb) => eb.or([eb('claimed_at', 'is', null), eb('claimed_at', '<=', staleBefore(now))]))
      .returningAll()
      .executeTakeFirst();
    return row ?? null;
  });
}

/** Takes one source for a request that is waiting for the answer. Null when it is busy. */
export async function claimSource(id: string, organizationId: string, now: Date = new Date()): Promise<SourceRow | null> {
  const row = await db
    .updateTable('sigma_repositories')
    .set({ claimed_at: now })
    .where('id', '=', id)
    .where('organization_id', '=', organizationId)
    .where((eb) => eb.or([eb('claimed_at', 'is', null), eb('claimed_at', '<=', staleBefore(now))]))
    .returningAll()
    .executeTakeFirst();
  return row ?? null;
}

/** Holds a claim, renewing it by itself until it is released, and notices when it has been lost. */
export class Claim {
  private held: Date;
  private lost = false;
  /** One write at a time: each one looks for the date the one before has left. */
  private last: Promise<unknown> = Promise.resolve();
  private readonly timer: NodeJS.Timeout;

  constructor(readonly row: SourceRow) {
    this.held = new Date(row.claimed_at!);
    // A database that does not answer for a moment is not a lost claim.
    this.timer = setInterval(() => void this.renew().catch(() => {}), RENEW_MS);
    this.timer.unref();
  }

  private mine() {
    return db
      .updateTable('sigma_repositories')
      .where('id', '=', this.row.id)
      .where('organization_id', '=', this.row.organization_id)
      .where('claimed_at', '=', this.held);
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.last.then(work, work);
    this.last = turn.catch(() => {});
    return turn;
  }

  /** Throws INTERRUPTED when another worker has taken over, or the source is gone. */
  readonly renew = (): Promise<void> =>
    this.inTurn(async () => {
      if (this.lost) throw new SourceError('INTERRUPTED');
      const now = new Date(Math.max(Date.now(), this.held.getTime() + 1));
      const kept = await this.mine().set({ claimed_at: now }).returning('id').executeTakeFirst();
      if (!kept) {
        this.lost = true;
        throw new SourceError('INTERRUPTED');
      }
      this.held = now;
    });

  /** Writes the outcome and lets go. False when the claim was lost: then nothing is written. */
  release(columns: UpdateObject<Database, 'sigma_repositories'> = {}): Promise<boolean> {
    clearInterval(this.timer);
    return this.inTurn(async () => {
      const kept = await this.mine().set({ ...columns, claimed_at: null }).returning('id').executeTakeFirst();
      this.lost = true;
      return kept !== undefined;
    });
  }
}

export interface AbandonedSource {
  row: SourceRow;
  /** It happened twice in a row: it does not run again until someone resumes it. */
  paused: boolean;
}

/**
 * Frees the sources whose worker is gone. The next try is the one already set
 * when it was taken, at night: if reading it is what ended the worker, trying
 * again at once would end it again.
 */
export async function releaseAbandoned(now: Date = new Date()): Promise<AbandonedSource[]> {
  const again = sql<boolean>`last_error IS NOT DISTINCT FROM 'INTERRUPTED'`;
  const rows = await db
    .updateTable('sigma_repositories')
    .set({
      claimed_at: null,
      enabled: sql<boolean>`enabled AND NOT (${again})`,
      last_error: 'INTERRUPTED',
      failing_since: sql<Date>`COALESCE(failing_since, ${now}::timestamptz)`,
    })
    .where('claimed_at', '<=', staleBefore(now))
    // Every organization on purpose: the worker looks after the whole instance.
    .where('organization_id', 'is not', null)
    .returningAll()
    .execute();
  return rows.map((row) => ({ row, paused: !row.enabled }));
}
