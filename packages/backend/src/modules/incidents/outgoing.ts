/**
 * The TLP label on the way out. `outgoingView` (shared) says what may leave;
 * this finds the incident a message is about, at the moment it leaves, and
 * cuts the message down to it.
 *
 * Every queued delivery passes through `restrictDelivery` twice, when it is
 * stored and again when it is sent, so a label raised in between still holds,
 * also for retries and for a replay from the delivery log. Emails are sent by
 * their jobs, which call `restrictedIncident` right before writing them.
 */
import { createHash } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { outgoingView, type Severity } from '@logtide/shared';
import { db } from '../../database/connection.js';
import type { Database } from '../../database/types.js';
import { getFrontendUrl } from '../../lib/email-templates.js';
import { PAGERDUTY_EVENTS_URL } from '../notification-channels/providers/pagerduty-event.js';
import type { ChannelMessage, MessagingKind } from '../webhooks/types.js';

export { outgoingView };

/** What a message is about, as far as the sender knows. */
export interface IncidentRefs {
  incidentIds?: string[];
  /** A notice of an alert rule, a monitor or a host that does not name its incident. */
  alertRuleId?: string;
  monitorId?: string;
  hardwareHostId?: string;
  /** A notice of a Sigma rule: its detections. */
  detectionIds?: string[];
}

export interface RestrictedIncident {
  incidentId: string;
}

