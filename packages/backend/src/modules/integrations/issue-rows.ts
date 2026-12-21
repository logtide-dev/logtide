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
  return {
    state: row.state === 'creating' && isStale(row) ? 'needs_check' : row.state,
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

/** For a merge: the surviving group keeps its issue, or takes one of the merged ones. */
export async function moveIssueToGroup(
  trx: Transaction<Database>,
  organizationId: string,
  sourceIds: string[],
  targetId: string
): Promise<void> {
  const rows = await trx
    .selectFrom('error_group_issues')
    .select(['id', 'error_group_id', 'state'])
    .where('organization_id', '=', organizationId)
    .where('error_group_id', 'in', [...sourceIds, targetId])
    .execute();
  if (rows.some((r) => r.error_group_id === targetId)) return;
  const kept = rows.find((r) => r.state === 'linked') ?? rows[0];
  if (!kept) return;
  await trx
    .updateTable('error_group_issues')
    .set({ error_group_id: targetId })
    .where('id', '=', kept.id)
    .where('organization_id', '=', organizationId)
    .execute();
}
