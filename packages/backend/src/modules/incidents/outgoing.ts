/**
 * The TLP label on the way out. `outgoingView` (shared) says what may leave;
 * this finds the incident a message is about, at the moment it leaves, and
 * cuts the message down to it.
 *
 * Every queued delivery is looked at twice: `restrictDelivery` when it is
 * stored and `restrictStored` whenever it is sent, so a label raised in between
 * still holds, also for retries and for sending it again from the delivery log.
 * Emails are sent by their jobs, which call `restrictedIncident` right before
 * writing them.
 */
import { sql, type Kysely, type Transaction } from 'kysely';
import { outgoingView, type Severity } from '@logtide/shared';
import { db } from '../../database/connection.js';
import type { Database } from '../../database/types.js';
import { getFrontendUrl } from '../../lib/email-templates.js';
import { PAGERDUTY_EVENTS_URL } from '../notification-channels/providers/pagerduty-event.js';
import { maskedKey } from '../webhooks/masked-key.js';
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
  /** Null when a stored message can no longer be tied to one incident. */
  incidentId: string | null;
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
export function restrictedNotice(incidentId: string | null) {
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

function cutPayload(payload: unknown, url: string | undefined, incidentId: string | null): unknown {
  const notice = restrictedNotice(incidentId);
  const body = (payload ?? {}) as Record<string, unknown>;

  if (url === PAGERDUTY_EVENTS_URL) {
    const { routing_key, event_action } = body;
    // The log keeps no group values; the key an open page needs is put back when it is sent.
    const dedup_key = typeof body.dedup_key === 'string' ? maskedKey(body.dedup_key) : body.dedup_key;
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
      ...(incidentId && { incident_id: incidentId }),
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

function cutDelivery<T extends OutgoingDelivery>(delivery: T, incidentId: string | null): T {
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
          dedupKey: maskedKey(message.dedupKey),
          occurredAt: message.occurredAt,
        },
      },
    };
  }
  return { ...delivery, payload: cutPayload(delivery.payload, delivery.url, incidentId) };
}

/**
 * For a RED incident about to be deleted: every delivery that names it, sent or
 * not, is marked while that is still known. Sending one of them, now or again
 * from the delivery log, says no more than for any RED incident.
 */
export async function restrictDeliveriesOfDeleted(
  executor: Kysely<Database> | Transaction<Database>,
  organizationId: string,
  incidentId: string
): Promise<void> {
  await executor
    .updateTable('webhook_deliveries')
    .set({
      metadata: sql`metadata || jsonb_build_object('deletedRed', ${incidentId}::text)` as never,
    })
    .where('organization_id', '=', organizationId)
    .where(sql<boolean>`metadata::text LIKE ${`%${incidentId}%`}`)
    .execute();
}

/** Event types whose content can come from an incident. */
const MAY_BE_ABOUT_INCIDENTS = /^(incident\.|alert\.|monitor\.|hardware\.|channel\.notification$)/;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * A row stored before deliveries said what they are about: everything its
 * content names. A link or a dedup key may name an incident, or the rule,
 * monitor or host whose incidents it is about.
 */
function namedByContent(metadata: Record<string, unknown>) {
  const text = JSON.stringify([metadata.payload ?? null, metadata.render ?? null]);
  const found = (before: string) =>
    [...text.matchAll(new RegExp(`(?:${before})(${UUID})`, 'gi'))].map((match) => match[1]);
  return {
    incidentIds: found('"incident_id":"|"incidents":\\[\\{"id":"|\\},\\{"id":"|/dashboard/incidents/|incident:|hardware:'),
    alertRuleIds: found('"alert_rule_id":"|alert:'),
    sigmaRuleIds: found('/dashboard/security/rules/|alert:'),
    monitorIds: found('"monitor_id":"|/dashboard/uptime/|monitor:'),
    hardwareHostIds: found('"host_id":"|/dashboard/hardware/|hardware:'),
  };
}

/**
 * The RED incident an old row may be about. What it names is checked against
 * every incident of the organization, not only the newest: the message can be
 * old. A row that names nothing cannot be cleared while any RED incident exists.
 */
