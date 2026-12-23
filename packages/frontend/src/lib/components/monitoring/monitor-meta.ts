import type { Monitor, MonitorType } from '$lib/api/monitoring';
import { severityTone, stateTone, type Tone } from '$lib/utils/severity';

export const MONITOR_TYPE_OPTIONS: { value: MonitorType; label: string; description: string }[] = [
  { value: 'http', label: 'HTTP(S)', description: 'Request a URL and check the status code and body' },
  { value: 'tcp', label: 'TCP port', description: 'Open a connection to a host and port' },
  {
    value: 'heartbeat',
    label: 'Heartbeat (push)',
    description: 'Your service sends a request on a schedule',
  },
  {
    value: 'log_heartbeat',
    label: 'Log heartbeat',
    description: 'Down when a service stops sending logs',
  },
  {
    value: 'ssl',
    label: 'SSL certificate',
    description: 'Check that the certificate is valid and not about to expire',
  },
  {
    value: 'dns',
    label: 'DNS record',
    description: 'Resolve a record and compare it to an expected value',
  },
  {
    value: 'domain',
    label: 'Domain expiry',
    description: 'Warn before a domain registration expires',
  },
];

export function monitorTypeLabel(type: MonitorType): string {
  return MONITOR_TYPE_OPTIONS.find((o) => o.value === type)?.label ?? type;
}

const ERROR_CODE_LABELS: Record<string, string> = {
  timeout: 'Timed out',
  dns_error: 'DNS lookup failed',
  connection_refused: 'Connection refused',
  ssl_error: 'Certificate error',
  http_error: 'Unexpected response',
  text_not_in_first_10mb: 'Text not found in the first 10 MB',
  no_heartbeat: 'No heartbeat received',
  blocked: 'Target not allowed',
  cert_expiring: 'Certificate expires soon',
  cert_expired: 'Certificate expired',
  dns_mismatch: 'DNS record does not match',
  dns_no_records: 'No DNS records found',
  domain_expired: 'Domain expired',
  unexpected: 'Unexpected error',
};

