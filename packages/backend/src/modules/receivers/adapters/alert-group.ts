/**
 * The payload Alertmanager's webhook (version 4) and Grafana's webhook contact
 * point share: a group of alerts with a status. One group is one incident, so
 * it follows the grouping the user chose in the source.
 * https://prometheus.io/docs/alerting/latest/configuration/#webhook_config
 * https://grafana.com/docs/grafana/latest/alerting/configure-notifications/manage-contact-points/integrations/webhook-notifier/
 */
import type { LogInput, LogLevel, Severity } from '@logtide/shared';
import { highestSeverity } from '../../siem/grouping/thresholds.js';
import {
  asRecord,
  cleanLine,
  dateOf,
  entityOf,
  entityOfInstance,
  MAX_DESCRIPTION,
  MAX_TITLE,
  safeKey,
  safeLink,
  severityFrom,
} from './incident-common.js';
import { receivedTime, type AdapterReceiverInfo, type AdapterResult, type ExternalEntity } from './types.js';

const MAX_LOGS = 100;
const LISTED = 10;

const LEVELS: Record<Severity, LogLevel> = {
  critical: 'critical',
  high: 'error',
  medium: 'warn',
  low: 'info',
  informational: 'info',
};

interface Alert {
  status: 'firing' | 'resolved';
  labels: Record<string, unknown>;
  annotations: Record<string, unknown>;
  raw: Record<string, unknown>;
}

function entityFrom(labels: Record<string, unknown>): ExternalEntity | undefined {
  for (const name of ['client_ip', 'source_ip', 'src_ip', 'ip']) if (labels[name]) return entityOfInstance(labels[name]);
  for (const name of ['user', 'username']) if (labels[name]) return entityOf('user', labels[name]);
  for (const name of ['instance', 'host', 'hostname', 'node']) if (labels[name]) return entityOfInstance(labels[name]);
  for (const name of ['service', 'job']) if (labels[name]) return entityOf('service', labels[name]);
  return undefined;
}

export function alertGroup(
  provider: 'grafana' | 'alertmanager',
  payload: Record<string, unknown>,
  receiver: AdapterReceiverInfo
): AdapterResult {
  const name = provider === 'grafana' ? 'Grafana' : 'Alertmanager';
  if (!Array.isArray(payload.alerts) || payload.alerts.length === 0 || !['firing', 'resolved'].includes(payload.status as string)) {
    return { kind: 'skipped', reason: `not a ${name} webhook: it needs a status and a list of alerts` };
  }
  const status = payload.status === 'resolved' ? 'resolved' : 'open';
  const alerts: Alert[] = payload.alerts.map((item) => {
    const raw = asRecord(item);
    return {
      status: raw.status === 'resolved' ? 'resolved' : 'firing',
      labels: asRecord(raw.labels),
      annotations: asRecord(raw.annotations),
      raw,
    };
  });
  const firing = alerts.filter((a) => a.status === 'firing');
  const relevant = status === 'open' && firing.length > 0 ? firing : alerts;
  const common = asRecord(payload.commonLabels);
  const commonNotes = asRecord(payload.commonAnnotations);
  const only = relevant.length === 1 ? relevant[0] : undefined;
  const first = relevant[0];

  const alertname =
    cleanLine(common.alertname, MAX_TITLE) ??
    cleanLine(asRecord(payload.groupLabels).alertname, MAX_TITLE) ??
    cleanLine(first.labels.alertname, MAX_TITLE);
  const title =
    cleanLine(commonNotes.summary ?? only?.annotations.summary, MAX_TITLE) ??
    alertname ??
    // Grafana's title starts with the state, which would get stale.
    cleanLine(typeof payload.title === 'string' ? payload.title.replace(/^\[[^\]]*\]\s*/, '') : null, MAX_TITLE) ??
    `${name} alert`;

  const severities = relevant.map((a) => severityFrom(a.labels.severity)).filter((s): s is Severity => s !== null);
  const severity = severities.length > 0 ? highestSeverity(severities) : (severityFrom(common.severity) ?? 'medium');

  const key = safeKey(payload.groupKey) ?? safeKey(alertname) ?? safeKey(first.raw.fingerprint) ?? safeKey(title)!;

  const note = cleanLine(commonNotes.description ?? first.annotations.description, MAX_DESCRIPTION);
  const instances = [
    ...new Set(relevant.map((a) => cleanLine(a.labels.instance ?? a.labels.host, 100)).filter((v): v is string => !!v)),
  ];
  const description = [
    note,
    `${relevant.length} ${relevant.length === 1 ? 'alert' : 'alerts'}${status === 'open' ? ' firing' : ' resolved'}` +
      (instances.length > 0
        ? `: ${instances.slice(0, LISTED).join(', ')}${instances.length > LISTED ? ` and ${instances.length - LISTED} more` : ''}`
        : '') +
      '.',
  ]
    .filter(Boolean)
    .join('\n');

  const starts = relevant.map((a) => dateOf(a.raw.startsAt)).filter((d): d is Date => !!d);
  const ends = relevant.map((a) => dateOf(a.raw.endsAt)).filter((d): d is Date => !!d);
  const latest = (dates: Date[]) => (dates.length > 0 ? new Date(Math.max(...dates.map((d) => d.getTime()))) : undefined);
  const startedAt = latest(starts);

  const link =
    safeLink(first.raw.generatorURL) ??
    safeLink(first.raw.panelURL) ??
    safeLink(first.raw.dashboardURL) ??
    safeLink(payload.externalURL);

  const time = receivedTime(receiver);
  const logs: LogInput[] = alerts.slice(0, MAX_LOGS).map((alert) => {
    const rule = cleanLine(alert.labels.alertname, 200) ?? title;
    const summary = cleanLine(alert.annotations.summary, 500);
    return {
      time,
      service: (cleanLine(alert.labels.service ?? alert.labels.job, 100) ?? receiver.name).slice(0, 100),
      level: alert.status === 'resolved' ? 'info' : LEVELS[severityFrom(alert.labels.severity) ?? severity],
      message: `${alert.status === 'resolved' ? 'Resolved' : 'Firing'}: ${rule}${summary ? `: ${summary}` : ''}`,
      metadata: {
        receiver: { id: receiver.id, name: receiver.name, adapter: provider },
        alert: alert.raw,
      },
    };
  });

  return {
    kind: 'logs',
    logs,
    incidents: [
      {
        key,
        status,
        severity,
        title,
        description,
        entity: entityFrom(Object.keys(common).length > 0 && !only ? common : first.labels),
        link,
        startedAt: status === 'open' ? startedAt : undefined,
        occurredAt: (status === 'open' ? startedAt : latest(ends)) ?? new Date(time),
      },
    ],
  };
}
