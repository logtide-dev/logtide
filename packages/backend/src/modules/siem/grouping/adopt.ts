/**
 * Detections without a grouping state: the ones that waited for the job of the
 * old version when it was upgraded, and the ones an old worker still writes
 * next to the new ones. Only the last minutes: what is older was already
 * looked at by the old job, and must not open anything now.
 */
import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import { sourceIdOf } from '../detection-source.js';
import { loadEntityContext } from './context.js';
import { entitiesOf, type EntityContext } from './entity.js';
import { groupingKey } from './key.js';
import { entityColumns } from './record.js';

const RECENT_MS = 10 * 60_000;
const LIMIT = 5_000;

export async function adoptStateless(before: Date): Promise<number> {
  // tenant-scope-ok: every row is then read and written with its own organization
  const { rows } = await sql<{
    id: string; time: Date; organization_id: string; project_id: string | null; service: string; log_message: string;
    matched_fields: Record<string, unknown> | null; sigma_rule_id: string; loud: boolean;
  }>`
    SELECT d.id, d.time, d.organization_id, d.project_id, d.service, d.log_message, d.matched_fields, d.sigma_rule_id,
      (r.state = 'production' AND (r.quiet_until IS NULL OR r.quiet_until < now())) AS loud
    FROM detection_events d
    JOIN sigma_rules r ON r.id = d.sigma_rule_id AND r.organization_id = d.organization_id
    JOIN organizations o ON o.id = d.organization_id AND o.deleted_at IS NULL
    WHERE d.time > ${new Date(before.getTime() - RECENT_MS)} AND d.time < ${before}
      AND d.grouping_state IS NULL AND d.incident_id IS NULL AND d.category = 'security'
    ORDER BY d.time LIMIT ${LIMIT}`.execute(db);

  const contexts = new Map<string, EntityContext>();
  for (const row of rows) {
    const scope = `${row.organization_id}:${row.project_id}`;
    const context = contexts.get(scope) ?? (await loadEntityContext(row.organization_id, row.project_id));
    contexts.set(scope, context);
    const found = entitiesOf(
      { service: row.service, message: row.log_message, metadata: row.matched_fields ?? undefined },
      context
    );
    await db
      .updateTable('detection_events')
      .set({
        ...entityColumns(found),
        grouping_state: row.loud ? 'pending' : 'apart',
        grouping_key: row.loud
          ? groupingKey(found.primary, sourceIdOf({ ...row, detector_id: null, external_rule_id: null }))
          : null,
      })
      .where('id', '=', row.id)
      .where('time', '>=', new Date(row.time))
      .where('time', '<', new Date(new Date(row.time).getTime() + 1))
      .where('organization_id', '=', row.organization_id)
      .where('grouping_state', 'is', null)
      .where('incident_id', 'is', null)
      .execute();
  }
  return rows.length;
}
