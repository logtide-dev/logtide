/**
 * Addresses, users and hosts that may not be named outside LogTide because a
 * TLP:RED incident is about them. Another incident can hold them too: a host
 * joins the incident of an address, and the title of a rule of an external
 * tool can spell it. Inside LogTide nothing changes.
 */
import { sql } from 'kysely';
import { db } from '../../database/connection.js';

/** RED incidents looked at, the latest first, and detections of each. */
const RED_INCIDENTS = 100;
const DETECTIONS_EACH = 1_000;

/**
 * The names in these texts that a RED incident of the organization is about,
 * without those a newer incident of their own (they are what it is grouped by)
 * shows without a label. One read, whatever the number of names.
 */
export async function hiddenNames(organizationId: string, texts: (string | null | undefined)[]): Promise<string[]> {
  const text = texts.filter(Boolean).join('\n').toLowerCase();
  if (!text) return [];
  const { rows } = await sql<{ value: string }>`
    WITH red AS (
      SELECT id, created_at FROM incidents
      WHERE organization_id = ${organizationId} AND tlp = 'RED'
      ORDER BY last_event_at DESC LIMIT ${RED_INCIDENTS}
    ), named AS (
      SELECT e.type, e.value, max(red.created_at) AS at
      FROM red
      CROSS JOIN LATERAL (
        SELECT d.entities FROM detection_events d
        WHERE d.organization_id = ${organizationId} AND d.incident_id = red.id AND d.entities IS NOT NULL
        ORDER BY d.time DESC LIMIT ${DETECTIONS_EACH}
      ) found
      CROSS JOIN LATERAL jsonb_to_recordset(found.entities) AS e(type text, value text)
      WHERE e.type IN ('ip', 'user', 'host') AND length(e.value) > 1
        -- Only what the message says: nearly always nothing.
        AND strpos(${text}, lower(e.value)) > 0
      GROUP BY e.type, e.value
    )
    SELECT DISTINCT n.value FROM named n
    WHERE NOT EXISTS (
      SELECT 1 FROM detection_events d
      JOIN incidents i ON i.id = d.incident_id AND i.organization_id = d.organization_id
      WHERE d.organization_id = ${organizationId}
        AND d.entities @> jsonb_build_array(jsonb_build_object('type', n.type, 'value', n.value))
        AND d.primary_entity_type = n.type AND d.primary_entity_value = n.value
        AND i.created_at > n.at AND i.tlp IS DISTINCT FROM 'RED'
    )`.execute(db);
  return rows.map((r) => r.value);
}
