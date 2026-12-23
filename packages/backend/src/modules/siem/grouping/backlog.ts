/**
 * The detections an incident could not take when it opened, because there were
 * too many for one transaction. They follow in batches, after people were
 * told. What is left is written on the `created` line of the history of the
 * incident, so that the recovery job goes on where a worker stopped.
 */
import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import { withIncidentActor } from '../../incidents/actor.js';
import { attach } from './group.js';
import {
  allowCompressedWrites,
  liveKeys,
  lockIncidents,
  lockName,
  lockNames,
  RetryTransaction,
  unplacedRows,
  withRetries,
  type Scope,
  type Trx,
} from './store.js';
import { DAY_MS } from './thresholds.js';

export interface Backlog {
  scope: Scope;
  key: string;
  /** Whose history says it; the detections go to the incident that has the key. */
  incidentId: string;
  /** When it was written. What arrives later is news, and never linked from here. */
  upTo: string;
}

const BATCH = 2_000;
const SMALLEST_BATCH = 100;

interface Entry {
  projectId: string | null;
  key: string;
  upTo: string;
}

/** The caller holds the lock of the incident, or just created it. */
export async function noteBacklog(trx: Trx, { scope, key, incidentId, upTo }: Backlog): Promise<void> {
  const entry: Entry = { projectId: scope.projectId, key, upTo };
  await sql`
    UPDATE incident_history
    SET metadata = jsonb_set(coalesce(metadata, '{}'::jsonb), '{backlog}',
      coalesce(metadata->'backlog', '[]'::jsonb) || ${JSON.stringify([entry])}::jsonb)
    WHERE incident_id = ${incidentId} AND action = 'created'`.execute(trx);
}

async function clearBacklog(trx: Trx, { scope, key, incidentId, upTo }: Backlog): Promise<void> {
  const entry: Entry = { projectId: scope.projectId, key, upTo };
  await sql`
    UPDATE incident_history h
    SET metadata = CASE WHEN rest.entries IS NULL THEN h.metadata - 'backlog' ELSE jsonb_set(h.metadata, '{backlog}', rest.entries) END
    FROM (
      SELECT o.id, (SELECT jsonb_agg(e) FROM jsonb_array_elements(o.metadata->'backlog') e WHERE e <> ${JSON.stringify(entry)}::jsonb) AS entries
      FROM incident_history o WHERE o.incident_id = ${incidentId} AND o.action = 'created' AND o.metadata ? 'backlog'
    ) rest
    WHERE h.id = rest.id`.execute(trx);
}

/**
 * Links what is left for a key, newest first, until `until`. True when nothing
 * is left. The incident may have been closed or merged since: the detections
 * still belong where the key points. Only detections set apart before it
 * opened: a pending one still has to be decided, and may open the next one.
 */
export async function linkBacklog(backlog: Backlog, until: number): Promise<boolean> {
  const { scope, key } = backlog;
  let before: Date | null = null;
  let size = BATCH;
  while (Date.now() < until) {
    let step: { last: Date | null };
    try {
      step = await withRetries(() => linkBatch(backlog, before, size));
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== '57014' || size <= SMALLEST_BATCH) throw error;
      size = Math.max(SMALLEST_BATCH, Math.floor(size / 4));
      continue;
    }
    if (step.last === null) return true;
    before = step.last;
  }
  console.log(`[SiemGrouping] Older detections of ${key} (${scope.projectId}) go on in the recovery job`);
  return false;
}

function linkBatch(backlog: Backlog, before: Date | null, size: number): Promise<{ last: Date | null }> {
  const { scope, key } = backlog;
  return withIncidentActor(db, { userId: null, reason: 'source_event' }, async (trx) => {
    await sql`SELECT set_config('lock_timeout', '20s', true)`.execute(trx);
    await lockNames(trx, [lockName(scope, key)]);
    const live = (await liveKeys(trx, scope, [key])).get(key);
    const incident =
      live?.incident_id && (await lockIncidents(trx, scope.organizationId, [live.incident_id])).get(live.incident_id);
    if (live?.incident_id && (await liveKeys(trx, scope, [key])).get(key)?.incident_id !== live.incident_id) {
      throw new RetryTransaction();
    }
    let query = unplacedRows(trx, scope, key)
      .where('grouping_state', '=', 'apart')
      .where('time', '<', new Date(backlog.upTo))
      .limit(size);
    if (incident) query = query.where('time', '>', new Date(new Date(incident.created_at).getTime() - DAY_MS));
    // The page before ended here; several detections can have this very time.
    if (before) query = query.where('time', '<', new Date(before.getTime() + 1));
    const rows = incident ? await query.execute() : [];
    if (!incident || rows.length === 0) {
      await clearBacklog(trx, backlog);
      return { last: null };
    }
    const last = new Date(rows[rows.length - 1].time);
    if (last.getTime() < Date.now() - 13 * DAY_MS) await allowCompressedWrites(trx);
    await attach(trx, scope, incident, rows, { silent: true, lean: true });
    return { last };
  });
}

/** What workers that stopped left behind, for the recovery job. */
export async function leftBacklogs(since: Date): Promise<Backlog[]> {
  // tenant-scope-ok: each entry is then handled inside its own organization
  const { rows } = await sql<{ organization_id: string; incident_id: string; entries: Entry[] }>`
    SELECT i.organization_id, h.incident_id, h.metadata->'backlog' AS entries
    FROM incident_history h
    JOIN incidents i ON i.id = h.incident_id
    JOIN organizations o ON o.id = i.organization_id AND o.deleted_at IS NULL
    WHERE h.action = 'created' AND h.created_at > ${since} AND h.metadata ? 'backlog'
    ORDER BY h.created_at`.execute(db);
  return rows.flatMap((r) =>
    r.entries.map(({ projectId, key, upTo }) => ({
      scope: { organizationId: r.organization_id, projectId },
      key,
      incidentId: r.incident_id,
      upTo,
    }))
  );
}
