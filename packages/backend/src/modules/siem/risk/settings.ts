/**
 * The two switches of the risk score. Both are off until somebody turns them
 * on, and only what was recorded from that moment counts.
 */
import { sql, type Kysely } from 'kysely';
import { db } from '../../../database/connection.js';
import type { Database } from '../../../database/types.js';
import type { Trx } from '../grouping/store.js';
import type { EntityType } from './types.js';

export interface RiskSettings {
  /** Since when addresses and hosts are scored; null = off. */
  entitiesSince: Date | null;
  /** Since when users are scored; null = off. */
  usersSince: Date | null;
}

const OFF: RiskSettings = { entitiesSince: null, usersSince: null };

export async function loadRiskSettings(executor: Kysely<Database>, organizationId: string): Promise<RiskSettings> {
  const row = await executor
    .selectFrom('organization_detection_settings as s')
    .innerJoin('organizations as o', 'o.id', 's.organization_id')
    .select(['s.entity_risk_enabled_at', 's.user_risk_enabled', 's.user_risk_enabled_at'])
    .where('s.organization_id', '=', organizationId)
    .where('o.deleted_at', 'is', null)
    .executeTakeFirst();
  if (!row) return OFF;
  return {
    entitiesSince: row.entity_risk_enabled_at ? new Date(row.entity_risk_enabled_at) : null,
    usersSince: row.user_risk_enabled && row.user_risk_enabled_at ? new Date(row.user_risk_enabled_at) : null,
  };
}

/** Since when entities of this type are scored; null = they are not. */
export function scoredSince(settings: RiskSettings, type: EntityType): Date | null {
  return type === 'user' ? settings.usersSince : settings.entitiesSince;
}

const lockOf = (organizationId: string) => `risk:settings:${organizationId}`;

/** Held by every evaluation, so that a switch never changes under it. Taken before any key lock. */
export async function shareSettingsLock(trx: Trx, organizationId: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${lockOf(organizationId)}, 0))`.execute(trx);
}

/**
 * Turns the switches given on or off. Turning the score of users off deletes
 * what was derived about them: their resets and the keys of their score.
 * Incidents and detections are records and stay.
 */
export async function saveRiskSettings(
  organizationId: string,
  change: { entities?: boolean; users?: boolean },
  userId: string
): Promise<{ before: RiskSettings; after: RiskSettings }> {
  return db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockOf(organizationId)}, 0))`.execute(trx);
    const before = await loadRiskSettings(trx, organizationId);
    const now = sql<Date>`now()`;
    const set: Record<string, unknown> = {};
    if (change.entities !== undefined && change.entities !== (before.entitiesSince !== null)) {
      set.entity_risk_enabled_at = change.entities ? now : null;
    }
    if (change.users !== undefined && change.users !== (before.usersSince !== null)) {
      set.user_risk_enabled = change.users;
      set.user_risk_enabled_at = change.users ? now : null;
      set.user_risk_enabled_by = change.users ? userId : null;
    }
    if (Object.keys(set).length === 0) return { before, after: before };
    // Turned off altogether, or on again: the recovery job has nothing to catch up with.
    const isOn = (now: boolean | undefined, was: Date | null) => now ?? was !== null;
    const wasOn = before.entitiesSince !== null || before.usersSince !== null;
    if (!wasOn || !(isOn(change.entities, before.entitiesSince) || isOn(change.users, before.usersSince))) {
      set.risk_swept_until = null;
      set.risk_swept_id = null;
    }
    await trx
      .insertInto('organization_detection_settings')
      .values({ organization_id: organizationId, ...set } as never)
      .onConflict((oc) => oc.column('organization_id').doUpdateSet({ ...set, updated_at: now } as never))
      .execute();
    if (set.user_risk_enabled === false) {
      await trx
        .deleteFrom('entity_risk_resets')
        .where('organization_id', '=', organizationId)
        .where('entity_type', '=', 'user')
        .execute();
      await trx
        .deleteFrom('incident_grouping_keys')
        .where('organization_id', '=', organizationId)
        .where('grouping_key', 'like', 'risk:user:%')
        .execute();
    }
    return { before, after: await loadRiskSettings(trx, organizationId) };
  });
}
