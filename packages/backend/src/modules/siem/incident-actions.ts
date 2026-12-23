/**
 * What analysts do with detections and incidents: create, add, merge, delete.
 * Same locks as the grouping job (grouping/store.ts), so both can work on the
 * same attacker at the same time.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { stricterTlp, type DetectionGroupRef, type IncidentHistoryAction, type Severity, type Tlp } from '@logtide/shared';
import { db } from '../../database/connection.js';
import type { PendingNoticeRow } from '../../database/types.js';
import { withIncidentActor } from '../incidents/actor.js';
import { adminsOnly } from '../incidents/people.js';
import { IncidentError } from '../incidents/types.js';
import { inheritedLabel, noteInheritedLabel } from '../incidents/inherited-label.js';
import { USER_RISK_TITLE, userRiskIncidents } from './risk/outgoing.js';
import { restrictDeliveriesOfDeleted } from '../incidents/outgoing.js';
import { fromSources, sourceIdOf } from './detection-source.js';
import { crowdOf, describeRules, summarize, titleFor, withDetections } from './grouping/aggregate.js';
import { keyLocksOf } from './grouping/analyst-keys.js';
import { groupingKey, isPublicAddressKey } from './grouping/key.js';
import {
  allowCompressedWrites,
  DETECTION_COLUMNS,
  giveKey,
  isActive,
  liveKeys,
  lockIncidents,
  lockName,
  lockNames,
  RetryTransaction,
  withRetries,
  type DetectionRow,
  type IncidentDbRow,
  type Scope,
  type Trx,
} from './grouping/store.js';
import { highestSeverity, isMoreSevere } from './grouping/thresholds.js';

export const MAX_SELECTED = 10_000;
/** Keys that follow an analyst's choice; past this the selection is no longer one attacker. */
const MAX_KEYS = 200;

export interface DetectionSelection {
  organizationId: string;
  detectionIds?: string[];
  /** Rows of the grouped list: everything they stand for. */
  groups?: DetectionGroupRef[];
  /** Incidents whose detections this person may not know of, nor move. */
  hidden?: string[];
}

interface Actor {
  /** Null for a token that belongs to an organization. */
  userId: string | null;
}

function analystTransaction<T>(actor: Actor, run: (trx: Trx) => Promise<T>): Promise<T> {
  return withRetries(() =>
    withIncidentActor(db, { userId: actor.userId, reason: 'manual' }, async (trx) => {
      await sql`SELECT set_config('lock_timeout', '10s', true), set_config('statement_timeout', '120s', true)`.execute(trx);
      await allowCompressedWrites(trx);
      return run(trx);
    })
  );
}

