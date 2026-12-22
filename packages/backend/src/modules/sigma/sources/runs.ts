/** The recorded runs of one source. */

import { db } from '../../../database/connection.js';
import type { SourceRow } from './claims.js';
import type { RuleOrigin } from './stored-rules.js';

type SourceKey = Pick<SourceRow, 'id' | 'organization_id' | 'kind'>;

export const originOf = (row: SourceKey): RuleOrigin => ({
  organizationId: row.organization_id,
  repositoryId: row.kind === 'git' ? row.id : null,
});

export function runsOf(row: SourceKey) {
  const { organizationId, repositoryId } = originOf(row);
  return db
    .selectFrom('sigma_sync_runs')
    .where('organization_id', '=', organizationId)
    .where('repository_id', repositoryId ? '=' : 'is', repositoryId);
}

async function replace(row: SourceKey, state: 'waiting' | 'dismissed'): Promise<boolean> {
  const { organizationId, repositoryId } = originOf(row);
  const done = await db
    .updateTable('sigma_sync_runs')
    .set({ state: 'replaced' })
    .where('organization_id', '=', organizationId)
    .where('repository_id', repositoryId ? '=' : 'is', repositoryId)
    .where('state', '=', state)
    .where((eb) => (state === 'waiting' ? eb('decided_at', 'is', null) : eb.val(true)))
    .executeTakeFirst();
  return Number(done.numUpdatedRows) > 0;
}

/** Sets aside the run nobody has decided on. True when there was one. */
export function replaceWaiting(row: SourceKey): Promise<boolean> {
  return replace(row, 'waiting');
}

/** A commit someone dismissed is proposed again. */
export function reconsiderDismissed(row: SourceKey): Promise<boolean> {
  return replace(row, 'dismissed');
}

/** Forgets what was proposed or dismissed, so that the next synchronization looks at everything again. */
export async function lookAgain(row: SourceKey): Promise<void> {
  await replaceWaiting(row);
  await reconsiderDismissed(row);
}

/** Due now. A waiting run stays, a dismissed one is proposed again. */
export async function requestCheck(row: SourceKey): Promise<void> {
  await reconsiderDismissed(row);
  await db
    .updateTable('sigma_repositories')
    .set({ next_check_at: new Date() })
    .where('id', '=', row.id)
    .where('organization_id', '=', row.organization_id)
    .execute();
}

/**
 * Accepts or dismisses the changes of a run. Accepted ones are applied by the
 * worker, exactly as they were shown. Null when there is no such run,
 * 'decided' when it no longer waits, 'paused' when its source does not run.
 */
export async function decideRun(
  organizationId: string,
  runId: string,
  userId: string,
  accept: boolean
): Promise<{ sourceId: string; repositoryId: string | null; name: string; commit: string | null } | 'decided' | 'paused' | null> {
  return db.transaction().execute(async (trx) => {
    const run = await trx
      .selectFrom('sigma_sync_runs')
      .select(['id', 'repository_id', 'commit_hash', 'state', 'decided_at'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', runId)
      .forUpdate()
      .executeTakeFirst();
    if (!run) return null;
    if (run.state !== 'waiting' || run.decided_at !== null) return 'decided';
    const source = await trx
      .selectFrom('sigma_repositories')
      .select(['id', 'name', 'enabled'])
      .where('organization_id', '=', organizationId)
      .where((eb) => (run.repository_id ? eb('id', '=', run.repository_id) : eb('kind', '=', 'sigmahq')))
      .executeTakeFirst();
    if (!source) return null;
    if (accept && !source.enabled) return 'paused';
    await trx
      .updateTable('sigma_sync_runs')
      .set({ decided_by: userId, decided_at: new Date(), ...(accept ? {} : { state: 'dismissed' as const }) })
      .where('organization_id', '=', organizationId)
      .where('id', '=', runId)
      .execute();
    if (accept) {
      await trx
        .updateTable('sigma_repositories')
        .set({ next_check_at: new Date() })
        .where('organization_id', '=', organizationId)
        .where('id', '=', source.id)
        .execute();
    }
    return { sourceId: source.id, repositoryId: run.repository_id, name: source.name, commit: run.commit_hash };
  });
}
