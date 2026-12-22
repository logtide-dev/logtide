/**
 * Addresses, users and hosts that may not be named outside LogTide because a
 * TLP:RED incident is about them. Another incident can hold them too: a host
 * joins the incident of an address, and the title of a rule of an external
 * tool can spell it. Inside LogTide nothing changes.
 */
import { sql } from 'kysely';
import { db } from '../../database/connection.js';

/**
 * The names in RED incidents of the organization, without those a newer
 * incident of their own (they are what it is grouped by) shows without a label.
 */
export async function hiddenNames(organizationId: string): Promise<string[]> {
  const red = await db
    .selectFrom('incidents')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('tlp', '=', 'RED')
    .execute();
  // Nearly every organization, nearly always.
  if (red.length === 0) return [];
  const { rows } = await sql<{ value: string }>`
    WITH named AS (
      SELECT e.type, e.value, max(i.created_at) AS at
      FROM detection_events d
      JOIN incidents i ON i.id = d.incident_id AND i.organization_id = d.organization_id
      CROSS JOIN LATERAL jsonb_to_recordset(d.entities) AS e(type text, value text)
      WHERE d.organization_id = ${organizationId}
        AND d.incident_id = ANY(${red.map((i) => i.id)}::uuid[])
        AND d.entities IS NOT NULL AND e.type IN ('ip', 'user', 'host')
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