async function select(trx: Trx, selection: DetectionSelection): Promise<DetectionRow[]> {
  const rows = new Map<string, DetectionRow>();
  const base = () =>
    trx.selectFrom('detection_events').select(DETECTION_COLUMNS).where('organization_id', '=', selection.organizationId);
  if (selection.detectionIds?.length) {
    const wanted = [...new Set(selection.detectionIds)];
    const byId = (ids: string[]) => base().where('id', '=', sql<string>`ANY(${ids}::uuid[])`);
    // With an index first; detections from before 1.10 have no state and take a scan.
    for (const row of await byId(wanted).where('grouping_state', 'is not', null).execute()) rows.set(row.id, row);
    const missing = wanted.filter((id) => !rows.has(id));
    if (missing.length > 0) for (const row of await byId(missing).execute()) rows.set(row.id, row);
    if (rows.size !== wanted.length) throw new IncidentError('detections_not_found', 'Some detections were not found');
  }
  for (const group of selection.groups ?? []) {
    const ruleId = group.ruleId ?? group.sigmaRuleId;
    if (!ruleId || (group.incidentId && selection.hidden?.includes(group.incidentId))) continue;
    const found = await base()
      .where(fromSources([ruleId]))
      .where('service', '=', group.service)
      .where('severity', '=', group.severity)
      .where('project_id', group.projectId === null ? 'is' : '=', group.projectId)
      .where((eb) =>
        group.incidentId !== null
          ? eb('incident_id', '=', group.incidentId)
          : // The list shows the hidden ones as if in no incident.
            eb.or([eb('incident_id', 'is', null), sql<boolean>`incident_id = ANY(${selection.hidden ?? []}::uuid[])`])
      )
      .where('primary_entity_type', group.entity === null ? 'is' : '=', group.entity?.type ?? null)
      .where('primary_entity_value', group.entity === null ? 'is' : '=', group.entity?.value ?? null)
      .where('time', '>=', new Date(group.from))
      // `to` lost its microseconds on the way to the page.
      .where('time', '<', new Date(new Date(group.to).getTime() + 1))
      .limit(MAX_SELECTED + 1)
      .execute();
    for (const row of found) rows.set(row.id, row);
    if (rows.size > MAX_SELECTED) break;
  }
  if (rows.size === 0) throw new IncidentError('detections_not_found', 'No detections match the selection');
  if (rows.size > MAX_SELECTED) {
    throw new IncidentError(
      'too_many_detections',
      `At most ${MAX_SELECTED.toLocaleString('en-US')} detections at a time. Choose a shorter period.`
    );
  }
  return [...rows.values()];
}

/** Also for detections that lost their key (quiet or muted): the analyst decided they count. */
function keyOf(row: DetectionRow): string | null {
  if (row.grouping_key) return row.grouping_key;
  if (!row.primary_entity_type || !row.primary_entity_value) return null;
  const { primary_entity_type: type, primary_entity_value: value } = row;
  const isPublicIp = (row.entities ?? []).some((e) => e.type === type && e.value === value && e.isPublicIp);
  return groupingKey({ type, value, isPublicIp }, sourceIdOf(row));
}

interface ScopedKey {
  scope: Scope;
  key: string;
}

/** Keys of the detections by the name of their lock. */
function keysOf(organizationId: string, rows: DetectionRow[]): Map<string, ScopedKey> {
  const keys = new Map<string, ScopedKey>();
  for (const row of rows) {
    const key = keyOf(row);
    const scope = { organizationId, projectId: row.project_id };
    if (key && keys.size < MAX_KEYS) keys.set(lockName(scope, key), { scope, key });
  }
  return keys;
}

async function writeHistory(
  trx: Trx,
  incidentId: string,
  actor: Actor,
  action: IncidentHistoryAction,
  metadata: Record<string, unknown> | null
): Promise<void> {
  await trx
    .insertInto('incident_history')
    .values({
      incident_id: incidentId,
      user_id: actor.userId,
      action,
      field_name: null,
      old_value: null,
      new_value: null,
      metadata,
    })
    .execute();
}

/**
 * Locks everything a move touches and reads the selection again. Returns the
 * rows not yet in `targetId` and the locked incidents.
 */
async function lockForMove(trx: Trx, selection: DetectionSelection, targetId: string | null, move: boolean) {
  const { organizationId } = selection;
  const chosen = await select(trx, selection);
  // Also when it is closed: its count would tell which ones left.
  if ([targetId, ...chosen.map((r) => r.incident_id)].some((id) => id && selection.hidden?.includes(id))) throw adminsOnly();
  const keys = keysOf(organizationId, chosen);
  await lockNames(trx, [...keys.keys()]);
  const rows = (await select(trx, selection)).filter((r) => targetId === null || r.incident_id !== targetId);
  const holders = [...new Set(rows.map((r) => r.incident_id))].filter((id): id is string => id !== null);
  const incidents = await lockIncidents(trx, organizationId, targetId ? [targetId, ...holders] : holders);

  // The job or another analyst may have moved some before the incidents were locked.
  const again = new Map((await select(trx, selection)).map((r) => [r.id, r.incident_id]));
  if (rows.some((r) => again.get(r.id) !== r.incident_id)) throw new RetryTransaction();

  const busy = holders.filter((id) => isActive(incidents.get(id)!.status));
  if (busy.length > 0 && !move) {
    throw new IncidentError('already_in_incident', 'Some of these detections are already in an open incident', {
      incidents: busy.map((id) => ({ id, title: incidents.get(id)!.title })),
    });
  }
  return { rows, incidents, keys: [...keys.values()] };
}

