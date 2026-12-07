import { db } from '../../database/index.js';
import { assertCapabilityForOrg } from '../../capabilities/index.js';
import type { CapabilityName } from '../../capabilities/registry.js';

export async function verifyProjectAccess(projectId: string, userId: string): Promise<boolean> {
  const result = await db
    .selectFrom('projects')
    .innerJoin('organization_members', 'projects.organization_id', 'organization_members.organization_id')
    .select(['projects.id'])
    .where('projects.id', '=', projectId)
    .where('organization_members.user_id', '=', userId)
    .executeTakeFirst();

  return !!result;
}

/**
 * Feature switch gate for routes that know a project but not its organization.
 * Call after verifyProjectAccess. Throws CapabilityError (403) when the switch
 * is off for the project's organization.
 */
export async function assertProjectCapability(projectId: string, capability: CapabilityName): Promise<void> {
  const project = await db
    .selectFrom('projects')
    .select('organization_id')
    .where('id', '=', projectId)
    .executeTakeFirst();
  if (project) await assertCapabilityForOrg(project.organization_id, capability);
}
