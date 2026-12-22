/**
 * Incidents opened by external tools through a receiver (source `external`).
 * They are not security incidents: no grouping keys, no score, no hourly
 * security summary, and no notice unless the receiver asks for one.
 *
 * One row of external_incidents per receiver and key says which incident the
 * key feeds. Messages of one receiver are applied one at a time.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { stricterTlp, type IncidentStatus, type ReceiverIncidentSettings, type Severity } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { incidentNotificationQueue } from '../../queue/jobs/incident-notification.js';
import type { ExternalEntity } from '../receivers/adapters/types.js';
import { isActive, type IncidentDbRow, type Trx } from '../siem/grouping/store.js';
import { isMoreSevere } from '../siem/grouping/thresholds.js';
import { withIncidentActor } from './actor.js';
import { inheritedLabel, noteInheritedLabel } from './inherited-label.js';
import { planStatusChange } from './status.js';

/** Above this many new incidents of one receiver in an hour, the rest go into one. */
export const NEW_INCIDENTS_PER_HOUR = 60;
/** A source that resolves and fires again within this time goes on with the same incident. */
export const REOPEN_WITHIN_MS = 60 * 60_000;
/** After this long a key closed by hand can open again, for sources that do not say when they started. */
export const CLOSED_BY_HAND_HOLDS_MS = 24 * 60 * 60_000;
/**
 * A "resolved" for a key nothing is open for is remembered this long: an "open"
 * of the same episode that arrives within it was only late, and closes at once.
 */
export const RESOLVED_REMEMBERED_MS = 10 * 60_000;
/** An incident people were told about this recently is not told about again when it fires again. */
export const NOTICE_AGAIN_AFTER_MS = 15 * 60_000;
/** Forgotten rows of this age are removed. */
const FORGOTTEN_AFTER_MS = 24 * 60 * 60_000;
/** Row that points to the incident collecting a flood; keys of messages never look like it. */
const FLOOD_KEY = 'flood';
const HOUR_MS = 60 * 60_000;
const TITLES_LISTED = 10;

export interface ExternalInput {
  receiverId: string;
  key: string;
  status: 'open' | 'resolved';
  severity: Severity;
  title: string;
  description?: string;
  entity?: ExternalEntity;
  /** http or https. */
  link?: string;
  /** When the newest thing now firing started, by the clock of the source. */
  startedAt?: Date;
  occurredAt: Date;
  /** When the message arrived; an older one than the last applied changes nothing. */
  receivedAt?: Date;
}

export type ExternalOutcome =
  | {
      action: 'opened' | 'reopened' | 'updated' | 'resolved' | 'flagged';
      incidentId: string;
      /** True when the key is in the incident that collects a flood. */
      collected: boolean;
    }
  | {
      action: 'ignored';
      reason: 'unknown' | 'stale' | 'already_resolved' | 'closed_by_analyst' | 'receiver_gone';
    };

interface Source {
  id: string;
  name: string;
  adapterType: string;
  organizationId: string;
  projectId: string;
  notify: boolean;
}

const KIND_NAMES: Record<string, string> = { grafana: 'Grafana', alertmanager: 'Alertmanager' };

