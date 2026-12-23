/**
 * The score of a person is for owners and admins. The incident it opens names
 * nobody (see account.ts), and what is said about it neither: one from before
 * that rule, or renamed by hand, can still have the name in its title.
 */
import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import type { Trx } from '../grouping/store.js';

export const USER_RISK_TITLE = 'A user account reached the risk threshold';
export const USER_RISK_MESSAGE = 'The risk score of a user account reached its threshold. Owners and admins can see in LogTide which account.';

/** Which of these incidents the score opened for a user. */
export async function userRiskIncidents(
  organizationId: string,
  incidentIds: string[],
  executor: typeof db | Trx = db
): Promise<Set<string>> {
  if (incidentIds.length === 0) return new Set();
  const rows = await executor
    .selectFrom('incident_history as h')
    .innerJoin('incidents as i', 'i.id', 'h.incident_id')
    .select('i.id')
    .where('i.organization_id', '=', organizationId)
    .where('i.id', 'in', incidentIds)
    .where('h.action', '=', 'created')
    .where(sql<boolean>`h.metadata ->> 'reason' = 'risk_score' AND h.metadata ->> 'entityType' = 'user'`)
    .execute();
  return new Set(rows.map((r) => r.id));
}
