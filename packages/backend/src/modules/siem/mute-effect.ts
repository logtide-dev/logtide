import { sql } from 'kysely';
import type { IncidentMuteEffect } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { sourceIdSql } from './detection-source.js';
import { MUTE_MS } from './grouping/thresholds.js';

/**
 * Whom "Just mark" silences for a security incident, and once it is a false
 * positive how many detections it silenced. Null when it holds no detections.
 */
export async function muteEffectOf(organizationId: string, incidentId: string): Promise<IncidentMuteEffect | null> {
  const about = await db
    .selectFrom('detection_events')
    .select([
      sql<number>`count(DISTINCT (primary_entity_type, primary_entity_value))::int`.as('entities'),
      sql<number>`count(DISTINCT ${sourceIdSql()})::int`.as('rules'),
    ])
    .where('organization_id', '=', organizationId)
    .where('incident_id', '=', incidentId)
    .executeTakeFirstOrThrow();
  if (about.rules === 0) return null;

  const mute = await db
    .selectFrom('incident_grouping_keys as k')
    .innerJoin('incidents as i', 'i.id', 'k.incident_id')
    .select((eb) => eb.fn.max('k.muted_until').as('until'))
    .where('k.organization_id', '=', organizationId)
    .where('i.organization_id', '=', organizationId)
    .where('k.incident_id', '=', incidentId)
    .where('i.status', '=', 'false_positive')
    .executeTakeFirst();
  if (!mute?.until) return { ...about, until: null, silenced: 0 };

  const until = new Date(mute.until);
  const { rows } = await sql<{ n: number }>`
    WITH mine AS (
      SELECT DISTINCT project_id, ${sourceIdSql()} AS source, primary_entity_type AS type, primary_entity_value AS value
      FROM detection_events WHERE organization_id = ${organizationId} AND incident_id = ${incidentId}
    )
    SELECT count(*)::int AS n FROM detection_events d
    WHERE d.organization_id = ${organizationId}
      AND d.time > ${new Date(until.getTime() - MUTE_MS)} AND d.time <= ${until}
      AND d.grouping_state = 'apart' AND d.grouping_key IS NULL AND d.incident_id IS NULL AND d.category = 'security'
      AND ${sourceIdSql('d')} IN (SELECT source FROM mine)
      AND EXISTS (SELECT 1 FROM mine m WHERE m.project_id IS NOT DISTINCT FROM d.project_id
        AND m.type = d.primary_entity_type AND m.value = d.primary_entity_value)`.execute(db);
  return { ...about, until: until.toISOString(), silenced: rows[0].n };
}
