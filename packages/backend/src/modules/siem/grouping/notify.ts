/**
 * Who gets told about security incidents, and when. A change worth a notice
 * leaves `pending_notice` on its incident in the same transaction; it is
 * cleared only once the notice is queued, so a crash delays a notice and never
 * loses it. The recovery job calls flushNotices for whatever is still waiting.
 */
import { sql } from 'kysely';

import { db } from '../../../database/connection.js';
import type { PendingNoticeRow } from '../../../database/types.js';
import { incidentNotificationQueue, type IncidentNotificationJob } from '../../../queue/jobs/incident-notification.js';
import { notificationChannelsService } from '../../notification-channels/service.js';
import { resolveChannelsForEvent } from '../../notification-channels/resolver.js';
import { isActive, type IncidentDbRow } from './store.js';
import { HOUR_MS, highestSeverity, isMoreSevere } from './thresholds.js';

/** Above this many new incidents in an hour, one summary instead of one notice each. */
export const INCIDENTS_BEFORE_SUMMARY = 10;
export const SUMMARY_EVERY_MS = HOUR_MS;
/** A critical incident does not wait for the next hourly summary. */
export const CRITICAL_SUMMARY_EVERY_MS = 10 * 60_000;
/** New rules in the same incident are collected for this long after a notice. */
export const RULE_NOTICE_EVERY_MS = 5 * 60_000;
const MAX_WAITING = 1_000;
const LISTED_IN_SUMMARY = 10;
export const SIGMA_NOTIFICATION_COOLDOWN_MS = 5 * 60_000;

/**
 * False for anything that cannot be told, JSON null included: it is dropped,
 * so that one bad row never keeps an organization from its other notices.
 */
function isReadable(notice: unknown): notice is PendingNoticeRow {
  if (typeof notice !== 'object' || notice === null) return false;
  const { id, kind, rules, severityFrom, grownFrom } = notice as Record<string, unknown>;
  return (
    typeof id === 'string' &&
    id !== '' &&
    (kind === 'opened' || kind === 'updated') &&
    (rules === undefined || (Array.isArray(rules) && rules.every((r) => typeof r === 'string'))) &&
    (severityFrom === undefined || typeof severityFrom === 'string') &&
    (grownFrom === undefined || typeof grownFrom === 'number')
  );
}

function jobFor(incident: IncidentDbRow): IncidentNotificationJob {
  const notice = incident.pending_notice!;
  const base = {
    incidentId: incident.id,
    organizationId: incident.organization_id,
    title: incident.title,
    description: incident.description,
    severity: incident.severity,
    affectedServices: incident.affected_services,
  };
  if (notice.kind === 'opened') return base;
  const what = [
    ...(notice.severityFrom ? [`Severity rose from ${notice.severityFrom} to ${incident.severity}.`] : []),
    ...(notice.grownFrom !== undefined
      ? [`It grew from ${notice.grownFrom.toLocaleString('en-US')} to ${incident.detection_count.toLocaleString('en-US')} detections.`]
      : []),
    ...(notice.rules?.length ? [`New in this incident: ${notice.rules.join(', ')}.`] : []),
  ];
  return { ...base, kind: 'updated', noticeId: notice.id, description: what.join(' ') };
}

function summaryJob(organizationId: string, waiting: IncidentDbRow[], lastHour: number): IncidentNotificationJob {
  const sorted = [...waiting].sort((a, b) =>
    a.severity === b.severity ? 0 : isMoreSevere(a.severity, b.severity) ? -1 : 1
  );
  const listed = sorted.slice(0, LISTED_IN_SUMMARY).map((i) => ({ id: i.id, title: i.title, severity: i.severity }));
  return {
    kind: 'summary',
    noticeId: waiting[0].pending_notice!.id,
    incidentId: null,
    organizationId,
    title: `${lastHour} security incidents in the last hour`,
    description:
      `Too many to send one message each. ${waiting.length === 1 ? 'Not notified yet: 1 incident' : `Not notified yet: ${waiting.length} incidents`}` +
      `${waiting.length > listed.length ? `, the first ${listed.length} are listed` : ''}.`,
    severity: highestSeverity(waiting.map((i) => i.severity)),
    affectedServices: null,
    incidents: listed,
  };
}

