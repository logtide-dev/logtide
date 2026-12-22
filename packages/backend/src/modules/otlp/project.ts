import { db } from '../../database/index.js';
import { asIngestError } from '../ingestion/storage-write.js';

/** Organization of the project a key belongs to, null when the project is gone. */
export async function findProjectOrganization(projectId: string): Promise<string | null> {
  const project = await db
    .selectFrom('projects')
    .select(['organization_id'])
    .where('id', '=', projectId)
    .executeTakeFirst()
    .catch((err: unknown) => {
      throw asIngestError(err);
    });
  return project?.organization_id ?? null;
}
