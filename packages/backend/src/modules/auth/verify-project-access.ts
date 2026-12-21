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
 * The projects a user may read together, for routes that take a list of
 * project ids: in one query, every id must be a project of an organization
 * the user belongs to, and all of them of the same organization. Projects
 * with deleted_at set are left out. Returns the remaining ids (canonical,
 * without repeats, in request order), or null when the request must be
 * refused: an id that is not a UUID, unknown or of an organization the user
 * is not in, ids of two organizations, or nothing left once deleted projects
 * are left out.
 */
export async function resolveProjectsAccess(projectIds: string[], userId: string): Promise<string[] | null> {
  if (projectIds.length === 0 || projectIds.some((id) => !CANONICAL_UUID.test(id))) return null;
  const wanted = [...new Set(projectIds.map((id) => id.toLowerCase()))];
  const rows = await db
    .selectFrom('projects')
    .innerJoin('organization_members', 'projects.organization_id', 'organization_members.organization_id')
    .select(['projects.id', 'projects.organization_id', 'projects.deleted_at'])
    .where('projects.id', 'in', wanted)
    .where('organization_members.user_id', '=', userId)
    .execute();
  const found = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  if (wanted.some((id) => !found.has(id))) return null;
  if (new Set(rows.map((row) => row.organization_id)).size !== 1) return null;
  const live = wanted.filter((id) => found.get(id)!.deleted_at === null);
  return live.length > 0 ? live : null;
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
