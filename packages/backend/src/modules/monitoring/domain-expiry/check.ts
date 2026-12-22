/**
 * The check of a domain monitor. The monitor is `up` while a date is known,
 * `down` once that date has passed (no failure count, no uptime) and `unknown`
 * otherwise. Nothing is written to monitor_results.
 *
 * A phase change is stored together with its announcement (queued in expiry_notice) under
 * a row lock, so two workers see it once, and the announcement is kept until it
 * was handed to the incident store and the queue, so a restart does not lose it.
 */
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { DOMAIN_DEFAULT_CRITICAL_DAYS, DOMAIN_DEFAULT_WARNING_DAYS, type Severity } from '@logtide/shared';
import type { Database } from '../../../database/types.js';
import { monitorNotificationQueue } from '../../../queue/jobs/monitor-notification.js';
import { incidentsService } from '../../incidents/service.js';
import { DOMAIN_EXPIRED_ERROR_CODE } from '../public-status.js';
import type { DomainCheckConfig, Monitor } from '../types.js';
import { sharedLookup, type ReadDate } from './cache.js';
import {
  advanceExpiry,
  daysRemaining,
  parseManualDate,
  PHASE_RANK,
  type ExpiryChange,
  type ExpiryPhase,
  type ExpiryState,
} from './phase.js';
import { storedReadNote } from './stored-read.js';
import type { ExpiryLookup, RegistryClient } from './resolve.js';

/** Stored in monitor_status.detail. */
export interface DomainDetail {
  domain: string;
  /** The date shown: from the registry (also an old read) or typed by hand. */
  expiresAt: string | null;
  source: 'rdap' | 'whois' | 'manual' | null;
  /** When the registry was read; null for a manual date. */
  readAt: string | null;
  daysRemaining: number | null;
  phase: ExpiryPhase | null;
  lookup: 'ok' | Extract<ExpiryLookup, { ok: false }>['reason'];
  /** The owners were already asked to enter the date. */
  dateRequested?: true;
}

/** Why a notice rests on an earlier read: what the registry says now. */
export interface StoredRead {
  readAt: string;
  registry: 'unavailable' | 'not_found';
}

export interface ExpiryNotice extends ExpiryChange {
  id: string;
  expiresAt: string | null;
  stored?: StoredRead;
  claimedUntil?: string;
}

/** How old a read may be to still move the phase while the registry does not answer. */
const STORED_READ_MAX_AGE_MS = 3 * 86_400_000;

/** Retry delay of an announcement whose incident or queue write failed. */
const NOTICE_CLAIM_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

const json = (value: unknown) => JSON.stringify(value);

export function domainThresholds(config: unknown): DomainCheckConfig {
  const c = (config ?? {}) as Partial<DomainCheckConfig>;
  return {
    warningDays: c.warningDays ?? DOMAIN_DEFAULT_WARNING_DAYS,
    criticalDays: c.criticalDays ?? DOMAIN_DEFAULT_CRITICAL_DAYS,
    ...(c.manualExpiresAt ? { manualExpiresAt: c.manualExpiresAt } : {}),
  };
}

/**
 * The date the phase follows, or null when nothing can be trusted now. While
 * the registry does not answer, a read at most 3 days old still counts: the
 * date was true then. Once the last known date has passed, "not found" confirms
 * the expiry. A manual date stands in only where the registry publishes none,
 * or never gave one, and does not age.
 */
function effectiveDate(
  lookup: ExpiryLookup,
  lastKnown: ReadDate | null,
  manual: Date | null,
  now: Date
): { expiresAt: Date; source: 'rdap' | 'whois' | 'manual'; stored?: StoredRead } | null {
  if (lookup.ok) return lookup;
  if (manual && (lookup.reason === 'not_published' || !lastKnown)) return { expiresAt: manual, source: 'manual' };
  if (!lastKnown || lookup.reason === 'not_published') return null;

  const usable =
    lookup.reason === 'not_found'
      ? lastKnown.expiresAt <= now
      : now.getTime() - lastKnown.readAt.getTime() <= STORED_READ_MAX_AGE_MS;
  if (!usable) return null;
  return {
    expiresAt: lastKnown.expiresAt,
    source: lastKnown.source,
    stored: { readAt: lastKnown.readAt.toISOString(), registry: lookup.reason },
  };
}

