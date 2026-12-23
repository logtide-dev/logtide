/** The recorded runs of one source. */

import type { Kysely, Transaction } from 'kysely';
import { db } from '../../../database/connection.js';
import type { Database } from '../../../database/types.js';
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

type Executor = Kysely<Database> | Transaction<Database>;

async function replace(
  row: SourceKey,
  which: 'undecided' | 'accepted' | 'dismissed',
  executor: Executor = db
): Promise<boolean> {
  const { organizationId, repositoryId } = originOf(row);
  const done = await executor
    .updateTable('sigma_sync_runs')
    .set({ state: 'replaced' })
    .where('organization_id', '=', organizationId)
    .where('repository_id', repositoryId ? '=' : 'is', repositoryId)
    .where('state', '=', which === 'dismissed' ? 'dismissed' : 'waiting')
    .where('decided_at', which === 'undecided' ? 'is' : 'is not', null)
    .executeTakeFirst();
  return Number(done.numUpdatedRows) > 0;
}

/** Sets aside the run nobody has decided on. True when there was one. */
export function replaceWaiting(row: SourceKey): Promise<boolean> {
  return replace(row, 'undecided');
}

/** A commit someone dismissed is proposed again. */
export function reconsiderDismissed(row: SourceKey, executor?: Executor): Promise<boolean> {
  return replace(row, 'dismissed', executor);
}

/** An accepted run that could not be applied waits for a decision again. False when it is no longer there to be applied. */
export async function askAgain(organizationId: string, runId: string): Promise<boolean> {
  const done = await db
    .updateTable('sigma_sync_runs')
    .set({ decided_by: null, decided_at: null })
    .where('organization_id', '=', organizationId)
    .where('id', '=', runId)
    .where('state', '=', 'waiting')
    .where('decided_at', 'is not', null)
    .executeTakeFirst();
  return Number(done.numUpdatedRows) > 0;
}

/** Forgets what was proposed or dismissed, so that the next synchronization looks at everything again. */
export async function lookAgain(row: SourceKey, executor?: Executor): Promise<void> {
  await replace(row, 'undecided', executor);
  await reconsiderDismissed(row, executor);
}

/** The source now reads something else: what was accepted of the old one is set aside too. */
export async function startOver(row: SourceKey, executor?: Executor): Promise<void> {
  await replace(row, 'accepted', executor);
  await lookAgain(row, executor);
}

/** Due now. A waiting run stays, a dismissed one is proposed again. */
export async function requestCheck(row: SourceKey): Promise<void> {
  const dismissed = await reconsiderDismissed(row);
  await db
    .updateTable('sigma_repositories')
    // The commit is one already dealt with: without this it would not be read again.
    .set({ next_check_at: new Date(), ...(dismissed ? { current_commit: null } : {}) })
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
    const found = () =>
      trx
        .selectFrom('sigma_sync_runs')
        .select(['id', 'repository_id', 'commit_hash', 'state', 'decided_at'])
        .where('organization_id', '=', organizationId)
        .where('id', '=', runId);
    const asked = await found().executeTakeFirst();
    if (!asked) return null;
    // The source first and its runs after, like whoever changes the source.
    const source = await trx
      .selectFrom('sigma_repositories')
      .select(['id', 'name', 'enabled'])
      .where('organization_id', '=', organizationId)
      .where((eb) => (asked.repository_id ? eb('id', '=', asked.repository_id) : eb('kind', '=', 'sigmahq')))
      .forUpdate()
      .executeTakeFirst();
    if (!source) return null;
    const run = await found().forUpdate().executeTakeFirst();
    if (!run) return null;
    if (run.state !== 'waiting' || run.decided_at !== null) return 'decided';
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
