/**
 * The projects an override makes a synced rule run in. Without one, the rule
 * keeps its own scope: one project, or every project of the organization.
 */

import { db } from '../../database/connection.js';

export async function loadRuleScopes(organizationId: string): Promise<Map<string, string[]>> {
  const rows = await db
    .selectFrom('sigma_rule_overrides')
    .select(['sigma_rule_id', 'project_ids'])
    .where('organization_id', '=', organizationId)
    .where('project_ids', 'is not', null)
    .execute();
  return new Map(rows.map((r) => [r.sigma_rule_id, r.project_ids!]));
}

export function appliesToProject(ruleProjectId: string | null, scope: string[] | undefined, projectId: string): boolean {
  if (scope) return scope.includes(projectId);
  return ruleProjectId === null || ruleProjectId === projectId;
}