/** Queues the notices of an organization that are due; the others keep waiting. */
export async function flushNotices(organizationId: string, now = new Date()): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`siem:notices:${organizationId}`}, 0))`.execute(trx);
    // An incident locked by a job is left to the flush that follows that job.
    const incidents = await trx
      .selectFrom('incidents')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('pending_notice', 'is not', null)
      // Above the limit the mildest wait, never a critical one behind them.
      .orderBy(sql`array_position(array['critical', 'high', 'medium', 'low'], severity)`)
      .orderBy('created_at')
      .orderBy('id')
      .limit(MAX_WAITING)
      .forUpdate()
      .skipLocked()
      .execute();
    if (incidents.length === 0) return;

    const recent = await trx
      .selectFrom('incidents')
      .select([
        sql<number>`count(*)::int`.as('opened'),
        sql<number>`count(*) FILTER (WHERE notified_at IS NOT NULL)::int`.as('notified'),
      ])
      .where('organization_id', '=', organizationId)
      .where('source', '=', 'sigma')
      .where('created_at', '>', new Date(now.getTime() - HOUR_MS))
      .executeTakeFirstOrThrow();

    let notified = recent.notified;
    const cleared: string[] = [];
    const sent: string[] = [];
    const held: IncidentDbRow[] = [];
    for (const incident of incidents) {
      const notice: unknown = incident.pending_notice;
      if (!isReadable(notice)) {
        console.error(`[SiemGrouping] Unreadable notice of incident ${incident.id} dropped:`, notice);
        cleared.push(incident.id);
        continue;
      }
      if (!isActive(incident.status)) {
        cleared.push(incident.id);
        continue;
      }
      if (notice.held || notified >= INCIDENTS_BEFORE_SUMMARY) {
        held.push(incident);
        continue;
      }
      if (notice.kind === 'updated' && !notice.severityFrom && incident.notified_at) {
        const since = now.getTime() - new Date(incident.notified_at).getTime();
        if (since < RULE_NOTICE_EVERY_MS) continue;
      }
      // The key makes the second try of an interrupted flush harmless.
      await incidentNotificationQueue.add(
        notice.kind === 'opened' ? 'new-incident' : 'updated-incident',
        jobFor(incident),
        { jobKey: `incident-notice-${notice.id}` }
      );
      if (notice.kind === 'opened') notified++;
      sent.push(incident.id);
    }

    if (held.length > 0) {
      const org = await trx
        .selectFrom('organizations')
        .select('siem_summary_at')
        .where('id', '=', organizationId)
        .executeTakeFirst();
      const since = org?.siem_summary_at ? now.getTime() - new Date(org.siem_summary_at).getTime() : Infinity;
      const critical = held.some((i) => i.severity === 'critical');
      if (since >= (critical ? CRITICAL_SUMMARY_EVERY_MS : SUMMARY_EVERY_MS)) {
        const job = summaryJob(organizationId, held, Math.max(recent.opened, held.length));
        await incidentNotificationQueue.add('incident-summary', job, { jobKey: `incident-notice-summary-${job.noticeId}` });
        await trx.updateTable('organizations').set({ siem_summary_at: now }).where('id', '=', organizationId).execute();
        sent.push(...held.map((i) => i.id));
      } else {
        await trx
          .updateTable('incidents')
          .set({ pending_notice: sql`pending_notice || '{"held": true}'::jsonb` as never })
          .where('organization_id', '=', organizationId)
          .where('id', 'in', held.map((i) => i.id))
          .where(sql<boolean>`NOT pending_notice ? 'held'`)
          .execute();
      }
    }

    const done = [...sent, ...cleared];
    if (done.length === 0) return;
    await trx
      .updateTable('incidents')
      .set({
        pending_notice: null,
        notified_at: sql`CASE WHEN id = ANY(${sent}::uuid[]) THEN ${now}::timestamptz ELSE notified_at END` as never,
        notified_count: sql`CASE WHEN id = ANY(${sent}::uuid[]) THEN detection_count ELSE notified_count END` as never,
      })
      .where('organization_id', '=', organizationId)
      .where('id', 'in', done)
      .execute();
  });
}

/**
 * Detections that sit in an incident somebody was, or is about to be, told
 * about. Empty when incident notices of the organization reach nobody: then
 * the notice of the rule is the only one.
 */
export async function toldByIncident(organizationId: string, detectionIds: string[]): Promise<Set<string>> {
  if (detectionIds.length === 0) return new Set();
  const rows = await db
    .selectFrom('detection_events as d')
    .innerJoin('incidents as i', 'i.id', 'd.incident_id')
    .select(['d.id', 'i.id as incident_id'])
    .where('d.organization_id', '=', organizationId)
    .where('i.organization_id', '=', organizationId)
    .where('d.id', '=', sql<string>`ANY(${detectionIds}::uuid[])`)
    .where('d.grouping_state', '=', 'grouped')
    .where((eb) => eb.or([eb('i.notified_at', 'is not', null), sql<boolean>`jsonb_typeof(i.pending_notice) = 'object'`]))
    .execute();
  if (rows.length === 0) return new Set();

  const defaults = await resolveChannelsForEvent({ organizationId, eventType: 'incident' });
  if (defaults.channels.length > 0 || defaults.fallback !== null) return new Set(rows.map((r) => r.id));
  const reached = new Set<string>();
  for (const id of new Set(rows.map((r) => r.incident_id))) {
    const own = await notificationChannelsService.getIncidentChannels(id);
    if (own.some((c) => c.enabled && c.organizationId === organizationId)) reached.add(id);
  }
  return new Set(rows.filter((r) => reached.has(r.incident_id)).map((r) => r.id));
}

/** Takes the turn to notify about a rule; false while its cooldown runs, in whatever worker. */
export async function claimRuleNotice(organizationId: string, ruleId: string, now: Date): Promise<boolean> {
  const claimed = await db
    .updateTable('sigma_rules')
    .set({ last_notified_at: now })
    .where('id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .where((eb) =>
      eb.or([
        eb('last_notified_at', 'is', null),
        eb('last_notified_at', '<=', new Date(now.getTime() - SIGMA_NOTIFICATION_COOLDOWN_MS)),
      ])
    )
    .returning('id')
    .executeTakeFirst();
  return claimed !== undefined;
}

/** Gives the turn back when the notice could not be queued. */
export async function releaseRuleNotice(organizationId: string, ruleId: string, now: Date): Promise<void> {
  await db
    .updateTable('sigma_rules')
    .set({ last_notified_at: null })
    .where('id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .where('last_notified_at', '=', now)
    .execute();
}