export async function openOrUpdateExternal(input: ExternalInput): Promise<ExternalOutcome> {
  const receiver = await db
    .selectFrom('receivers')
    .innerJoin('projects', 'projects.id', 'receivers.project_id')
    .innerJoin('organizations', 'organizations.id', 'projects.organization_id')
    .select([
      'receivers.id',
      'receivers.name',
      'receivers.adapter_type',
      'receivers.incident_settings',
      'receivers.project_id',
      'projects.organization_id',
    ])
    .where('receivers.id', '=', input.receiverId)
    .where('projects.deleted_at', 'is', null)
    .where('organizations.deleted_at', 'is', null)
    .executeTakeFirst();
  if (!receiver) return { action: 'ignored', reason: 'receiver_gone' };
  const source: Source = {
    id: receiver.id,
    name: receiver.name,
    adapterType: receiver.adapter_type,
    organizationId: receiver.organization_id,
    projectId: receiver.project_id,
    notify: (receiver.incident_settings as ReceiverIncidentSettings | null)?.notify === true,
  };

  const outcome = await withIncidentActor(db, { userId: null, reason: 'source_event' }, async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`external-incidents:${source.id}`}, 0))`.execute(trx);
    return apply(trx, source, input);
  });
  // Also when nothing changed: a notice left by an interrupted run is queued now.
  await queueNotices(source);
  return outcome;
}

async function apply(trx: Trx, source: Source, input: ExternalInput): Promise<ExternalOutcome> {
  const receivedAt = input.receivedAt ?? new Date();
  const key = `k:${input.key}`;
  let row = await rowOf(trx, source, key);
  // A resolution nothing was open for. Its opening may be older than it.
  const early = row && row.incident_id === null ? row : undefined;
  if (early) row = undefined;
  if (row && receivedAt < new Date(row.last_received_at)) return { action: 'ignored', reason: 'stale' };
  const incident = row?.incident_id ? await lockIncident(trx, source, row.incident_id) : undefined;
  const active = !!incident && isActive(incident.status);

  if (input.status === 'resolved') {
    // Nothing was ever opened for it (or what was is gone).
    if (!row || !incident) {
      await remember(trx, source, key, input, receivedAt);
      return { action: 'ignored', reason: 'unknown' };
    }
    const known = row.source_status === 'resolved';
    await trx
      .updateTable('external_incidents')
      .set({ source_status: 'resolved', last_received_at: receivedAt, ...(!known && { resolved_at: receivedAt }) })
      .where('id', '=', row.id)
      .where('organization_id', '=', source.organizationId)
      .execute();
    if (known) return { action: 'ignored', reason: 'already_resolved' };
    if (!active) return { action: 'ignored', reason: 'closed_by_analyst' };
    const done = { incidentId: incident.id, collected: row.collected };
    if (row.collected) {
      const open = await trx
        .selectFrom('external_incidents')
        .select('id')
        .where('organization_id', '=', source.organizationId)
        .where('incident_id', '=', incident.id)
        .where('collected', '=', true)
        .where('source_status', '=', 'open')
        .limit(1)
        .executeTakeFirst();
      if (open) {
        await touch(trx, source, incident.id, {});
        return { action: 'updated', ...done };
      }
    }
    if (await someoneIsOnIt(trx, incident)) {
      await note(trx, source, incident.id, input, 'The source reports it resolved');
      await touch(trx, source, incident.id, {});
      return { action: 'flagged', ...done };
    }
    const plan = planStatusChange({ status: incident.status, source: 'external' }, 'resolved', null, new Date());
    await note(trx, source, incident.id, input, 'The source reports it resolved');
    await touch(trx, source, incident.id, plan.ok ? plan.set : {});
    return { action: 'resolved', ...done };
  }

  const episode = latest(row?.episode_started_at, input.startedAt);
  const update = (incidentId: string, extra: { collected?: boolean } = {}) =>
    trx
      .updateTable('external_incidents')
      .set({
        incident_id: incidentId,
        source_status: 'open',
        resolved_at: null,
        last_received_at: receivedAt,
        episode_started_at: episode,
        ...extra,
      })
      .where('id', '=', row!.id)
      .where('organization_id', '=', source.organizationId)
      .execute();

  if (row && incident && active) {
    await update(incident.id);
    await refresh(trx, source, incident, input, { collected: row.collected, refiring: row.source_status === 'resolved' });
    return { action: 'updated', incidentId: incident.id, collected: row.collected };
  }

  if (row && incident) {
    if (row.source_status === 'resolved') {
      const closedBySource =
        incident.status === 'resolved' &&
        incident.resolved_by === null &&
        !incident.merged_into_incident_id &&
        !!row.resolved_at &&
        receivedAt.getTime() - new Date(row.resolved_at).getTime() < REOPEN_WITHIN_MS;
      if (closedBySource && !row.collected) {
        await update(incident.id);
        await touch(trx, source, incident.id, { status: 'open' });
        await note(trx, source, incident.id, input, 'Firing again');
        const toldAt = incident.notified_at ? new Date(incident.notified_at).getTime() : 0;
        if (source.notify && Date.now() - toldAt >= NOTICE_AGAIN_AFTER_MS) {
          await trx
            .updateTable('external_incidents')
            .set({ notice_pending: true })
            .where('id', '=', row.id)
            .where('organization_id', '=', source.organizationId)
            .execute();
        }
        return { action: 'reopened', incidentId: incident.id, collected: false };
      }
    } else {
      // Closed by hand while the source kept firing: only something new opens again.
      const started = input.startedAt?.getTime();
      const newEpisode = started !== undefined && !!row.episode_started_at
        ? started > new Date(row.episode_started_at).getTime()
        : receivedAt.getTime() - new Date(incident.resolved_at ?? incident.updated_at).getTime() >= CLOSED_BY_HAND_HOLDS_MS;
      if (!newEpisode) {
        await trx
          .updateTable('external_incidents')
          .set({ last_received_at: receivedAt })
          .where('id', '=', row.id)
          .where('organization_id', '=', source.organizationId)
          .execute();
        return { action: 'ignored', reason: 'closed_by_analyst' };
      }
    }
  }

  // Late: of the episode already reported as over, and close to that report. A
  // source that says when it started is compared with when it says it ended.
  // Without that, only a message that arrived before the resolution is surely
  // older than it: when in doubt the incident stays open.
  const late =
    !!early &&
    Math.abs(receivedAt.getTime() - new Date(early.last_received_at).getTime()) <= RESOLVED_REMEMBERED_MS &&
    (input.startedAt
      ? input.startedAt.getTime() <= new Date(early.resolved_at!).getTime()
      : receivedAt <= new Date(early.last_received_at));
  if (early) {
    await trx
      .deleteFrom('external_incidents')
      .where('id', '=', early.id)
      .where('organization_id', '=', source.organizationId)
      .execute();
  }

  const recent = await trx
    .selectFrom('incidents')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('organization_id', '=', source.organizationId)
    .where('receiver_id', '=', source.id)
    .where('created_at', '>', new Date(Date.now() - HOUR_MS))
    .executeTakeFirstOrThrow();
  const collected = recent.n >= NEW_INCIDENTS_PER_HOUR;
  const flood = collected ? await floodIncident(trx, source, input, receivedAt) : null;
  const incidentId = flood?.id ?? (await create(trx, source, input, incident?.id ?? null));

  const values = {
    incident_id: incidentId,
    source_status: late ? ('resolved' as const) : ('open' as const),
    resolved_at: late ? receivedAt : null,
    last_received_at: receivedAt,
    episode_started_at: input.startedAt ?? null,
    collected,
    notice_pending: (collected ? flood!.created : true) && source.notify,
  };
  if (row) {
    await trx
      .updateTable('external_incidents')
      .set(values)
      .where('id', '=', row.id)
      .where('organization_id', '=', source.organizationId)
      .execute();
  } else {
    await trx
      .insertInto('external_incidents')
      .values({
        organization_id: source.organizationId,
        project_id: source.projectId,
        receiver_id: source.id,
        external_key: key,
        ...values,
      })
      .execute();
  }
  if (flood) await describeFlood(trx, source, flood.id, input, incident?.id ?? null);
  if (late && !flood) {
    await note(trx, source, incidentId, input, 'The source had already reported it resolved');
    await touch(trx, source, incidentId, { status: 'resolved', resolved_at: new Date() });
    return { action: 'resolved', incidentId, collected };
  }
  return { action: flood && !flood.created ? 'updated' : 'opened', incidentId, collected };
}

/** A resolution with nothing to close. `resolved_at` is when the source says it ended. */
async function remember(trx: Trx, source: Source, key: string, input: ExternalInput, receivedAt: Date): Promise<void> {
  await trx
    .deleteFrom('external_incidents')
    .where('organization_id', '=', source.organizationId)
    .where('receiver_id', '=', source.id)
    .where('incident_id', 'is', null)
    .where('created_at', '<', new Date(Date.now() - FORGOTTEN_AFTER_MS))
    .execute();
  const values = { source_status: 'resolved' as const, resolved_at: input.occurredAt, last_received_at: receivedAt };
  await trx
    .insertInto('external_incidents')
    .values({
      organization_id: source.organizationId,
      project_id: source.projectId,
      receiver_id: source.id,
      external_key: key,
      incident_id: null,
      ...values,
    })
    .onConflict((oc) => oc.columns(['receiver_id', 'external_key']).doUpdateSet(values))
    .execute();
}

function rowOf(trx: Trx, source: Source, key: string) {
  return trx
    .selectFrom('external_incidents')
    .selectAll()
    .where('organization_id', '=', source.organizationId)
    .where('receiver_id', '=', source.id)
    .where('external_key', '=', key)
    .executeTakeFirst();
}

function lockIncident(trx: Trx, source: Source, id: string): Promise<IncidentDbRow | undefined> {
  return trx
    .selectFrom('incidents')
    .selectAll()
    .where('organization_id', '=', source.organizationId)
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
}

const latest = (a: Date | string | null | undefined, b: Date | undefined): Date | null => {
  const times = [a ? new Date(a).getTime() : null, b ? b.getTime() : null].filter((t): t is number => t !== null);
  return times.length > 0 ? new Date(Math.max(...times)) : null;
};

/**
 * Acknowledged, assigned, commented or changed by a person in any way: the
 * source does not close it under somebody's hands.
 */
async function someoneIsOnIt(trx: Trx, incident: IncidentDbRow): Promise<boolean> {
  if (incident.status === 'investigating' || incident.assignee_id) return true;
  const comment = await trx
    .selectFrom('incident_comments')
    .select('id')
    .where('incident_id', '=', incident.id)
    .limit(1)
    .executeTakeFirst();
  if (comment) return true;
  // A token of the organization names no user. What it changed is told apart
  // from what the source and the system did by the reason those write.
  const change = await trx
    .selectFrom('incident_history')
    .select('id')
    .where('incident_id', '=', incident.id)
    .where((eb) =>
      eb.or([
        eb('user_id', 'is not', null),
        eb.and([
          eb('action', 'not in', ['created', 'source_event']),
          sql<boolean>`coalesce(metadata->>'reason', '') NOT IN ('source_event', 'inherited')`,
        ]),
      ])
    )
    .limit(1)
    .executeTakeFirst();
  return change !== undefined;
}

/** What a person rewrote, which the source leaves as it is. */
async function editedByHand(trx: Trx, incidentId: string): Promise<{ title: boolean; description: boolean }> {
  const changes = await trx
    .selectFrom('incident_history')
    .select('action')
    .where('incident_id', '=', incidentId)
    .where('action', 'in', ['title_change', 'description_change'])
    .execute();
  return {
    title: changes.some((c) => c.action === 'title_change'),
    description: changes.some((c) => c.action === 'description_change'),
  };
}

/** A line of the timeline saying what the source sent. */
async function note(trx: Trx, source: Source, incidentId: string, input: ExternalInput, summary: string): Promise<void> {
  await trx
    .insertInto('incident_history')
    .values({
      incident_id: incidentId,
      user_id: null,
      action: 'source_event',
      field_name: null,
      old_value: null,
      new_value: null,
      metadata: {
        source: 'external',
        sourceId: source.id,
        occurredAt: input.occurredAt.toISOString(),
        data: { summary: `${summary}: ${input.title}`, status: input.status },
      },
    })
    .execute();
}

async function touch(trx: Trx, source: Source, incidentId: string, set: Record<string, unknown>): Promise<void> {
  await trx
    .updateTable('incidents')
    .set({ ...set, last_event_at: sql<Date>`now()` })
    .where('organization_id', '=', source.organizationId)
    .where('id', '=', incidentId)
    .execute();
}

function descriptionOf(source: Source, input: ExternalInput): string {
  const kind = KIND_NAMES[source.adapterType] ?? 'an external tool';
  return [
    input.description,
    input.entity ? `${input.entity.type === 'ip' ? 'IP' : input.entity.type}: ${input.entity.value}` : null,
    `Reported by ${source.name} (${kind}).`,
  ]
    .filter(Boolean)
    .join('\n');
}

const servicesOf = (input: ExternalInput) => (input.entity?.type === 'service' ? [input.entity.value] : null);

async function create(trx: Trx, source: Source, input: ExternalInput, previousId: string | null): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  const label = await inheritedLabel(trx, source.organizationId, [{ from: 'previous', ids: [previousId] }]);
  await trx
    .insertInto('incidents')
    .values({
      id,
      organization_id: source.organizationId,
      project_id: source.projectId,
      title: input.title,
      description: descriptionOf(source, input),
      severity: input.severity,
      status: 'open',
      source: 'external',
      receiver_id: source.id,
      external_url: input.link ?? null,
      affected_services: servicesOf(input),
      time_window_start: now,
      last_event_at: now,
      previous_incident_id: previousId,
      tlp: label?.tlp ?? null,
    })
    .execute();
  await trx
    .insertInto('incident_history')
    .values({
      incident_id: id,
      user_id: null,
      action: 'created',
      field_name: null,
      old_value: null,
      new_value: null,
      metadata: {
        reason: 'source_event',
        source: 'external',
        sourceId: source.id,
        occurredAt: input.occurredAt.toISOString(),
        data: { summary: input.title, status: input.status },
        ...(previousId && { previousIncidentId: previousId }),
      },
    })
    .execute();
  await noteInheritedLabel(trx, id, label);
  return id;
}

/** The message of a key that already has its active incident. */
async function refresh(
  trx: Trx,
  source: Source,
  incident: IncidentDbRow,
  input: ExternalInput,
  state: { collected: boolean; refiring: boolean }
): Promise<void> {
  const raised = !incident.manual_severity && isMoreSevere(input.severity, incident.severity);
  const set: Record<string, unknown> = raised ? { severity: input.severity } : {};
  if (!state.collected) {
    const edited = await editedByHand(trx, incident.id);
    if (!edited.title) set.title = input.title;
    if (!edited.description) set.description = descriptionOf(source, input);
    set.external_url = input.link ?? incident.external_url;
  }
  await touch(trx, source, incident.id, set);
  // Repeats of the same thing leave no line: a source can send one every minute.
  const renamed = set.title !== undefined && set.title !== incident.title;
  if (raised || renamed || state.refiring) {
    await note(trx, source, incident.id, input, state.refiring ? 'Firing again' : 'Updated by the source');
  }
}

/** The open incident collecting the flood of a receiver, made when there is none. */
async function floodIncident(
  trx: Trx,
  source: Source,
  input: ExternalInput,
  receivedAt: Date
): Promise<{ id: string; created: boolean }> {
  const row = await rowOf(trx, source, FLOOD_KEY);
  const current = row?.incident_id ? await lockIncident(trx, source, row.incident_id) : undefined;
  if (current && isActive(current.status)) return { id: current.id, created: false };

  const id = await create(
    trx,
    source,
    { ...input, title: `Many alerts from ${source.name}`, description: undefined, entity: undefined, link: undefined },
    current?.id ?? null
  );
  const values = { incident_id: id, source_status: 'open' as const, last_received_at: receivedAt };
  if (row) {
    await trx
      .updateTable('external_incidents')
      .set(values)
      .where('id', '=', row.id)
      .where('organization_id', '=', source.organizationId)
      .execute();
  } else {
    await trx
      .insertInto('external_incidents')
      .values({
        organization_id: source.organizationId,
        project_id: source.projectId,
        receiver_id: source.id,
        external_key: FLOOD_KEY,
        ...values,
      })
      .execute();
  }
  return { id, created: true };
}

/** How many alerts it holds and from where. */
async function describeFlood(
  trx: Trx,
  source: Source,
  incidentId: string,
  input: ExternalInput,
  previousId: string | null
): Promise<void> {
  const incident = (await lockIncident(trx, source, incidentId))!;
  // It lists the title of the alert, whose own incident may have had a label.
  const label = await inheritedLabel(trx, source.organizationId, [{ from: 'previous', ids: [previousId] }]);
  const { n } = await trx
    .selectFrom('external_incidents')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('organization_id', '=', source.organizationId)
    .where('incident_id', '=', incidentId)
    .where('collected', '=', true)
    .executeTakeFirstOrThrow();
  const listed = (incident.description ?? '').split('\n').filter((line) => line.startsWith('- '));
  if (listed.length < TITLES_LISTED && !listed.includes(`- ${input.title}`)) listed.push(`- ${input.title}`);
  const kind = KIND_NAMES[source.adapterType] ?? 'an external tool';
  const edited = await editedByHand(trx, incidentId);
  const description = [
    `More than ${NEW_INCIDENTS_PER_HOUR} new incidents in an hour from ${source.name} (${kind}): the ones after that are collected here.`,
    `Alerts collected: ${n}.${n > listed.length ? ' The first ones:' : ''}`,
    ...listed,
  ].join('\n');
  await touch(trx, source, incidentId, {
    ...(label && { tlp: stricterTlp(incident.tlp, label.tlp) }),
    ...(!edited.title && { title: `${n} ${n === 1 ? 'alert' : 'alerts'} from ${source.name}, grouped together` }),
    ...(!edited.description && { description }),
    ...(!incident.manual_severity && isMoreSevere(input.severity, incident.severity) && { severity: input.severity }),
  });
}

/** Only receivers that ask for notices have any. The job key makes a second try harmless. */
async function queueNotices(source: Source): Promise<void> {
  const waiting = await db
    .selectFrom('external_incidents as x')
    .innerJoin('incidents as i', 'i.id', 'x.incident_id')
    .select([
      'x.id as row_id', 'i.id', 'i.title', 'i.description', 'i.severity', 'i.affected_services', 'i.status', 'i.notified_at',
    ])
    .where('x.organization_id', '=', source.organizationId)
    .where('x.receiver_id', '=', source.id)
    .where('x.notice_pending', '=', true)
    .limit(100)
    .execute();
  for (const incident of waiting) {
    if (isActive(incident.status as IncidentStatus)) {
      await incidentNotificationQueue.add(
        'new-incident',
        {
          external: true,
          incidentId: incident.id,
          organizationId: source.organizationId,
          title: incident.title,
          description: incident.description,
          severity: incident.severity,
          affectedServices: incident.affected_services,
        },
        // A second try has the same key; the notice of a later firing has another.
        {
          jobKey: `external-incident-${incident.id}${
            incident.notified_at ? `-${new Date(incident.notified_at).getTime()}` : ''
          }`,
        }
      );
      await db
        .updateTable('incidents')
        .set({ notified_at: new Date() })
        .where('organization_id', '=', source.organizationId)
        .where('id', '=', incident.id)
        .execute();
    }
    await db
      .updateTable('external_incidents')
      .set({ notice_pending: false })
      .where('organization_id', '=', source.organizationId)
      .where('id', '=', incident.row_id)
      .execute();
  }
}
