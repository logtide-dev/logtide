import { sql } from 'kysely';
import { ruleAuthor } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { ruleAttribution, type AttributedRuleRow } from './attribution.js';

/** A notice names at most this many authors. */
const MAX_NAMED = 5;

/** The author of a stored rule, safe to show and send. */
export function authorOf(rule: AttributedRuleRow): string | null {
  return ruleAuthor(ruleAttribution(rule).author);
}

/** Authors by rule id, of the rules of the organization that have one. */
export async function ruleAuthors(organizationId: string, ruleIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(ruleIds)];
  const authors = new Map<string, string>();
  if (ids.length === 0) return authors;
  const rows = await db
    .selectFrom('sigma_rules')
    .select(['id', 'author', 'raw_yaml'])
    .where('organization_id', '=', organizationId)
    .where('id', 'in', ids)
    .execute();
  for (const row of rows) {
    const author = authorOf(row);
    if (author) authors.set(row.id, author);
  }
  return authors;
}

/** Adds `ruleAuthor` to the detections of Sigma rules that have one. */
export async function withRuleAuthors<T extends { sigmaRuleId: string | null }>(
  organizationId: string,
  detections: T[]
): Promise<(T & { ruleAuthor?: string })[]> {
  const authors = await ruleAuthors(organizationId, detections.flatMap((d) => d.sigmaRuleId ?? []));
  return detections.map((d) => {
    const author = d.sigmaRuleId ? authors.get(d.sigmaRuleId) : undefined;
    return author ? { ...d, ruleAuthor: author } : d;
  });
}

/** Authors of the rules that matched in these incidents, for the notices about them. */
export async function incidentRuleAuthors(organizationId: string, incidentIds: string[]): Promise<string[]> {
  if (incidentIds.length === 0) return [];
  const rows = await db
    .selectFrom('sigma_rules')
    .select(['author', 'raw_yaml'])
    .where('organization_id', '=', organizationId)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('detection_events')
          .select(sql`1`.as('one'))
          .where('detection_events.organization_id', '=', organizationId)
          .whereRef('detection_events.sigma_rule_id', '=', 'sigma_rules.id')
          .where('detection_events.incident_id', 'in', incidentIds)
      )
    )
    .execute();
  const authors = new Set(rows.map(authorOf).filter((a): a is string => a !== null));
  return [...authors].sort().slice(0, MAX_NAMED);
}
