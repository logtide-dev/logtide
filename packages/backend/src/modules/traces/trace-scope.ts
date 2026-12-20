import { db } from '../../database/index.js';

export interface TraceLookupProject {
  id: string;
  name: string;
}

/**
 * The projects one trace is read from. A distributed trace often spans
 * several projects of an organization (a browser app and its API), so for a
 * session user the lookup covers every live project of the organization of
 * `projectId` the user can read, `projectId` first. `projectId` is the entry
 * point and must already be authorized by the caller. Without a user (an API
 * key, bound to one project) only `projectId` is read.
 */
export async function resolveTraceLookupProjects(
  projectId: string,
  userId: string | undefined,
): Promise<TraceLookupProject[]> {
  if (!userId) {
    // tenant-scope-ok: the project the caller already authorized, read by its id for its name
    const own = await db.selectFrom('projects').select(['id', 'name']).where('id', '=', projectId).executeTakeFirst();
    return [{ id: projectId, name: own?.name ?? '' }];
  }

  const rows = await db
    .selectFrom('projects')
    .innerJoin('organization_members', 'organization_members.organization_id', 'projects.organization_id')
    .select(['projects.id', 'projects.name'])
    .where('organization_members.user_id', '=', userId)
    .where('projects.organization_id', '=', (eb) =>
      eb.selectFrom('projects as entry').select('entry.organization_id').where('entry.id', '=', projectId),
    )
    .where((eb) => eb.or([eb('projects.deleted_at', 'is', null), eb('projects.id', '=', projectId)]))
    .orderBy('projects.name')
    .execute();

  const entry = rows.find((r) => r.id === projectId);
  const others = rows.filter((r) => r.id !== projectId);
  return [{ id: projectId, name: entry?.name ?? '' }, ...others.map((r) => ({ id: r.id, name: r.name }))];
}
