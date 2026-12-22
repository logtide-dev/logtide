import { sql } from 'kysely';
import { ruleAuthor } from '@logtide/shared';
import { db } from '../../database/connection.js';

/** A notice names at most this many authors. */
const MAX_NAMED = 5;

/** Authors by rule id, of the rules of the organization that have one. */
export async function ruleAuthors(organizationId: string, ruleIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(ruleIds)];
  const authors = new Map<string, string>();
  if (ids.length === 0) return authors;
  const rows = await db
    .selectFrom('sigma_rules')
    .select(['id', 'author'])
    .where('organization_id', '=', organizationId)
    .where('id', 'in', ids)
    .where('author', 'is not', null)
    .execute();
  for (const row of rows) {
    const author = ruleAuthor(row.author);
    if (author) authors.set(row.id, author);
  }
  return authors;
}

/** Adds `ruleAuthor` to the detections of rules that have one. */
export async function withRuleAuthors<T extends { sigmaRuleId: string }>(
  organizationId: string,
  detections: T[]
): Promise<(T & { ruleAuthor?: string })[]> {
  const authors = await ruleAuthors(organizationId, detections.map((d) => d.sigmaRuleId));
  return detections.map((d) => {
    const author = authors.get(d.sigmaRuleId);
    return author ? { ...d, ruleAuthor: author } : d;
  });
}

/** Authors of the rules that matched in these incidents, for the notices about them. */
export async function incidentRuleAuthors(organizationId: string, incidentIds: string[]): Promise<string[]> {
  if (incidentIds.length === 0) return [];
  const rows = await db
    .selectFrom('sigma_rules')
    .select('author')
    .distinct()
    .where('organization_id', '=', organizationId)
    .where('author', 'is not', null)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('detection_events')
          .select(sql`1`.as('one'))
          .where('detection_events.organization_id', '=', organizationId)
          .whereRef('detection_events.sigma_rule_id', '=', 'sigma_rules.id')
          .where('detection_events.incident_id', 'in', incidentIds)
      )
    )
    .orderBy('author')
    .limit(MAX_NAMED)
    .execute();
  return [...new Set(rows.map((r) => ruleAuthor(r.author)).filter((a): a is string => a !== null))];
}