/** Moves locked rows into a locked, or just created, incident. */
async function moveInto(
  trx: Trx,
  organizationId: string,
  targetId: string,
  active: boolean,
  locked: { rows: DetectionRow[]; keys: ScopedKey[] },
  actor: Actor
): Promise<void> {
  const times = locked.rows.map((r) => new Date(r.time).getTime());
  await trx
    .updateTable('detection_events')
    .set({ incident_id: targetId, grouping_state: 'grouped' })
    .where('organization_id', '=', organizationId)
    .where('id', '=', sql<string>`ANY(${locked.rows.map((r) => r.id)}::uuid[])`)
    .where('time', '>=', new Date(Math.min(...times)))
    .where('time', '<', new Date(Math.max(...times) + 1))
    .execute();

  const lost = new Map<string, number>();
  for (const row of locked.rows) if (row.incident_id) lost.set(row.incident_id, (lost.get(row.incident_id) ?? 0) + 1);
  for (const [id, count] of lost) {
    await trx
      .updateTable('incidents')
      .set({ detection_count: sql`greatest(0, detection_count - ${count})` })
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .execute();
    await writeHistory(trx, id, actor, 'detections_moved', { count, toIncidentId: targetId });
  }

  // New detections of the same attackers follow the choice of the analyst.
  if (!active) return;
  const now = new Date();
  for (const { scope, key } of locked.keys) {
    await giveKey(trx, scope, key, targetId, { created: now, lastDetection: now, byAnalyst: true });
  }
}

export interface CreateFromDetectionsInput extends DetectionSelection {
  title?: string;
  description?: string;
  severity?: Severity;
  assigneeId?: string | null;
  projectId?: string;
  /** Take detections out of the open incidents they are in. */
  move?: boolean;
}

/** A new incident from detections; what is not given comes from them. Returns its id. */
export async function createFromDetections(input: CreateFromDetectionsInput, actor: Actor): Promise<string> {
  return analystTransaction(actor, async (trx) => {
    const locked = await lockForMove(trx, input, null, input.move ?? false);
    const facts = summarize(locked.rows);
    const projects = new Set(locked.rows.map((r) => r.project_id));
    const first = locked.rows.find((r) => r.severity === facts.severity)!;
    const rules = new Set(locked.rows.map(sourceIdOf));
    const people = new Set(locked.rows.map((r) => `${r.primary_entity_type}:${r.primary_entity_value}`));
    const id = randomUUID();
    // Taken out of an incident, or of an attacker whose last incident had a label.
    const label = await inheritedLabel(trx, input.organizationId, [
      { from: 'split', ids: [...locked.incidents.keys()] },
      { from: 'previous', ids: await lastIncidentsOf(trx, locked.keys) },
    ]);
    await trx
      .insertInto('incidents')
      .values({
        id,
        organization_id: input.organizationId,
        project_id: input.projectId ?? (projects.size === 1 ? [...projects][0] : null),
        title:
          input.title ??
          titleFor(first, {
            campaign: people.size > 1 && rules.size === 1 ? crowdOf(locked.rows) : null,
            publicAddress: isPublicAddressKey(keyOf(first)),
          }),
        description: input.description ?? describeRules(locked.rows.map((r) => r.rule_title)),
        status: 'open',
        source: 'sigma',
        assignee_id: input.assigneeId ?? null,
        detection_count: locked.rows.length,
        ...facts,
        tlp: label?.tlp ?? null,
        severity: input.severity ?? facts.severity,
        manual_severity: input.severity ?? null,
        pending_notice: JSON.stringify({ id: randomUUID(), kind: 'opened' }),
      })
      .execute();
    await writeHistory(trx, id, actor, 'created', { detections: locked.rows.length });
    await noteInheritedLabel(trx, id, label, actor.userId);
    await moveInto(trx, input.organizationId, id, true, locked, actor);
    return id;
  });
}

