/** How a source is doing, for the API. */

import { sql } from 'kysely';
import type { SourceStatus } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import { isClaimed, type SourceRow } from './claims.js';
import { describeSourceError } from './errors.js';

const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);

export async function statusOf(row: SourceRow): Promise<SourceStatus> {
  const isRepository = row.kind === 'git';
  const ruleQuery = db
    .selectFrom('sigma_rules')
    .select([
      sql<number>`count(*)::int`.as('total'),
      sql<number>`(count(*) FILTER (WHERE state IN ('test', 'production')))::int`.as('running'),
      sql<number>`(count(*) FILTER (WHERE source_removed_at IS NOT NULL))::int`.as('removed'),
    ])
    .where('organization_id', '=', row.organization_id);
  const [rules, waiting] = await Promise.all([
    (isRepository
      ? ruleQuery.where('repository_id', '=', row.id)
      : ruleQuery.where('sigmahq_path', 'is not', null).where('repository_id', 'is', null)
    ).executeTakeFirst(),
    db
      .selectFrom('sigma_sync_runs')
      .select('id')
      .where('organization_id', '=', row.organization_id)
      .where('repository_id', isRepository ? '=' : 'is', isRepository ? row.id : null)
      .where('state', '=', 'waiting')
      .orderBy('started_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
  ]);
  return {
    enabled: row.enabled,
    updateMode: row.update_mode,
    initialState: row.initial_state,
    lastCheckedAt: iso(row.last_checked_at),
    lastSuccessAt: iso(row.last_success_at),
    nextCheckAt: row.enabled ? iso(row.next_check_at) : null,
    syncing: isClaimed(row),
    problem: describeSourceError(row.last_error),
    failingSince: iso(row.failing_since),
    waitingRunId: waiting?.id ?? null,
    rules: { total: rules?.total ?? 0, running: rules?.running ?? 0, removed: rules?.removed ?? 0 },
  };
}