export function errorCodeLabel(code: string | null | undefined): string {
  if (!code) return '-';
  if (Object.prototype.hasOwnProperty.call(ERROR_CODE_LABELS, code)) return ERROR_CODE_LABELS[code];
  const text = code.replace(/_/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function monitorStateTone(status: 'up' | 'down' | 'unknown', enabled: boolean): Tone {
  if (!enabled) return stateTone('disabled');
  if (status === 'up') return stateTone('up');
  if (status === 'down') return stateTone('down');
  return stateTone('disabled');
}

/** Key of the shared state badge. */
export function monitorStateKey(status: 'up' | 'down' | 'unknown' | undefined, enabled: boolean): string {
  return enabled ? (status ?? 'unknown') : 'paused';
}

export function monitorStateLabel(
  status: 'up' | 'down' | 'unknown' | undefined,
  enabled: boolean
): string {
  if (!enabled) return 'Paused';
  if (status === 'up') return 'Up';
  if (status === 'down') return 'Down';
  return 'Unknown';
}

type DomainMonitor = Pick<Monitor, 'enabled' | 'status'>;

/**
 * A domain reads as valid, expiring, expired or unknown, never "up" or "down"
 * (the public page and the summary counts do treat an expired one as down).
 */
export function domainStateLabel(m: DomainMonitor): string {
  if (!m.enabled) return 'Paused';
  if (!m.status || m.status.status === 'unknown') return 'Unknown';
  const phase = m.status.detail?.phase;
  if (phase === 'expired') return 'Expired';
  if (phase === 'warning' || phase === 'critical') return 'Expiring';
  return 'Valid';
}

/** Key of the shared state badge. */
export function domainStateKey(m: DomainMonitor): string {
  if (!m.enabled) return 'paused';
  if (!m.status || m.status.status === 'unknown') return 'unknown';
  const phase = m.status.detail?.phase;
  if (phase === 'expired' || phase === 'critical') return 'down';
  return phase === 'warning' ? 'warning' : 'up';
}

export function domainStateTone(m: DomainMonitor): Tone {
  if (!m.enabled || !m.status || m.status.status === 'unknown') return stateTone('disabled');
  const phase = m.status.detail?.phase;
  if (phase === 'warning') return severityTone('medium');
  if (phase === 'critical') return severityTone('high');
  if (phase === 'expired') return severityTone('critical');
  return stateTone('up');
}

export function daysLeftLabel(days: number | null | undefined): string {
  if (days == null) return '-';
  if (days < 0) return 'Expired';
  if (days === 0) return 'Less than a day left';
  return `${days.toLocaleString('en-US')} ${days === 1 ? 'day' : 'days'} left`;
}

export function formatResponseTime(ms: number | null | undefined): string {
  if (ms == null) return '-';
  if (ms < 1000) return `${ms.toLocaleString('en-US')} ms`;
  return `${(ms / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} s`;
}

/** Public name of a monitor: the display name when set, else the real name. */
export function monitorTitle(m: { name: string; displayName?: string | null }): string {
  return m.displayName?.trim() ? m.displayName : m.name;
}

export interface MonitorSummary {
  total: number;
  up: number;
  down: number;
  paused: number;
  unknown: number;
}

type FilterableMonitor = {
  name: string;
  displayName?: string | null;
  groupName?: string | null;
  target: string | null;
  type: MonitorType;
  enabled: boolean;
  status?: { status: 'up' | 'down' | 'unknown' } | null;
};

export type MonitorStatusFilter = 'all' | 'up' | 'down' | 'paused' | 'unknown';

export function summarizeMonitors(monitors: FilterableMonitor[]): MonitorSummary {
  const s: MonitorSummary = { total: monitors.length, up: 0, down: 0, paused: 0, unknown: 0 };
  for (const m of monitors) {
    if (!m.enabled) s.paused++;
    else if (m.status?.status === 'up') s.up++;
    else if (m.status?.status === 'down') s.down++;
    else s.unknown++;
  }
  return s;
}

export function filterMonitors<T extends FilterableMonitor>(
  monitors: T[],
  status: MonitorStatusFilter,
  query: string
): T[] {
  const q = query.trim().toLowerCase();
  return monitors.filter((m) => {
    if (
      q &&
      !(
        m.name.toLowerCase().includes(q) ||
        (m.displayName ?? '').toLowerCase().includes(q) ||
        (m.groupName ?? '').toLowerCase().includes(q) ||
        (m.target ?? '').toLowerCase().includes(q) ||
        monitorTypeLabel(m.type).toLowerCase().includes(q)
      )
    ) {
      return false;
    }
    if (status === 'all') return true;
    if (status === 'paused') return !m.enabled;
    if (!m.enabled) return false;
    const s = m.status?.status ?? 'unknown';
    if (status === 'unknown') return s !== 'up' && s !== 'down';
    return s === status;
  });
}

/** "45 s", "4 min 12 s", "2 h 5 min", "3 d 4 h". */
export function formatDuration(totalSeconds: number | null | undefined): string {
  if (totalSeconds == null || !Number.isFinite(totalSeconds) || totalSeconds < 0) return '-';
  const s = Math.floor(totalSeconds);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 === 0 ? `${h} h` : `${h} h ${m % 60} min`;
  const d = Math.floor(h / 24);
  return h % 24 === 0 ? `${d} d` : `${d} d ${h % 24} h`;
}

export const STATUS_UPDATE_SEVERITIES = [
  { value: 'minor', label: 'Minor' },
  { value: 'major', label: 'Major' },
  { value: 'critical', label: 'Critical' },
] as const;

export const STATUS_UPDATE_STATUSES = [
  { value: 'investigating', label: 'Investigating' },
  { value: 'identified', label: 'Identified' },
  { value: 'monitoring', label: 'Monitoring' },
  { value: 'resolved', label: 'Resolved' },
] as const;

export function statusUpdateSeverityLabel(value: string): string {
  return STATUS_UPDATE_SEVERITIES.find((s) => s.value === value)?.label ?? value;
}

export function statusUpdateStatusLabel(value: string): string {
  return STATUS_UPDATE_STATUSES.find((s) => s.value === value)?.label ?? value;
}

/** Severity module key for a status update severity, so badges share one palette. */
export function statusUpdateSeverityTone(value: string): string {
  if (value === 'critical') return 'critical';
  if (value === 'major') return 'high';
  return 'medium';
}