/** The incidents these keys feed or fed last. */
async function lastIncidentsOf(trx: Trx, keys: ScopedKey[]): Promise<(string | null)[]> {
  const byProject = new Map<string | null, { scope: Scope; keys: string[] }>();
  for (const { scope, key } of keys) {
    const known = byProject.get(scope.projectId) ?? { scope, keys: [] };
    known.keys.push(key);
    byProject.set(scope.projectId, known);
  }
  const found: (string | null)[] = [];
  for (const { scope, keys: own } of byProject.values()) {
    for (const live of (await liveKeys(trx, scope, own)).values()) found.push(live.incident_id);
  }
  return found;
}

function strictestTlp(incidents: IncidentDbRow[]): Tlp | null {
  return incidents.reduce<Tlp | null>((strictest, i) => stricterTlp(strictest, i.tlp), null);
}

function assertSecurity(incident: IncidentDbRow): void {
  if (incident.merged_into_incident_id) {
    throw new IncidentError('merged', 'This incident was merged into another one', {
      mergedIntoIncidentId: incident.merged_into_incident_id,
    });
  }
  if (incident.source !== 'sigma' && incident.source !== 'manual') {
    throw new IncidentError('invalid_source', 'Only security and manual incidents hold detections');
  }
}

/** Adds detections to an incident; returns how many were not in it yet, null when there is no such incident. */
export async function addDetections(
  incidentId: string,
  input: DetectionSelection & { move?: boolean },
  actor: Actor
): Promise<number | null> {
  return analystTransaction(actor, async (trx) => {
    const locked = await lockForMove(trx, input, incidentId, input.move ?? false);
    const incident = locked.incidents.get(incidentId);
    if (!incident) return null;
    assertSecurity(incident);
    if (locked.rows.length === 0) return 0;
    await moveInto(trx, input.organizationId, incidentId, isActive(incident.status), locked, actor);
    await trx
      .updateTable('incidents')
      .set({
        ...withDetections(incident, locked.rows),
        source: 'sigma',
        tlp: strictestTlp([...locked.incidents.values()]),
      })
      .where('id', '=', incidentId)
      .where('organization_id', '=', input.organizationId)
      .execute();
    await writeHistory(trx, incidentId, actor, 'detections_added', { count: locked.rows.length });
    return locked.rows.length;
  });
}

/**
 * The notice of the incident that stays, once it holds both. What waited for
 * the other one was not told to anybody yet, and the merge must not hide it.
 * `title` is how the notice calls the other one.
 */
function noticeOfBoth(target: IncidentDbRow, absorbed: IncidentDbRow, title: string): PendingNoticeRow | null {
  const [own, other] = [target.pending_notice, absorbed.pending_notice];
  if (!other || own?.kind === 'opened') return own;
  if (!own && !target.notified_at) return other;
  const rose = !target.manual_severity && isMoreSevere(absorbed.severity, target.severity);
  const severityFrom = own?.severityFrom ?? (rose ? target.severity : undefined);
  const rules = [
    ...new Set([...(own?.rules ?? []), ...(other.rules ?? []), ...(other.kind === 'opened' ? [title] : [])]),
  ].slice(0, 20);
  // Counted from what people were told about the incident that stays.
  const grownFrom = own?.grownFrom ?? (other.grownFrom !== undefined ? (target.notified_count ?? other.grownFrom) : undefined);
  if (!severityFrom && rules.length === 0 && grownFrom === undefined) return own;
  return {
    ...own,
    id: randomUUID(),
    kind: 'updated',
    ...(severityFrom && { severityFrom }),
    rules,
    ...(grownFrom !== undefined && { grownFrom }),
    ...((own?.held || other.held) && { held: true }),
  };
}

