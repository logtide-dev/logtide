/**
 * Addresses, users and hosts that may not be named outside LogTide because a
 * TLP:RED incident is about them. Another incident can hold them too: a host
 * joins the incident of an address, and the title of a rule of an external
 * tool can spell it. Inside LogTide nothing changes.
 */
import { sql } from 'kysely';
import { cutBeginnings } from '@logtide/shared';
import { db } from '../../database/connection.js';

/** RED incidents looked at, the latest first, and detections and keys of each. */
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
  // A title is cut at its full length, and a long rule name before it decides where.
  const beginnings = [...new Set(texts.flatMap((t) => (t ? cutBeginnings(t) : [])))];
  const cutHere = beginnings.length === 0
    ? sql``
    : sql`OR EXISTS (
        SELECT 1 FROM generate_series(1, length(a.value) - 1) AS kept
        WHERE left(lower(a.value), kept) IN (SELECT b FROM unnest(${beginnings}::text[]) AS b))`;
  const { rows } = await sql<{ value: string }>`
    WITH red AS (
      SELECT id, created_at FROM incidents
      WHERE organization_id = ${organizationId} AND tlp = 'RED'
      ORDER BY last_event_at DESC LIMIT ${RED_INCIDENTS}
    ), about AS (
      SELECT red.created_at, e.type, e.value
      FROM red
      CROSS JOIN LATERAL (
        SELECT d.entities FROM detection_events d
        WHERE d.organization_id = ${organizationId} AND d.incident_id = red.id AND d.entities IS NOT NULL
        ORDER BY d.time DESC LIMIT ${DETECTIONS_EACH}
      ) found
      CROSS JOIN LATERAL jsonb_to_recordset(found.entities) AS e(type text, value text)
      UNION ALL
      -- One the risk score opened can hold no detection: its keys say whom it is about.
      SELECT red.created_at, k.part[1], k.part[2]
      FROM red
      CROSS JOIN LATERAL (
        SELECT regexp_match(g.grouping_key, '^(?:risk:|rule:[0-9a-f-]+:)?(ip|user|host):(.+)$') AS part
        FROM incident_grouping_keys g
        WHERE g.organization_id = ${organizationId} AND g.incident_id = red.id
        ORDER BY g.created_at DESC LIMIT ${DETECTIONS_EACH}
      ) k
      WHERE k.part IS NOT NULL
    ), each AS (
      SELECT type, value, max(created_at) AS at FROM about
      WHERE type IN ('ip', 'user', 'host') AND length(value) > 1
      GROUP BY type, value
    ), named AS (
      SELECT a.type, a.value, a.at FROM each a
      -- Only what the message says: nearly always nothing.
      WHERE strpos(${text}, lower(a.value)) > 0 ${cutHere}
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