export async function runDomainCheck(
  db: Kysely<Database>,
  client: RegistryClient,
  monitor: Monitor,
  now: Date = new Date()
): Promise<void> {
  const domain = monitor.target!;
  const shared = await sharedLookup(db, client, domain, now);
  if (!shared) return;

  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto('monitor_status')
      .values({ monitor_id: monitor.id })
      .onConflict((oc) => oc.column('monitor_id').doNothing())
      .execute()
      .catch((err) => {
        // Deleted while the registry was answering.
        if ((err as { code?: string }).code !== '23503') throw err;
      });
    const status = await trx
      .selectFrom('monitor_status')
      .select(['status', 'last_status_change_at', 'expiry_state', 'detail'])
      .where('monitor_id', '=', monitor.id)
      .forUpdate()
      .executeTakeFirst();
    // tenant-scope-ok: the monitor this check is for, read again
    const current = await trx
      .selectFrom('monitors')
      .select(['target', 'enabled', 'check_config'])
      .where('id', '=', monitor.id)
      .executeTakeFirst();
    // Changed or paused while the registry was answering: this answer is for the old one.
    if (!status || !current?.enabled || current.target !== domain) return;

    const cfg = domainThresholds(current.check_config);
    const manual = cfg.manualExpiresAt ? parseManualDate(cfg.manualExpiresAt) : null;
    const stored = (status.expiry_state ?? null) as ExpiryState | null;
    const renewedSince = (date: Date) => !!stored && date.getTime() - Date.parse(stored.expiresAt) >= DAY_MS;
    let effective = effectiveDate(shared.lookup, shared.lastKnown, manual, now);
    // After a pause everything is announced afresh, except that a renewal is still one.
    const previous = stored?.paused && !(effective && renewedSince(effective.expiresAt)) ? null : stored;
    let next = effective ? advanceExpiry(previous, effective.expiresAt, now, cfg) : null;
    // An earlier read only moves the phase forward: a renewal is announced from a fresh one.
    if (effective?.stored && next?.change?.kind === 'renewed') effective = next = null;

    const standing = stored && !stored.paused ? stored : null;
    // Once confirmed expired, it stays down until a renewal is read.
    const down = next
      ? next.state.phase === 'expired'
      : standing?.phase === 'expired' && !(shared.lastKnown && renewedSince(shared.lastKnown.expiresAt));
    const asked = (status.detail as DomainDetail | null)?.dateRequested;
    const askForDate = !effective && !shared.lookup.ok && shared.lookup.reason === 'not_published';

    const shown = effective ?? shared.lastKnown;
    const detail: DomainDetail = {
      domain,
      expiresAt: shown?.expiresAt.toISOString() ?? null,
      source: shown?.source ?? null,
      readAt: shown && shown.source !== 'manual' ? (shared.lastKnown?.readAt.toISOString() ?? null) : null,
      daysRemaining: shown ? daysRemaining(shown.expiresAt, now) : null,
      phase: next?.state.phase ?? standing?.phase ?? null,
      lookup: shared.lookup.ok ? 'ok' : shared.lookup.reason,
      ...((asked || askForDate) && { dateRequested: true as const }),
    };
    const state = down ? 'down' : next ? 'up' : 'unknown';
    let notice: ExpiryNotice | null = null;
    if (next?.change) {
      notice = {
        id: randomUUID(),
        ...next.change,
        expiresAt: next.state.expiresAt,
        ...(effective?.stored && { stored: effective.stored }),
      };
    } else if (askForDate && !asked) {
      notice = { id: randomUUID(), kind: 'needs_date', phase: 'ok', previousPhase: 'ok', expiresAt: null };
    }

    await trx
      .updateTable('monitor_status')
      .set({
        status: state,
        consecutive_failures: 0,
        last_checked_at: now,
        last_status_change_at: status.status === state ? status.last_status_change_at : now,
        response_time_ms: null,
        last_error_code: state === 'down' ? DOMAIN_EXPIRED_ERROR_CODE : null,
        detail: json(detail) as unknown as null,
        ...(next && { expiry_state: json(next.state) }),
        // Queued: one that is still waiting is never overwritten.
        ...(notice && { expiry_notice: sql<string>`coalesce(expiry_notice, '[]'::jsonb) || ${json([notice])}::jsonb` }),
        updated_at: now,
      })
      .where('monitor_id', '=', monitor.id)
      .execute();
  });

  await dispatchExpiryNotice(db, monitor.id, now);
}

