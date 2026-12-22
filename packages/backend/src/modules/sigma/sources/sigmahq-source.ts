/** SigmaHQ as a source: only the rules the organization has imported follow it. */

import { sql } from 'kysely';
import type { SigmaHQSource, SigmaRuleState, SourceUpdateMode } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import { Claim, claimSource, nextNight, type SourceRow } from './claims.js';
import type { SourceReader } from './reading.js';
import { SourceRequestError } from './request-error.js';
import { lookAgain, startOver } from './runs.js';
import { latestRelease, namedRelease, openPackage, releaseToBrowse, storedReleases } from './sigmahq-releases.js';
import { statusOf } from './status.js';
import { countFromLaterCommit } from './stored-rules.js';

export const readSigmaHQ: SourceReader = async (row, known) => {
  const imported = await db
    .selectFrom('sigma_rules')
    .select('id')
    .where('organization_id', '=', row.organization_id)
    .where('sigmahq_path', 'is not', null)
    .limit(1)
    .executeTakeFirst();
  if (!imported) return null;
  const release = row.pinned_commit ? await namedRelease(row.pinned_commit) : await latestRelease();
  if (known.includes(release.tag)) return { commit: release.tag, rules: null };
  const { content } = await openPackage(release);
  return { commit: release.tag, rules: content, publishedAt: release.publishedAt };
};

function findRow(organizationId: string): Promise<SourceRow | undefined> {
  return db
    .selectFrom('sigma_repositories')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('kind', '=', 'sigmahq')
    .executeTakeFirst();
}

/** The row that says how SigmaHQ is updated, made the first time it is needed. */
export async function sigmahqRow(organizationId: string): Promise<SourceRow> {
  const found = await findRow(organizationId);
  if (found) return found;
  await db
    .insertInto('sigma_repositories')
    .values({
      organization_id: organizationId, project_id: null, kind: 'sigmahq', name: 'SigmaHQ', url: null, branch: null,
      created_by: null, next_check_at: nextNight(organizationId),
    })
    .onConflict((oc) => oc.doNothing())
    .execute();
  return (await findRow(organizationId))!;
}

/** Organizations that imported SigmaHQ rules before sources existed. */
export async function addMissingSigmaHQRows(): Promise<number> {
  const missing = await sql<{ organization_id: string }>`
    SELECT DISTINCT r.organization_id FROM sigma_rules r
    JOIN organizations o ON o.id = r.organization_id AND o.deleted_at IS NULL
    WHERE r.sigmahq_path IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM sigma_repositories s WHERE s.organization_id = r.organization_id AND s.kind = 'sigmahq')
  `.execute(db);
  for (const { organization_id } of missing.rows) await sigmahqRow(organization_id);
  return missing.rows.length;
}

/** Holds SigmaHQ for the organization while an import writes its rules. */
export async function claimSigmaHQ(organizationId: string): Promise<Claim> {
  const { id } = await sigmahqRow(organizationId);
  const row = await claimSource(id, organizationId);
  if (!row) throw new SourceRequestError(409, 'SigmaHQ is being synchronized for this organization. Try again in a minute.');
  return new Claim(row);
}

export async function sigmahqView(organizationId: string): Promise<SigmaHQSource> {
  const row = await sigmahqRow(organizationId);
  const status = await statusOf(row);
  let releases = await storedReleases();
  if (releases.length === 0) {
    // The first time someone looks. Still none after this: the server does not reach GitHub.
    await releaseToBrowse().catch(() => {});
    releases = await storedReleases();
  }
  const followed = releases.find((release) => release.tag === row.current_commit) ?? releases[0];
  return {
    ...status,
    newerThanRelease: followed ? await countFromLaterCommit(organizationId, followed.publishedAt) : 0,
    currentRelease: row.current_commit,
    pinnedRelease: row.pinned_commit,
    releases: releases.map((r) => ({ tag: r.tag, publishedAt: r.publishedAt?.toISOString() ?? null })),
  };
}

export async function updateSigmaHQ(
  organizationId: string,
  input: { enabled?: boolean; updateMode?: SourceUpdateMode; initialState?: SigmaRuleState; pinnedRelease?: string | null }
): Promise<void> {
  const row = await sigmahqRow(organizationId);
  const followsOther = input.pinnedRelease !== undefined && input.pinnedRelease !== row.pinned_commit;
  const reconsider = followsOther || (input.enabled === true && !row.enabled) || (input.updateMode !== undefined && input.updateMode !== row.update_mode);
  if (followsOther) await startOver(row);
  else if (reconsider) await lookAgain(row);
  await db
    .updateTable('sigma_repositories')
    .set({
      updated_at: new Date(),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.updateMode ? { update_mode: input.updateMode } : {}),
      ...(input.initialState ? { initial_state: input.initialState } : {}),
      ...(input.pinnedRelease !== undefined ? { pinned_commit: input.pinnedRelease } : {}),
      ...(reconsider ? { next_check_at: new Date() } : {}),
    })
    .where('id', '=', row.id)
    .where('organization_id', '=', organizationId)
    .execute();
}
