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

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * verifyProjectAccess for a list, in one query for the well-formed ids. True
 * only when the user has access to every id, same as asking one by one and
 * stopping at the first denied: an id that is not a canonical UUID (the
 * column would reject it with a database error) goes through
 * verifyProjectAccess when its turn comes, so the error, and the 403 of an
 * earlier denied id before it, stay what a loop gave.
 */
export async function verifyProjectsAccess(projectIds: string[], userId: string): Promise<boolean> {
  const wellFormed = [...new Set(projectIds.filter((id) => CANONICAL_UUID.test(id)).map((id) => id.toLowerCase()))];
  const allowed = new Set<string>();
  if (wellFormed.length > 0) {
    const rows = await db
      .selectFrom('projects')
      .innerJoin('organization_members', 'projects.organization_id', 'organization_members.organization_id')
      .select(['projects.id'])
      .where('projects.id', 'in', wellFormed)
      .where('organization_members.user_id', '=', userId)
      .execute();
    for (const row of rows) allowed.add(row.id.toLowerCase());
  }
  for (const id of projectIds) {
    const ok = CANONICAL_UUID.test(id) ? allowed.has(id.toLowerCase()) : await verifyProjectAccess(id, userId);
    if (!ok) return false;
  }
  return true;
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

/**
 * assertProjectCapability for a list of projects: one lookup, then the switch
 * of each distinct organization (CapabilityError on the first one that is
 * off). Call after the projects were authorized.
 */
export async function assertProjectsCapability(projectIds: string[], capability: CapabilityName): Promise<void> {
  const ids = [...new Set(projectIds)];
  if (ids.length === 0) return;
  if (ids.length === 1) return assertProjectCapability(ids[0], capability);
  const rows = await db
    .selectFrom('projects')
    .select('organization_id')
    .where('id', 'in', ids)
    .execute();
  for (const organizationId of new Set(rows.map((r) => r.organization_id))) {
    await assertCapabilityForOrg(organizationId, capability);
  }
}