async function restrictedLegacy(
  organizationId: string,
  eventType: string,
  metadata: Record<string, unknown>
): Promise<RestrictedIncident | null> {
  if (!MAY_BE_ABOUT_INCIDENTS.test(eventType)) return null;
  const anyRed = await db
    .selectFrom('incidents')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('tlp', '=', 'RED')
    .limit(1)
    .executeTakeFirst();
  if (!anyRed) return null;

  const named = namedByContent(metadata);
  if (Object.values(named).every((ids) => ids.length === 0)) return { incidentId: null };

  const direct = await restrictedIncident(organizationId, { incidentIds: named.incidentIds });
  if (direct) return direct;

  const row = await db
    .selectFrom('incidents')
    .select('id')
    .where('organization_id', '=', organizationId)
    .where('tlp', '=', 'RED')
    .where((eb) =>
      eb.or([
        sql<boolean>`alert_rule_id = ANY(${named.alertRuleIds}::uuid[])`,
        sql<boolean>`monitor_id = ANY(${named.monitorIds}::uuid[])`,
        sql<boolean>`hardware_host_id = ANY(${named.hardwareHostIds}::uuid[])`,
        sql<boolean>`EXISTS (SELECT 1 FROM detection_events d WHERE d.incident_id = incidents.id
          AND d.organization_id = incidents.organization_id AND d.sigma_rule_id = ANY(${named.sigmaRuleIds}::uuid[]))`,
      ])
    )
    .limit(1)
    .executeTakeFirst();
  return row ? { incidentId: row.id } : null;
}

export interface StoredDelivery {
  organization_id: string;
  url: string;
  event_type: string;
  metadata: unknown;
}

/**
 * A stored delivery as it may leave right now: first try, retry or sent again.
 * `replaced` is the metadata to store when this cut something for the first
 * time, so that the delivery log shows what was really sent.
 */
export async function restrictStored(delivery: StoredDelivery) {
  const organizationId = delivery.organization_id;
  const meta = (delivery.metadata ?? {}) as Record<string, unknown>;
  const stored: OutgoingDelivery = {
    url: delivery.url,
    payload: meta.payload,
    render: meta.render as OutgoingDelivery['render'],
  };

  const about = meta.incidentRefs as IncidentRefs | undefined;
  const found =
    typeof meta.deletedRed === 'string'
      ? { incidentId: meta.deletedRed }
      : about
        ? await restrictedIncident(organizationId, about)
        : await restrictedLegacy(organizationId, delivery.event_type, meta);

  const cut = found ? cutDelivery(stored, found.incidentId) : stored;
  // The name of the rule is kept beside the content.
  const { ruleName: _ruleName, ...rest } = meta;
  const replaced =
    found && !meta.restricted
      ? { ...rest, ...(cut.render ? { render: cut.render } : { payload: cut.payload }), restricted: true }
      : null;
  const outgoing = found || meta.restricted ? await withKeyAlreadySent(organizationId, cut) : cut;
  return { render: outgoing.render, payload: outgoing.payload, replaced };
}

const MASKED_KEY = /^(alert:[0-9a-f-]{36}):([0-9a-f]{64})$/i;

/**
 * A restricted on-call or channel message leaves with its masked key, unless a
 * trigger already left with the readable one, before the label: then the
 * resolve has to use the same key, and hiding it would hide nothing. The
 * readable key is only on the wire, never stored again.
 */
async function withKeyAlreadySent<T extends OutgoingDelivery>(organizationId: string, delivery: T): Promise<T> {
  const payload = delivery.payload as { dedup_key?: unknown } | undefined;
  const key = delivery.render?.message.dedupKey ?? (typeof payload?.dedup_key === 'string' ? payload.dedup_key : null);
  const parts = key ? MASKED_KEY.exec(key) : null;
  if (!parts) return delivery;

  const sentKey = sql<string>`coalesce(metadata #>> '{render,message,dedupKey}', metadata #>> '{payload,dedup_key}')`;
  const before = await db
    .selectFrom('webhook_deliveries')
    .select(sentKey.as('key'))
    .where('organization_id', '=', organizationId)
    .where('status', '=', 'delivered')
    .where(sql<boolean>`coalesce((metadata ->> 'restricted')::boolean, false) = false`)
    .where(sql<boolean>`starts_with(${sentKey}, ${`${parts[1]}:`})`)
    .where(
      sql<boolean>`encode(sha256(convert_to(substr(${sentKey}, ${parts[1].length + 2}::int), 'UTF8')), 'hex') = ${parts[2]}`
    )
    .limit(1)
    .executeTakeFirst();
  if (!before) return delivery;

  if (delivery.render) {
    return { ...delivery, render: { ...delivery.render, message: { ...delivery.render.message, dedupKey: before.key } } };
  }
  return { ...delivery, payload: { ...(delivery.payload as Record<string, unknown>), dedup_key: before.key } };
}
