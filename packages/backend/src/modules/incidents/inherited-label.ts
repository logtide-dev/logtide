/**
 * The TLP label an incident starts with. One that goes on from a labelled
 * incident is about the same attacker: without the label its first notice
 * would send out the address the other one was hiding. The label is written
 * with the incident, before any notice exists; people can change it as usual.
 */
import { sql, type Kysely, type Transaction } from 'kysely';
import { stricterTlp, type Tlp } from '@logtide/shared';
import type { Database } from '../../database/types.js';

/** previous: of the same key. split: its detections were there. linked: it is about the same entity. */
export type InheritedFrom = 'previous' | 'split' | 'linked';

export interface InheritedLabel {
  tlp: Tlp;
  from: InheritedFrom;
  incidentId: string;
}

/** The strictest label of these incidents, or of what they were merged into. Null when none has one. */
export async function inheritedLabel(
  executor: Kysely<Database> | Transaction<Database>,
  organizationId: string,
  sources: { from: InheritedFrom; ids: (string | null | undefined)[] }[]
): Promise<InheritedLabel | null> {
  const ids = [...new Set(sources.flatMap((s) => s.ids).filter((id): id is string => !!id))];
  if (ids.length === 0) return null;
  const rows = await executor
    .selectFrom('incidents as i')
    .leftJoin('incidents as m', (join) =>
      join.onRef('m.id', '=', 'i.merged_into_incident_id').onRef('m.organization_id', '=', 'i.organization_id')
    )
    .select(['i.id', 'i.tlp', 'm.tlp as merged_tlp'])
    .where('i.organization_id', '=', organizationId)
    .where('i.id', 'in', ids)
    .execute();
  const labels = new Map(rows.map((r) => [r.id, stricterTlp(r.tlp, r.merged_tlp)]));

  let found: InheritedLabel | null = null;
  for (const { from, ids: own } of sources) {
    for (const incidentId of own) {
      const tlp = incidentId ? labels.get(incidentId) : null;
      if (!incidentId || !tlp || (found && stricterTlp(found.tlp, tlp) === found.tlp)) continue;
      found = { tlp, from, incidentId };
    }
  }
  return found;
}

/** How long after its last incident a source still passes the label on. */
const SOURCE_LABEL_DAYS = 14;

/**
 * The latest incident of an alert rule, monitor or host, unless it ended long
 * ago. These have no `previous_incident_id`: the source itself is the link.
 */
export async function latestIncidentOfSource(
  executor: Kysely<Database> | Transaction<Database>,
  organizationId: string,
  column: 'alert_rule_id' | 'monitor_id' | 'hardware_host_id',
  sourceId: string
): Promise<string | null> {
  const row = await executor
    .selectFrom('incidents')
    .select([
      'id',
      sql<boolean>`greatest(created_at, last_event_at, resolved_at) > now() - make_interval(days => ${SOURCE_LABEL_DAYS}::int)`.as('recent'),
    ])
    .where('organization_id', '=', organizationId)
    .where(column, '=', sourceId)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row?.recent ? row.id : null;
}

/** The history of the new incident says where its label comes from. */
export async function noteInheritedLabel(
  executor: Kysely<Database> | Transaction<Database>,
  incidentId: string,
  label: InheritedLabel | null,
  userId: string | null = null
): Promise<void> {
  if (!label) return;
  await executor
    .insertInto('incident_history')
    .values({
      incident_id: incidentId,
      user_id: userId,
      action: 'tlp_change',
      field_name: 'tlp',
      old_value: null,
      new_value: label.tlp,
      metadata: { reason: 'inherited', from: label.from, fromIncidentId: label.incidentId },
    })
    .execute();
}
