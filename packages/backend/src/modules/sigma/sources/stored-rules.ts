/** The rules an organization has from a source, as the differences need them. */

import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import { yamlOf } from '../rule-versions.js';
import type { SourceChange, StoredRule } from './diff.js';
import { textHash } from './rule-files.js';

const COMMIT = /^[0-9a-f]{40}$/;

export interface RuleOrigin {
  organizationId: string;
  /** Null = SigmaHQ. */
  repositoryId: string | null;
}

/**
 * Until 1.9 SigmaHQ rules came from the latest commit, which releases follow by
 * months: a release older than the last update must not take a rule back.
 */
export function isFromLaterCommit(
  rule: { sigmahq_commit: string | null; last_synced_at: Date | string | null },
  publishedAt: Date | null
): boolean {
  return (
    publishedAt !== null && COMMIT.test(rule.sigmahq_commit ?? '') &&
    rule.last_synced_at !== null && new Date(rule.last_synced_at) > publishedAt
  );
}

/** How many rules of the organization isFromLaterCommit is true for. */
export async function countFromLaterCommit(organizationId: string, publishedAt: Date | null): Promise<number> {
  if (!publishedAt) return 0;
  const row = await db
    .selectFrom('sigma_rules')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('organization_id', '=', organizationId)
    .where('repository_id', 'is', null)
    .where(sql<boolean>`sigmahq_commit ~ '^[0-9a-f]{40}$'`)
    .where('last_synced_at', '>', publishedAt)
    .executeTakeFirst();
  return row?.n ?? 0;
}

/** `publishedAt`: when the SigmaHQ release being read came out. */
export async function loadStoredRules(
  origin: RuleOrigin,
  publishedAt: Date | null = null
): Promise<StoredRule[]> {
  let query = db
    .selectFrom('sigma_rules')
    .select([
      'id', 'title', 'sigma_id', 'repository_path', 'repository_position', 'sigmahq_path', 'sigmahq_commit', 'source_hash',
      'source_removed_at', 'state', 'support_version', 'support_problems', 'conversion_status', 'repository_id', 'last_synced_at',
    ])
    .where('organization_id', '=', origin.organizationId);
  query = origin.repositoryId
    ? query.where('repository_id', '=', origin.repositoryId)
    : query.where('sigmahq_path', 'is not', null).where('repository_id', 'is', null);
  const rows = await query.orderBy('created_at').orderBy('id').execute();
  // Only SigmaHQ rules from before 1.10 have no hash yet.
  const texts = await textsOf(origin.organizationId, rows.filter((row) => row.source_hash === null).map((row) => row.id));
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    sigmaId: row.sigma_id,
    path: (origin.repositoryId ? row.repository_path : row.sigmahq_path) ?? '',
    position: origin.repositoryId ? row.repository_position : 0,
    hash: row.source_hash ?? textHash(texts.get(row.id)!),
    removed: row.source_removed_at !== null,
    state: row.state,
    check: {
      support_version: row.support_version, support_problems: row.support_problems,
      conversion_status: row.conversion_status, sigmahq_path: row.sigmahq_path, repository_id: row.repository_id,
    },
    newerThanSource: !origin.repositoryId && isFromLaterCommit(row, publishedAt),
  }));
}

async function textsOf(organizationId: string, ruleIds: string[]): Promise<Map<string, string>> {
  if (ruleIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('sigma_rules')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('id', '=', sql<string>`ANY(${ruleIds}::uuid[])`)
    .execute();
  return new Map(rows.map((row) => [row.id, yamlOf(row)]));
}

/** The text each rule has now, for the changes that replace it. */
export async function withTextBefore(organizationId: string, changes: SourceChange[]): Promise<SourceChange[]> {
  const replaces = (change: SourceChange) => change.ruleId !== null && (change.afterYaml !== null || change.kind === 'removed');
  const texts = await textsOf(organizationId, changes.filter(replaces).map((change) => change.ruleId!));
  return changes.map((change) => (replaces(change) ? { ...change, beforeYaml: texts.get(change.ruleId!) ?? null } : change));
}

/** Titles of the organization's other rules that have one of these Sigma ids. */
export async function titlesElsewhere(origin: RuleOrigin, sigmaIds: string[]): Promise<Map<string, string>> {
  if (sigmaIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('sigma_rules')
    .select(['sigma_id', 'title'])
    .where('organization_id', '=', origin.organizationId)
    .where('sigma_id', '=', sql<string>`ANY(${sigmaIds}::text[])`)
    .where(sql<boolean>`repository_id IS DISTINCT FROM ${origin.repositoryId}::uuid`)
    .execute();
  return new Map(rows.map((row) => [row.sigma_id!, row.title]));
}

/** The rules a run found as they were are now known to be the ones of this commit. */
export async function confirmUnchanged(origin: RuleOrigin, commit: string, ruleIds: string[]): Promise<void> {
  if (ruleIds.length === 0) return;
  await db
    .updateTable('sigma_rules')
    .set({ last_synced_at: new Date(), ...(origin.repositoryId ? { repository_commit: commit } : { sigmahq_commit: commit }) })
    .where('organization_id', '=', origin.organizationId)
    .where('id', '=', sql<string>`ANY(${ruleIds}::uuid[])`)
    .execute();
}
