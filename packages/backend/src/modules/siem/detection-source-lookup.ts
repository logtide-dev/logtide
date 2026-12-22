/** Which Sigma rules, detectors and external rules of an organization the source ids stand for. */
import type { DetectionSourceKind } from '@logtide/shared';
import { db } from '../../database/connection.js';

export interface FoundSource {
  kind: DetectionSourceKind;
  title: string;
  /** Null for a rule or detector of the whole organization. */
  projectId: string | null;
}

/** By id; what is not in the organization is not in the map. */
export async function findSources(organizationId: string, ids: string[]): Promise<Map<string, FoundSource>> {
  const found = new Map<string, FoundSource>();
  if (ids.length === 0) return found;
  const [rules, detectors, external] = await Promise.all([
    db
      .selectFrom('sigma_rules')
      .select(['id', 'title', 'project_id'])
      .where('organization_id', '=', organizationId)
      .where('id', 'in', ids)
      .execute(),
    db
      .selectFrom('detectors')
      .select(['id', 'name as title', 'project_id'])
      .where('organization_id', '=', organizationId)
      .where('id', 'in', ids)
      .execute(),
    db
      .selectFrom('external_rules')
      .select(['id', 'title', 'project_id'])
      .where('organization_id', '=', organizationId)
      .where('id', 'in', ids)
      .execute(),
  ]);
  const add = (kind: DetectionSourceKind, rows: { id: string; title: string; project_id: string | null }[]) => {
    for (const row of rows) found.set(row.id, { kind, title: row.title, projectId: row.project_id });
  };
  add('sigma', rules);
  add('detector', detectors);
  add('external', external);
  return found;
}

export function auditTargetOf(kind: DetectionSourceKind): string {
  if (kind === 'sigma') return 'sigma_rule';
  return kind === 'detector' ? 'detector' : 'external_rule';
}