const severityFor = (phase: ExpiryPhase): Severity => (phase === 'expired' ? 'critical' : 'high');
const needsIncident = (phase: ExpiryPhase) => PHASE_RANK[phase] >= PHASE_RANK.critical;

/** Turns the waiting announcements of a monitor, oldest first, into incident changes and notification jobs. */
export async function dispatchExpiryNotice(db: Kysely<Database>, monitorId: string, now: Date = new Date()): Promise<void> {
  const claimedUntil = new Date(now.getTime() + NOTICE_CLAIM_MS).toISOString();
  for (;;) {
    const claimed = await db
      .updateTable('monitor_status')
      .set({ expiry_notice: sql<string>`jsonb_set(expiry_notice, '{0,claimedUntil}', to_jsonb(${claimedUntil}::text))` })
      .where('monitor_id', '=', monitorId)
      .where('expiry_notice', 'is not', null)
      .where(sql<boolean>`coalesce((expiry_notice->0->>'claimedUntil')::timestamptz, '-infinity') < ${now}`)
      .returning('expiry_notice')
      .executeTakeFirst();
    if (!claimed) return;
    const [notice] = claimed.expiry_notice as ExpiryNotice[];
    if (!(await deliverNotice(db, monitorId, notice, now))) return;

    await db
      .updateTable('monitor_status')
      .set({ expiry_notice: sql<string>`nullif(expiry_notice - 0, '[]'::jsonb)` })
      .where('monitor_id', '=', monitorId)
      .where(sql<boolean>`expiry_notice->0->>'id' = ${notice.id}`)
      .execute();
  }
}

/** false when it could not be handed over and has to be tried again. */
async function deliverNotice(db: Kysely<Database>, monitorId: string, notice: ExpiryNotice, now: Date): Promise<boolean> {
  const monitor = await db
    .selectFrom('monitors')
    .select(['id', 'organization_id', 'project_id', 'name', 'display_name', 'target', 'enabled'])
    .where('id', '=', monitorId)
    .executeTakeFirst();

  try {
    if (monitor?.enabled) {
      const domain = monitor.target!;
      const incidentId = await syncIncident(db, monitor, notice);
      // A silent change only matters to the on-call service that was paged.
      if (notice.kind !== 'silent' || (needsIncident(notice.previousPhase) && !needsIncident(notice.phase))) {
        await monitorNotificationQueue.add(
          'monitor-domain-expiry',
          {
            monitorId,
            monitorName: monitor.name,
            organizationId: monitor.organization_id,
            projectId: monitor.project_id,
            status: 'up',
            severity: severityFor(notice.phase),
            target: domain,
            incidentId,
            domainExpiry: {
              noticeId: notice.id,
              kind: notice.kind,
              phase: notice.phase,
              previousPhase: notice.previousPhase,
              expiresAt: notice.expiresAt,
              daysRemaining: notice.expiresAt ? daysRemaining(new Date(notice.expiresAt), now) : null,
              lastReadAt: notice.stored?.readAt ?? null,
              registry: notice.stored?.registry,
            },
          },
          // Collapses a second hand-over if the process stops before the notice is cleared.
          { jobKey: `domain-expiry-${notice.id}` }
        );
      }
    }
  } catch (err) {
    // The claim expires and the next run tries again.
    console.error('[DomainExpiry] Could not announce the phase of monitor %s:', monitorId, err);
    return false;
  }

  return true;
}

