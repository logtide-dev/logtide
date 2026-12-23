/** Ask for "can it match" to be computed again, soon. */

import { sql } from 'kysely';
import { db } from '../../../database/connection.js';

export async function requestReadiness(organizationId: string, projectId?: string): Promise<void> {
  let projects = db
    .selectFrom('projects')
    .select(['id', 'organization_id', sql<Date>`clock_timestamp()`.as('requested_at')])
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null);
  if (projectId) projects = projects.where('id', '=', projectId);
  await db
    .insertInto('sigma_readiness_state')
    .columns(['project_id', 'organization_id', 'requested_at'])
    .expression(projects)
    .onConflict((oc) => oc.column('project_id')
      .doUpdateSet((eb) => ({ requested_at: eb.ref('excluded.requested_at'), failures: 0 })))
    .execute();
}
