/** Reading and moving the issue rows of error groups. */
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { ErrorGroupIssue } from '@logtide/shared';
import type { Database, ErrorGroupIssuesTable } from '../../database/types.js';

/**
 * A row still `creating` after this long belongs to a request that died. The
 * calls to a tracker are all time limited well under it.
 */
export const STALE_CREATING_MS = 2 * 60_000;

export type IssueRow = Selectable<ErrorGroupIssuesTable>;

export const isStale = (row: IssueRow) => Date.now() - new Date(row.updated_at).getTime() > STALE_CREATING_MS;

export function toIssue(row: IssueRow): ErrorGroupIssue {
  const state = row.state === 'creating' && isStale(row) ? 'needs_check' : row.state;
  return {
    state,
    ...(state === 'needs_check' ? { attempt: row.claim } : {}),
    provider: row.provider,
    destinationName: row.destination_name,
    key: row.issue_key,
    url: row.issue_url,
    issueState: row.issue_state,
  };
}

export async function issuesOfGroups(
  organizationId: string,
  groupIds: string[],
  db: Kysely<Database>
): Promise<Map<string, ErrorGroupIssue>> {
  if (groupIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('error_group_issues')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('error_group_id', 'in', groupIds)
    .execute();
  return new Map(rows.map((row) => [row.error_group_id, toIssue(row)]));
}

/** A merge now would lose an issue that is on its way. */
export class IssueBusyError extends Error {
  constructor() {
    super('An issue is being created for one of these errors. Merge them in a moment.');
    this.name = 'IssueBusyError';
  }
}

/**
 * For a merge, with the groups locked. The surviving group keeps a linked issue;
 * otherwise a linked one of the merged groups takes its place, and otherwise it
 * takes whatever one of them has.
 */
export async function moveIssueToGroup(
  trx: Transaction<Database>,
  organizationId: string,
  sourceIds: string[],
  targetId: string
): Promise<void> {
  const rows = await trx
    .selectFrom('error_group_issues')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('error_group_id', 'in', [...sourceIds, targetId])
    .execute();
  if (rows.some((r) => r.state === 'creating' && !isStale(r))) throw new IssueBusyError();

  const target = rows.find((r) => r.error_group_id === targetId);
  if (target?.state === 'linked') return;
  const linked = rows.find((r) => r.error_group_id !== targetId && r.state === 'linked');
  const kept = linked ?? (target ? undefined : rows[0]);
  if (!kept) return;
  if (target) {
    await trx.deleteFrom('error_group_issues').where('id', '=', target.id).where('organization_id', '=', organizationId).execute();
  }
  await trx
    .updateTable('error_group_issues')
    .set({ error_group_id: targetId })
    .where('id', '=', kept.id)
    .where('organization_id', '=', organizationId)
    .execute();
}
