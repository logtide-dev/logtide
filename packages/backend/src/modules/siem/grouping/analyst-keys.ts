/**
 * What closing, reopening and "false positive" mean for the grouping keys of
 * an incident. Called inside the transaction that changes its status.
 */
import { sql } from 'kysely';
import { IncidentError } from '../../incidents/types.js';
import { sourceIdSql } from '../detection-source.js';
import { giveKey, isActive, liveKeys, lockName, type Scope, type Trx } from './store.js';
import { MUTE_MS } from './thresholds.js';

/** Every key the incidents hold or held, by project. */
async function keysOf(trx: Trx, organizationId: string, incidentIds: string[]): Promise<{ scope: Scope; keys: string[] }[]> {
  const rows = await trx
    .selectFrom('incident_grouping_keys')
    .select(['project_id', 'grouping_key'])
    .distinct()
    .where('organization_id', '=', organizationId)
    .where('incident_id', 'in', incidentIds)
    .execute();
  const byProject = new Map<string | null, string[]>();
  for (const row of rows) byProject.set(row.project_id, [...(byProject.get(row.project_id) ?? []), row.grouping_key]);
  return [...byProject].map(([projectId, keys]) => ({ scope: { organizationId, projectId }, keys }));
}

/** Names of their locks, to take before the rows of the incidents (see the lock order in store.ts). */
export async function keyLocksOf(trx: Trx, organizationId: string, incidentIds: string[]): Promise<string[]> {
  const held = await keysOf(trx, organizationId, incidentIds);
  return held.flatMap(({ scope, keys }) => keys.map((key) => lockName(scope, key)));
}

/**
 * A reopened incident takes its keys back, unless a newer active one has them:
 * two active incidents for one attacker are never allowed.
 */
export async function takeKeysBack(trx: Trx, organizationId: string, incidentId: string): Promise<void> {
  const held = await keysOf(trx, organizationId, [incidentId]);
  for (const { scope, keys } of held) {
    for (const live of (await liveKeys(trx, scope, keys)).values()) {
      if (live.incident_id === incidentId || !live.incident_status || !isActive(live.incident_status)) continue;
      const newer = await trx
        .selectFrom('incidents')
        .select(['id', 'title'])
        .where('id', '=', live.incident_id)
        .where('organization_id', '=', organizationId)
        .executeTakeFirstOrThrow();
      throw new IncidentError(
        'key_in_use',
        'A newer incident is already open for the same activity. Merge the two instead of reopening this one.',
        { conflictingIncident: newer }
      );
    }
  }
  const now = new Date();
  for (const { scope, keys } of held) {
    for (const key of keys) {
      await giveKey(trx, scope, key, incidentId, { created: now, lastDetection: now, byAnalyst: true });
    }
  }
}

/** False positive: for a day the rules of the incident open nothing for its keys. */
export async function muteKeys(trx: Trx, organizationId: string, incidentId: string): Promise<void> {
  const until = new Date(Date.now() + MUTE_MS);
  await trx
    .updateTable('incident_grouping_keys')
    .set({
      muted_until: until,
      muted_rule_ids: sql`ARRAY(
        SELECT DISTINCT ${sourceIdSql()} FROM detection_events
        WHERE organization_id = ${organizationId} AND incident_id = ${incidentId}
      )` as never,
    })
    .where('organization_id', '=', organizationId)
    .where('incident_id', '=', incidentId)
    .where('released_at', 'is', null)
    .execute();
}
