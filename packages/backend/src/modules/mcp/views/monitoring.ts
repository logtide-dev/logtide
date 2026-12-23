import type { Monitor, MonitorResult } from '../../monitoring/types.js';
import type { Outage, UptimeSummary } from '../../monitoring/uptime-stats.js';
import type { StatusIncident, StatusIncidentUpdate } from '../../status-incidents/service.js';
import type { Maintenance } from '../../maintenances/service.js';
import type { HardwareHostDetail, HardwareHostSummary } from '@logtide/shared';
import type { ProjectHealthDetail } from '../../projects/stats.js';

const iso = (v: Date | string | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());

const SCHEME_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Host of a non-URL target (host, host:port, user@host/path): never userinfo, port, path, query or fragment. */
function bareHost(raw: string): string {
  let rest = raw.trim();
  const end = rest.search(/[/?#]/);
  if (end >= 0) rest = rest.slice(0, end);
  const at = rest.lastIndexOf('@');
  if (at >= 0) rest = rest.slice(at + 1);
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    return close >= 0 ? rest.slice(0, close + 1) : rest;
  }
  const colon = rest.indexOf(':');
  return colon >= 0 ? rest.slice(0, colon) : rest;
}

/**
 * Target reduced to `scheme://host[:port]` for URLs and to the bare host for
 * everything else. Query strings and paths often carry tokens, userinfo
 * carries passwords, so none of them are ever returned.
 */
export function redactTarget(target: string | null): string | null {
  if (target === null || target === '') return target;
  if (SCHEME_URL.test(target)) {
    try {
      const url = new URL(target);
      if (url.host) return `${url.protocol}//${url.host}`;
    } catch {
      // fall through to the bare host
    }
  }
  // Free text (a heartbeat target can be any string) is cut at the first whitespace;
  // what is left must still look like a host, else nothing is returned.
  const word = target.trim().split(/\s/)[0] ?? '';
  const host = bareHost(word.replace(SCHEME_URL, ''));
  return /^[A-Za-z0-9._:\-[\]]+$/.test(host) ? host : '';
}

/** Monitor fields an agent needs. No headers, body assertion, full target or channel data. */
export function toMonitorView(m: Monitor) {
  const http = m.httpConfig;
  const check = m.checkConfig as {
    warnDays?: number;
    recordType?: string;
    warningDays?: number;
    criticalDays?: number;
  } | null;
  return {
    id: m.id,
    projectId: m.projectId,
    name: m.name,
    displayName: m.displayName,
    type: m.type,
    target: redactTarget(m.target),
    intervalSeconds: m.intervalSeconds,
    timeoutSeconds: m.timeoutSeconds,
    gracePeriodSeconds: m.gracePeriodSeconds,
    failureThreshold: m.failureThreshold,
    autoResolve: m.autoResolve,
    enabled: m.enabled,
    severity: m.severity,
    groupName: m.groupName,
    httpConfig: http
      ? {
          ...(http.method !== undefined ? { method: http.method } : {}),
          ...(http.expectedStatus !== undefined ? { expectedStatus: http.expectedStatus } : {}),
        }
      : null,
    checkConfig: check
      ? {
          ...(check.warnDays !== undefined ? { warnDays: check.warnDays } : {}),
          ...(check.recordType !== undefined ? { recordType: check.recordType } : {}),
          ...(check.warningDays !== undefined ? { warningDays: check.warningDays } : {}),
          ...(check.criticalDays !== undefined ? { criticalDays: check.criticalDays } : {}),
        }
      : null,
    status: m.status
      ? {
          status: m.status.status,
          consecutiveFailures: m.status.consecutiveFailures,
          lastCheckedAt: iso(m.status.lastCheckedAt),
          lastStatusChangeAt: iso(m.status.lastStatusChangeAt),
          responseTimeMs: m.status.responseTimeMs,
          lastErrorCode: m.status.lastErrorCode,
          detail: m.status.detail,
        }
      : null,
    createdAt: iso(m.createdAt),
  };
}

export function viewMonitorResult(r: MonitorResult) {
  return {
    time: iso(r.time),
    status: r.status,
    responseTimeMs: r.responseTimeMs,
    statusCode: r.statusCode,
    errorCode: r.errorCode,
    isHeartbeat: r.isHeartbeat,
  };
}

export function viewUptime(s: UptimeSummary | null) {
  return s ? s.windows : null;
}

export function viewOutage(o: Outage) {
  return {
    incidentId: o.incidentId,
    title: o.title,
    status: o.status,
    severity: o.severity,
    startedAt: o.startedAt,
    resolvedAt: o.resolvedAt,
    durationSeconds: o.durationSeconds,
  };
}

export function viewStatusIncident(i: StatusIncident) {
  return {
    id: i.id,
    projectId: i.projectId,
    title: i.title,
    status: i.status,
    severity: i.severity,
    createdAt: iso(i.createdAt),
    updatedAt: iso(i.updatedAt),
    resolvedAt: iso(i.resolvedAt),
    monitorIds: i.monitorIds,
    sourceIncidentId: i.sourceIncidentId,
  };
}

export function viewStatusIncidentUpdate(u: StatusIncidentUpdate) {
  return { id: u.id, status: u.status, message: u.message, createdAt: iso(u.createdAt) };
}

export function viewMaintenance(m: Maintenance) {
  return {
    id: m.id,
    projectId: m.projectId,
    title: m.title,
    description: m.description,
    status: m.status,
    scheduledStart: iso(m.scheduledStart),
    scheduledEnd: iso(m.scheduledEnd),
    actualStart: iso(m.actualStart),
    actualEnd: iso(m.actualEnd),
    autoUpdateStatus: m.autoUpdateStatus,
    monitorIds: m.monitorIds,
  };
}

const HEALTH_DETAIL_KEYS = ['lastEventAt', 'silentMinutes', 'count60m', 'count24h', 'maxPastHours', 'maxFutureHours'];

function viewSkew(s: ProjectHealthDetail['checks']['skew'][keyof ProjectHealthDetail['checks']['skew']]) {
  return s
    ? { count24h: s.count24h, maxPastMs: s.maxPastMs, maxFutureMs: s.maxFutureMs, lastSeenAt: s.lastSeenAt }
    : null;
}

/** Project health without the settings block (it holds notification channel ids). */
export function viewProjectHealth(h: ProjectHealthDetail) {
  return {
    status: h.status,
    lastEventAt: h.lastEventAt,
    issues: h.issues.map((i) => ({
      id: i.id,
      checkKey: i.checkKey,
      severity: i.severity,
      openedAt: i.openedAt,
      lastSeenAt: i.lastSeenAt,
      resolvedAt: i.resolvedAt,
      details: Object.fromEntries(
        HEALTH_DETAIL_KEYS.filter((k) => ['string', 'number', 'boolean'].includes(typeof i.details[k])).map((k) => [
          k,
          i.details[k],
        ]),
      ),
      mute: i.mute ? { until: i.mute.until, untilResolved: i.mute.untilResolved } : null,
    })),
    checks: {
      receiving: h.checks.receiving,
      piiRejected24h: h.checks.piiRejected24h,
      revokedKey24h: h.checks.revokedKey24h,
      skew: {
        logs: viewSkew(h.checks.skew.logs),
        spans: viewSkew(h.checks.skew.spans),
        metrics: viewSkew(h.checks.skew.metrics),
      },
    },
    silentEnabled: h.settings.silentEnabled,
    silentMinutes: h.settings.silentMinutes,
  };
}

export function viewHardwareHost(h: HardwareHostSummary) {
  return {
    id: h.id,
    hostName: h.hostName,
    projectId: h.projectId,
    status: h.status,
    components: h.components,
    isVirtual: h.isVirtual,
    info: h.info,
    lastSeenAt: h.lastSeenAt,
    statusChangedAt: h.statusChangedAt,
    muted: h.muted,
    findingsCount: h.findingsCount,
  };
}

export function viewHardwareHostDetail(h: HardwareHostDetail) {
  return {
    ...viewHardwareHost(h),
    firstSeenAt: h.firstSeenAt,
    lastEvaluatedAt: h.lastEvaluatedAt,
    findings: h.findings,
    collectors: h.collectors,
  };
}