/**
 * Merges two incidents into the older one, whatever the order given:
 * detections, comments, channels and keys move, the other one is resolved with
 * a reference. Active when one of the two was. Null when one does not exist.
 */
export async function mergeIncidents(
  organizationId: string,
  ids: [string, string],
  actor: Actor
): Promise<{ targetId: string; absorbedId: string } | null> {
  if (ids[0] === ids[1]) throw new IncidentError('merge_not_allowed', 'An incident cannot be merged with itself');
  return analystTransaction(actor, async (trx) => {
    // The keys too, so that no job opens an incident for one while it moves.
    const names = await keyLocksOf(trx, organizationId, ids);
    await lockNames(trx, names);
    const incidents = [...(await lockIncidents(trx, organizationId, ids)).values()];
    if ((await keyLocksOf(trx, organizationId, ids)).some((name) => !names.includes(name))) throw new RetryTransaction();
    if (incidents.length !== 2) return null;
    incidents.forEach(assertSecurity);
    const [target, absorbed] = incidents.sort(
      (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime() || (a.id < b.id ? -1 : 1)
    );

    const moved = await trx
      .updateTable('detection_events')
      .set({ incident_id: target.id })
      .where('organization_id', '=', organizationId)
      .where('incident_id', '=', absorbed.id)
      .executeTakeFirst();
    const count = Number(moved.numUpdatedRows);
    await trx.updateTable('incident_comments').set({ incident_id: target.id }).where('incident_id', '=', absorbed.id).execute();
    await trx.updateTable('incident_alerts').set({ incident_id: target.id }).where('incident_id', '=', absorbed.id).execute();
    await trx
      .updateTable('detector_addresses')
      .set({ incident_id: target.id })
      .where('organization_id', '=', organizationId)
      .where('incident_id', '=', absorbed.id)
      .execute();
    await sql`
      INSERT INTO incident_channels (incident_id, channel_id)
      SELECT ${target.id}, channel_id FROM incident_channels WHERE incident_id = ${absorbed.id}
      ON CONFLICT DO NOTHING`.execute(trx);

    const active = [target, absorbed].filter((i) => isActive(i.status));
    const now = new Date();
    await trx
      .updateTable('incident_grouping_keys')
      .set({ incident_id: target.id })
      .where('organization_id', '=', organizationId)
      .where('incident_id', '=', absorbed.id)
      .execute();
    if (active.length > 0) {
      await trx
        .updateTable('incident_grouping_keys')
        .set({ created_at: now, last_detection_at: now, muted_until: null, muted_rule_ids: null })
        .where('organization_id', '=', organizationId)
        .where('incident_id', '=', target.id)
        .where('released_at', 'is', null)
        .execute();
    }

    // The notice can leave LogTide, where the score of a user names nobody.
    const ofUser = await userRiskIncidents(organizationId, [absorbed.id], trx);
    const absorbedTitle = ofUser.has(absorbed.id) ? USER_RISK_TITLE : absorbed.title;
    const notice = absorbed.pending_notice && noticeOfBoth(target, absorbed, absorbedTitle);

    const union = (a: string[] | null, b: string[] | null) => {
      const all = [...new Set([...(a ?? []), ...(b ?? [])])];
      return all.length > 0 ? all.slice(0, 200) : null;
    };
    const dates = (pick: 'time_window_start' | 'time_window_end' | 'last_event_at') =>
      [target[pick], absorbed[pick]].filter((d) => d !== null).map((d) => new Date(d!).getTime());
    const joined = (a: Record<string, unknown> | null, b: Record<string, unknown> | null) =>
      a || b ? { ...b, ...a } : null;
    const starts = dates('time_window_start');
    const ends = dates('time_window_end');
    // The older one goes on with the status of whichever is still worked on.
    const status = isActive(target.status) ? target : (active[0] ?? target);
    await trx
      .updateTable('incidents')
      .set({
        detection_count: target.detection_count + count,
        time_window_start: starts.length ? new Date(Math.min(...starts)) : null,
        time_window_end: ends.length ? new Date(Math.max(...ends)) : null,
        last_event_at: new Date(Math.max(...dates('last_event_at'))),
        affected_services: union(target.affected_services, absorbed.affected_services),
        mitre_tactics: union(target.mitre_tactics, absorbed.mitre_tactics),
        mitre_techniques: union(target.mitre_techniques, absorbed.mitre_techniques),
        ip_reputation: joined(target.ip_reputation, absorbed.ip_reputation),
        geo_data: joined(target.geo_data, absorbed.geo_data),
        ...(!target.manual_severity &&
          isMoreSevere(absorbed.severity, target.severity) && {
            severity: highestSeverity([target.severity, absorbed.severity]),
          }),
        assignee_id: target.assignee_id ?? absorbed.assignee_id,
        // Never less strict than either side: it now holds both.
        tlp: stricterTlp(target.tlp, absorbed.tlp),
        priority: target.priority ?? absorbed.priority,
        case_reference: target.case_reference ?? absorbed.case_reference,
        ...(status !== target && {
          status: status.status,
          acknowledged_at: status.acknowledged_at,
          acknowledged_by: status.acknowledged_by,
        }),
        ...(target.source !== absorbed.source && { source: 'sigma' }),
        ...(target.previous_incident_id === absorbed.id && { previous_incident_id: null }),
        ...(!target.notified_at && { notified_at: absorbed.notified_at }),
        ...(notice && { pending_notice: JSON.stringify(notice) }),
      })
      .where('id', '=', target.id)
      .where('organization_id', '=', organizationId)
      .execute();
    // Incidents merged into the absorbed one before point to where things are now.
    await trx
      .updateTable('incidents')
      .set({ merged_into_incident_id: target.id })
      .where('organization_id', '=', organizationId)
      .where('merged_into_incident_id', '=', absorbed.id)
      .execute();
    await trx
      .updateTable('incidents')
      .set({
        merged_into_incident_id: target.id,
        detection_count: 0,
        pending_notice: null,
        ...(absorbed.status !== 'resolved' && { status: 'resolved', resolved_at: now, resolved_by: actor.userId }),
      })
      .where('id', '=', absorbed.id)
      .where('organization_id', '=', organizationId)
      .execute();
    await writeHistory(trx, target.id, actor, 'merged', { absorbedIncidentId: absorbed.id, title: absorbed.title, count });
    await writeHistory(trx, absorbed.id, actor, 'merged_into', { incidentId: target.id, title: target.title, count });
    return { targetId: target.id, absorbedId: absorbed.id };
  });
}

/** Deletes an incident; its detections stay, and no longer count towards a new one. */
export async function deleteIncident(organizationId: string, incidentId: string, actor: Actor): Promise<boolean> {
  return analystTransaction(actor, async (trx) => {
    const locked = (await lockIncidents(trx, organizationId, [incidentId])).get(incidentId);
    if (!locked) return false;
    // Once it is gone its label cannot be looked up any more.
    if (locked.tlp === 'RED') await restrictDeliveriesOfDeleted(trx, organizationId, incidentId);
    await trx
      .updateTable('detection_events')
      .set({
        incident_id: null,
        grouping_state: sql`CASE WHEN grouping_state IS NULL THEN NULL ELSE 'apart' END` as never,
        grouping_key: null,
      })
      .where('organization_id', '=', organizationId)
      .where('incident_id', '=', incidentId)
      .execute();
    await trx.deleteFrom('incidents').where('id', '=', incidentId).where('organization_id', '=', organizationId).execute();
    return true;
  });
}
