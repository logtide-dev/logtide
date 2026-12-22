/**
 * The score of a person is for owners and admins. The incident it opens names
 * them inside LogTide, like any other; what leaves LogTide does not.
 */
import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import type { Trx } from '../grouping/store.js';

export const USER_RISK_TITLE = 'High risk user';
export const USER_RISK_MESSAGE = 'The risk score of a user reached its threshold. Open the incident in LogTide to see who.';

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