const SOURCE_COLUMNS = [
  ['alertRuleId', 'alert_rule_id'],
  ['monitorId', 'monitor_id'],
  ['hardwareHostId', 'hardware_host_id'],
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Incidents the detections are in, or are about to join. */
async function incidentsOfDetections(organizationId: string, detectionIds: string[]): Promise<string[]> {
  const rows = await db
    .selectFrom('detection_events as d')
    .leftJoin('incident_grouping_keys as k', (join) =>
      join
        .onRef('k.organization_id', '=', 'd.organization_id')
        .onRef('k.grouping_key', '=', 'd.grouping_key')
        .on(sql<boolean>`k.project_id IS NOT DISTINCT FROM d.project_id`)
        .on('k.released_at', 'is', null)
        .on(sql<boolean>`d.incident_id IS NULL AND d.grouping_state = 'pending'`)
    )
    .select(['d.incident_id', 'k.incident_id as key_incident_id'])
    .where('d.organization_id', '=', organizationId)
    .where('d.id', '=', sql<string>`ANY(${detectionIds}::uuid[])`)
    .execute();
  return rows.flatMap((r) => [r.incident_id, r.key_incident_id]).filter((id): id is string => id !== null);
}

/**
 * The first TLP:RED incident the message is about, or null. An incident merged
 * into a RED one counts as RED: what it was about lives there now.
 */
export async function restrictedIncident(
  organizationId: string,
  refs: IncidentRefs
): Promise<RestrictedIncident | null> {
  const ids = new Set((refs.incidentIds ?? []).filter((id) => UUID_RE.test(id)));
  if (refs.detectionIds?.length) {
    for (const id of await incidentsOfDetections(organizationId, refs.detectionIds)) ids.add(id);
  }

  if (ids.size > 0) {
    const row = await db
      .selectFrom('incidents as i')
      .leftJoin('incidents as m', (join) =>
        join
          .onRef('m.id', '=', 'i.merged_into_incident_id')
          .onRef('m.organization_id', '=', 'i.organization_id')
      )
      .select(['i.id'])
      .where('i.organization_id', '=', organizationId)
      .where('i.id', 'in', [...ids])
      .where((eb) => eb.or([eb('i.tlp', '=', 'RED'), eb('m.tlp', '=', 'RED')]))
      .limit(1)
      .executeTakeFirst();
    if (row) return { incidentId: row.id };
  }

  // Without an incident of its own the newest one of the source speaks for it:
  // a rule whose RED incident was resolved by hand still recovers later.
  if (!refs.incidentIds?.length) {
    for (const [ref, column] of SOURCE_COLUMNS) {
      const sourceId = refs[ref];
      if (!sourceId || !UUID_RE.test(sourceId)) continue;
      const latest = await db
        .selectFrom('incidents')
        .select(['id', 'tlp'])
        .where('organization_id', '=', organizationId)
        .where(column, '=', sourceId)
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (latest?.tlp === 'RED') return { incidentId: latest.id };
    }
  }
  return null;
}

/** All that may be said about a RED incident, ready for any channel. */
export function restrictedNotice(incidentId: string) {
  const view = outgoingView({ id: incidentId, tlp: 'RED', title: '' }, 'external');
  return {
    title: view.title,
    message: view.description!,
    link: `${getFrontendUrl()}${view.link}`,
  };
}

export interface OutgoingDelivery {
  url?: string;
  payload?: unknown;
  render?: { kind: MessagingKind; message: ChannelMessage; destination?: string };
}

/** The incident a stored envelope names, for a sender that did not say. */
function refsInPayload(payload: unknown): IncidentRefs | undefined {
  const id = (payload as { data?: { incident_id?: unknown } } | null | undefined)?.data?.incident_id;
  return typeof id === 'string' ? { incidentIds: [id] } : undefined;
}

export function deliveryRefs(about: IncidentRefs | undefined, payload: unknown): IncidentRefs | undefined {
  return about ?? refsInPayload(payload);
}

function cutPayload(payload: unknown, url: string | undefined, incidentId: string): unknown {
  const notice = restrictedNotice(incidentId);
  const body = (payload ?? {}) as Record<string, unknown>;

  if (url === PAGERDUTY_EVENTS_URL) {
    const { routing_key, event_action, dedup_key } = body;
    if (event_action !== 'trigger') return { routing_key, event_action, dedup_key };
    return {
      routing_key,
      event_action,
      dedup_key,
      payload: { summary: notice.title, source: 'LogTide', severity: 'error' },
      client: 'LogTide',
      client_url: notice.link,
      links: [{ href: notice.link, text: 'Open in LogTide' }],
    };
  }

  const data = (body.data ?? {}) as Record<string, unknown>;
  return {
    id: body.id,
    type: 'incident.updated',
    version: 1,
    occurredAt: body.occurredAt,
    organizationId: body.organizationId,
    projectId: null,
    data: {
      title: notice.title,
      message: notice.message,
      severity: 'unknown',
      tlp: 'RED',
      incident_id: incidentId,
      link: notice.link,
      // The receiver's own organization.
      ...(data.organization ? { organization: data.organization } : {}),
    },
  };
}

/** The delivery as it may leave; unchanged unless it is about a RED incident. */
export async function restrictDelivery<T extends OutgoingDelivery>(
  organizationId: string,
  delivery: T,
  refs: IncidentRefs | undefined
): Promise<T & { restricted: boolean }> {
  const found = refs ? await restrictedIncident(organizationId, refs) : null;
  if (!found) return { ...delivery, restricted: false };
  return { ...cutDelivery(delivery, found.incidentId), restricted: true };
}

function cutDelivery<T extends OutgoingDelivery>(delivery: T, incidentId: string): T {
  if (delivery.render) {
    const { message } = delivery.render;
    const notice = restrictedNotice(incidentId);
    return {
      ...delivery,
      render: {
        ...delivery.render,
        message: {
          title: notice.title,
          body: notice.message,
          severity: 'high' satisfies Severity,
          link: notice.link,
          action: message.action,
          dedupKey: message.dedupKey,
          occurredAt: message.occurredAt,
        },
      },
    };
  }
  return { ...delivery, payload: cutPayload(delivery.payload, delivery.url, incidentId) };
}

/**
 * For a RED incident about to be deleted: what is still waiting to be sent, or
 * can be replayed from the delivery log, is cut down now, while it is known.
 */
export async function restrictDeliveriesOfDeleted(
  executor: Kysely<Database> | Transaction<Database>,
  organizationId: string,
  incidentId: string
): Promise<void> {
  const rows = await executor
    .selectFrom('webhook_deliveries')
    .select(['id', 'url', 'metadata'])
    .where('organization_id', '=', organizationId)
    .where('status', '!=', 'delivered')
    .where(sql<boolean>`(metadata #> '{incidentRefs,incidentIds}') ? ${incidentId}`)
    .execute();
  for (const row of rows) {
    const meta = row.metadata as Record<string, unknown>;
    const render = meta.render as OutgoingDelivery['render'];
    const cut = cutDelivery({ url: row.url, payload: meta.payload, render }, incidentId);
    await executor
      .updateTable('webhook_deliveries')
      .set({
        metadata: { ...meta, ...(cut.render ? { render: cut.render } : { payload: cut.payload }), restricted: true },
      })
      .where('id', '=', row.id)
      .where('organization_id', '=', organizationId)
      .execute();
  }
}

/** A dedup key of a metric alert group spells the group, service names included. */
const GROUP_KEY = /^(alert:[0-9a-f-]{36}):(?![0-9a-f]{64}$)(.+)$/i;

/**
 * At send time, the dedup key of a restricted on-call or channel message loses
 * the group values, unless a trigger already left with them: then the resolve
 * has to use the same key, and hiding it would hide nothing.
 */
export async function restrictDedupKey<T extends OutgoingDelivery>(organizationId: string, delivery: T): Promise<T> {
  const payload = delivery.payload as { dedup_key?: unknown } | undefined;
  const raw = delivery.render?.message.dedupKey ?? (typeof payload?.dedup_key === 'string' ? payload.dedup_key : null);
  const parts = raw ? GROUP_KEY.exec(raw) : null;
  if (!raw || !parts) return delivery;

  const alreadySent = await db
    .selectFrom('webhook_deliveries')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('status', '=', 'delivered')
    .where(
      sql<boolean>`coalesce(metadata #>> '{render,message,dedupKey}', metadata #>> '{payload,dedup_key}') = ${raw}`
    )
    .where(sql<boolean>`coalesce((metadata ->> 'restricted')::boolean, false) = false`)
    .limit(1)
    .executeTakeFirst();
  if (alreadySent) return delivery;

  const key = `${parts[1]}:${createHash('sha256').update(parts[2]).digest('hex')}`;
  if (delivery.render) {
    return { ...delivery, render: { ...delivery.render, message: { ...delivery.render.message, dedupKey: key } } };
  }
  return { ...delivery, payload: { ...(delivery.payload as Record<string, unknown>), dedup_key: key } };
}