/** Opens at the critical phase, updates that same incident on expiry, closes it below. */
async function syncIncident(
  db: Kysely<Database>,
  monitor: {
    id: string;
    organization_id: string;
    project_id: string;
    name: string;
    display_name: string | null;
    target: string | null;
  },
  notice: ExpiryNotice
): Promise<string | null> {
  const source = { organizationId: monitor.organization_id, source: 'monitor' as const, sourceId: monitor.id };

  if (!needsIncident(notice.phase)) {
    if (!needsIncident(notice.previousPhase)) return null;
    const resolved = await incidentsService.resolveFromSource({ ...source, resolvedAt: new Date(), reason: 'recovered' });
    await db.updateTable('monitor_status').set({ incident_id: null }).where('monitor_id', '=', monitor.id).execute();
    return resolved?.id ?? null;
  }

  const label = monitor.display_name ?? monitor.name;
  const expired = notice.phase === 'expired';
  const title = `Domain ${expired ? 'expired' : 'expiring'}: ${label}`;
  const summary =
    `${monitor.target} ${expired ? 'expired' : 'expires'} on ${notice.expiresAt?.slice(0, 10)}` +
    storedReadNote(notice.stored?.registry, notice.stored?.readAt);
  const severity = severityFor(notice.phase);
  const { incident } = await incidentsService.openOrUpdateFromSource({
    ...source,
    projectId: monitor.project_id,
    title,
    description: summary,
    severity,
    occurredAt: new Date(),
    metadata: {
      summary,
      monitorId: monitor.id,
      monitorName: monitor.name,
      monitorType: 'domain',
      target: monitor.target,
      expiresAt: notice.expiresAt,
      lastReadAt: notice.stored?.readAt ?? null,
      link: `/dashboard/uptime/${monitor.id}`,
    },
  });
  await incidentsService.setSeverityFromSource({ ...source, severity, title });
  await db.updateTable('monitor_status').set({ incident_id: incident.id }).where('monitor_id', '=', monitor.id).execute();
  return incident.id;
}

/** Announcements left over from a restart or a failed write. */
export async function flushExpiryNotices(db: Kysely<Database>, now: Date = new Date()): Promise<void> {
  const pending = await db
    .selectFrom('monitor_status')
    .select('monitor_id')
    .where('expiry_notice', 'is not', null)
    .execute();
  for (const row of pending) await dispatchExpiryNotice(db, row.monitor_id, now);
}

/**
 * A domain monitor is paused, deleted or pointed at another domain while an on-call
 * service is paged for it: queue the resolve. Never throws.
 */
export async function queueOnCallResolve(db: Kysely<Database>, monitor: Monitor, channelIds: string[]): Promise<void> {
  try {
    const row = await db
      .selectFrom('monitor_status')
      .select(['expiry_state', 'incident_id'])
      .where('monitor_id', '=', monitor.id)
      .executeTakeFirst();
    const state = row?.expiry_state as ExpiryState | null | undefined;
    // After a pause it was already resolved.
    if (!state || state.paused || !needsIncident(state.phase)) return;
    const previousPhase = state.phase;
    await monitorNotificationQueue.add('monitor-domain-expiry', {
      monitorId: monitor.id,
      monitorName: monitor.name,
      organizationId: monitor.organizationId,
      projectId: monitor.projectId,
      status: 'up',
      severity: 'high',
      target: monitor.target,
      channelIds: channelIds.length > 0 ? channelIds : undefined,
      // For the TLP label: a deleted monitor leaves its incidents unlinked.
      incidentId: row?.incident_id ?? null,
      domainExpiry: {
        noticeId: randomUUID(),
        kind: 'silent',
        phase: 'ok',
        previousPhase,
        expiresAt: null,
        daysRemaining: null,
      },
    });
  } catch (err) {
    console.error('[DomainExpiry] Failed to queue the resolve for monitor %s:', monitor.id, err);
  }
}
