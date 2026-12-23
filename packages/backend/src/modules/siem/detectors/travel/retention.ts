/** What travel detectors keep about people, and for how long. */
import { sql } from 'kysely';
import { db } from '../../../../database/connection.js';
import { HISTORY_DAYS, PROPOSAL_EXPIRY_DAYS } from './service.js';

/** Pairs that alerted or were confirmed, after their last activity. */
export const PAIR_MEMORY_DAYS = 180;
const DAY_MS = 86_400_000;

export async function cleanTravelData(now = new Date()): Promise<void> {
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);

  // By the time of arrival too: a sender whose clock is ahead must not keep a sign-in for years.
  // tenant-scope-ok: retention of every organization, by age alone
  await db
    .deleteFrom('detector_logins')
    .where((eb) => eb.or([eb('log_time', '<', ago(HISTORY_DAYS)), eb('created_at', '<', ago(HISTORY_DAYS))]))
    .execute();

  // tenant-scope-ok: retention of every organization, by age alone
  await db
    .deleteFrom('detector_addresses')
    .where('status', '=', 'pending')
    .where('proposed_at', '<', ago(PROPOSAL_EXPIRY_DAYS))
    .execute();

  // tenant-scope-ok: retention of every organization, by age alone
  await db
    .deleteFrom('detector_known_places')
    .where((eb) =>
      eb.or([
        // Seen only: it is made again from the sign-ins while they last.
        eb.and([eb('status', '!=', 'confirmed'), eb('last_alerted_at', 'is', null), eb('updated_at', '<', ago(HISTORY_DAYS))]),
        eb.and([
          eb('updated_at', '<', ago(PAIR_MEMORY_DAYS)),
          eb(sql<Date>`coalesce(expires_at, updated_at)`, '<', now),
        ]),
      ]),
    )
    .execute();
}
