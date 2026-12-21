import {
  DOMAIN_CHECK_DEFAULT_INTERVAL_SECONDS,
  DOMAIN_CHECK_MIN_INTERVAL_SECONDS,
  DOMAIN_DEFAULT_CRITICAL_DAYS,
  DOMAIN_DEFAULT_WARNING_DAYS,
} from '@logtide/shared';
import type {
  CreateMonitorInput,
  DnsRecordType,
  DomainCheckConfig,
  HttpConfig,
  Monitor,
  MonitorType,
} from '$lib/api/monitoring';

export const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export const DNS_RECORD_TYPES: DnsRecordType[] = ['A', 'AAAA', 'CNAME', 'MX', 'TXT'];
export const SEVERITY_OPTIONS = ['critical', 'high', 'medium', 'low', 'informational'] as const;
export const MAX_HEADERS = 20;
/** What the API returns in place of a hidden header value; sending it back keeps the saved one. */
export const HIDDEN_HEADER_VALUE = '********';

export type BodyAssertionKind = 'none' | 'contains' | 'regex';

export interface HeaderRow {
  name: string;
  value: string;
}

/** Every numeric input is a string so a cleared field is never NaN. */
export interface MonitorFormValues {
  name: string;
  type: MonitorType;
  target: string;
  intervalSeconds: string;
  timeoutSeconds: string;
  failureThreshold: string;
  gracePeriodSeconds: string;
  autoResolve: boolean;
  enabled: boolean;
  severity: string;
  method: string;
  expectedStatus: string;
  headers: HeaderRow[];
  bodyAssertionKind: BodyAssertionKind;
  bodyAssertionValue: string;
  warnDays: string;
  recordType: DnsRecordType;
  expectedValue: string;
  warningDays: string;
  criticalDays: string;
  manualExpiresAt: string;
  displayName: string;
  groupName: string;
}

const n = (value: number) => value.toLocaleString('en-US');

/** "30 seconds", "5 minutes": whole minutes when divisible by 60, else seconds. */
export function formatInterval(seconds: number): string {
  if (seconds >= 60 && seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${n(minutes)} ${minutes === 1 ? 'minute' : 'minutes'}`;
  }
  return `${n(seconds)} ${seconds === 1 ? 'second' : 'seconds'}`;
}

/** The sentence shown for an organization whose plan sets a minimum check interval. */
export function intervalFloorMessage(floor: number): string {
  return `Checks every ${formatInterval(floor)} or slower on this organization's plan.`;
}

const INTERVAL_PRESETS = [30, 60, 300, 900, 3600] as const;

export interface IntervalOption {
  seconds: number;
  label: string;
  disabled: boolean;
}

/** Quick-pick intervals; the ones under the plan floor are flagged disabled. */
export function intervalOptions(floor: number | null | undefined): IntervalOption[] {
  return INTERVAL_PRESETS.map((seconds) => ({
    seconds,
    label: formatInterval(seconds),
    disabled: floor != null && seconds < floor,
  }));
}

/** `floor` is the plan minimum interval in seconds (null = none). */
export function defaultValues(type: MonitorType, floor?: number | null): MonitorFormValues {
  const base: MonitorFormValues = {
    name: '',
    type,
    target: '',
    intervalSeconds: '60',
    timeoutSeconds: '10',
    failureThreshold: '2',
    gracePeriodSeconds: '',
    autoResolve: true,
    enabled: true,
    severity: 'high',
    method: 'GET',
    expectedStatus: '',
    headers: [],
    bodyAssertionKind: 'none',
    bodyAssertionValue: '',
    warnDays: '14',
    recordType: 'A',
    expectedValue: '',
    warningDays: String(DOMAIN_DEFAULT_WARNING_DAYS),
    criticalDays: String(DOMAIN_DEFAULT_CRITICAL_DAYS),
    manualExpiresAt: '',
    displayName: '',
    groupName: '',
  };
  const raised = (seconds: number) => String(Math.max(seconds, floor ?? 0));
  if (type === 'ssl') return { ...base, intervalSeconds: raised(3600), failureThreshold: '1' };
  if (type === 'dns') return { ...base, intervalSeconds: raised(300) };
  if (type === 'domain') return { ...base, intervalSeconds: raised(DOMAIN_CHECK_DEFAULT_INTERVAL_SECONDS) };
  return { ...base, intervalSeconds: raised(60) };
}

export function valuesFromMonitor(m: Monitor, mode: 'edit' | 'duplicate'): MonitorFormValues {
  const v = defaultValues(m.type);
  const http = m.httpConfig;
  const ssl = m.type === 'ssl' ? (m.checkConfig as { warnDays?: number } | null) : null;
  const dns =
    m.type === 'dns' ? (m.checkConfig as { recordType?: DnsRecordType; expectedValue?: string } | null) : null;

  const values: MonitorFormValues = {
    ...v,
    name: mode === 'duplicate' ? `${m.name} (copy)` : m.name,
    target: m.target ?? '',
    intervalSeconds: String(m.intervalSeconds),
    timeoutSeconds: String(m.timeoutSeconds),
    failureThreshold: String(m.failureThreshold),
    gracePeriodSeconds: m.gracePeriodSeconds != null ? String(m.gracePeriodSeconds) : '',
    autoResolve: m.autoResolve,
    enabled: m.enabled,
    severity: m.severity,
    // The public identity belongs to the original; a copy starts without it.
    displayName: mode === 'duplicate' ? '' : (m.displayName ?? ''),
    groupName: m.groupName ?? '',
  };

  if (http) {
    values.method = (http.method ?? 'GET').toUpperCase();
    values.expectedStatus = http.expectedStatus != null ? String(http.expectedStatus) : '';
    // A copy cannot reuse a hidden value: the new monitor has nothing saved to keep.
    values.headers = Object.entries(http.headers ?? {}).map(([name, value]) => ({
      name,
      value: mode === 'duplicate' && value === HIDDEN_HEADER_VALUE ? '' : value,
    }));
    if (http.bodyAssertion?.type === 'contains') {
      values.bodyAssertionKind = 'contains';
      values.bodyAssertionValue = http.bodyAssertion.value;
    } else if (http.bodyAssertion?.type === 'regex') {
      values.bodyAssertionKind = 'regex';
      values.bodyAssertionValue = http.bodyAssertion.pattern;
    }
  }
  if (ssl?.warnDays != null) values.warnDays = String(ssl.warnDays);
  if (dns) {
    if (dns.recordType) values.recordType = dns.recordType;
    values.expectedValue = dns.expectedValue ?? '';
  }
  if (m.type === 'domain') {
    const c = m.checkConfig as Partial<DomainCheckConfig> | null;
    if (c?.warningDays != null) values.warningDays = String(c.warningDays);
    if (c?.criticalDays != null) values.criticalDays = String(c.criticalDays);
    values.manualExpiresAt = c?.manualExpiresAt ?? '';
  }
  return values;
}

/** Strict integer parse: blank or non-numeric text is NaN, never 0. */
export function parseIntField(raw: string): number {
  const t = String(raw ?? '').trim();
  return /^-?\d+$/.test(t) ? Number(t) : NaN;
}

function inRange(raw: string, min: number, max: number): boolean {
  const n = parseIntField(raw);
  return Number.isFinite(n) && n >= min && n <= max;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const HOSTNAME = /^(?=.{1,253}\.?$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i;

export function isHostnameNotIp(name: string): boolean {
  const t = name.trim();
  if (!t || IPV4.test(t) || t.includes(':')) return false;
  return HOSTNAME.test(t);
}

const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

export function hasProbeFields(type: MonitorType): boolean {
  return type !== 'heartbeat' && type !== 'log_heartbeat' && type !== 'domain';
}

/** Returns an error message per invalid field, keyed by field name. Empty means valid. */
export function validateMonitorForm(
  v: MonitorFormValues,
  editing: boolean,
  floor?: number | null,
  /** Interval of the monitor being edited: keeping it as it is never trips the floor. */
  originalIntervalSeconds?: number | null,
  /** The domain's extension publishes no expiry. */
  manualDateRequired = false,
): Record<string, string> {
  const errors: Record<string, string> = {};
  const target = v.target.trim();

  if (!v.name.trim()) errors.name = 'Enter a name';
  else if (v.name.length > 255) errors.name = 'Use 255 characters or fewer';

  const minInterval = v.type === 'domain' ? DOMAIN_CHECK_MIN_INTERVAL_SECONDS : 30;
  if (!inRange(v.intervalSeconds, minInterval, 86400)) {
    errors.intervalSeconds = `Enter a whole number between ${n(minInterval)} and 86,400`;
  } else if (
    floor != null &&
    parseIntField(v.intervalSeconds) < floor &&
    !(editing && parseIntField(v.intervalSeconds) === originalIntervalSeconds)
  ) {
    errors.intervalSeconds = intervalFloorMessage(floor);
  }
  if (hasProbeFields(v.type) && !inRange(v.timeoutSeconds, 1, 60)) {
    errors.timeoutSeconds = 'Enter a whole number between 1 and 60';
  }
  if (!inRange(v.failureThreshold, 1, 20)) {
    errors.failureThreshold = 'Enter a whole number between 1 and 20';
  }

  if (v.type === 'log_heartbeat') {
    if (!target) errors.target = 'Enter a service name';
    if (v.gracePeriodSeconds.trim() !== '' && !inRange(v.gracePeriodSeconds, 60, 86400)) {
      errors.gracePeriodSeconds = 'Enter a whole number between 60 and 86,400';
    }
  }

  if (v.type === 'http') {
    if (!target) errors.target = 'Enter a URL';
    else if (!editing && !/^https?:\/\//i.test(target)) errors.target = 'The URL must start with http:// or https://';
    if (v.expectedStatus.trim() !== '' && !inRange(v.expectedStatus, 100, 599)) {
      errors.expectedStatus = 'Enter a status code between 100 and 599';
    }
    const named = v.headers.filter((h) => h.name.trim() || h.value.trim());
    if (named.length > MAX_HEADERS) errors.headers = `Use ${MAX_HEADERS} headers or fewer`;
    else if (named.some((h) => !HEADER_NAME.test(h.name.trim()))) {
      errors.headers = 'Header names can use letters, numbers and hyphens only';
    } else if (named.some((h) => h.value.length > 1024)) {
      errors.headers = 'Header values must be 1,024 characters or fewer';
    }
    if (v.bodyAssertionKind === 'regex' && v.bodyAssertionValue) {
      try {
        new RegExp(v.bodyAssertionValue);
      } catch {
        errors.bodyAssertionValue = 'Enter a valid regular expression';
      }
    }
    if (v.bodyAssertionKind !== 'none' && !v.bodyAssertionValue) {
      errors.bodyAssertionValue = 'Enter the text to look for';
    }
  }

  if (v.type === 'tcp') {
    if (!target) errors.target = 'Enter host:port';
    else if (!editing && !/^.+:\d{1,5}$/.test(target)) errors.target = 'Use the host:port format';
  }

  if (v.type === 'ssl') {
    if (!target) errors.target = 'Enter a hostname';
    else if (target.includes('://')) errors.target = 'Enter a hostname without http:// or https://';
    if (!inRange(v.warnDays, 1, 365)) errors.warnDays = 'Enter a whole number between 1 and 365';
  }

  if (v.type === 'domain') {
    if (!target) errors.target = 'Enter a domain';
    if (!inRange(v.warningDays, 2, 365)) errors.warningDays = 'Enter a whole number between 2 and 365';
    if (!inRange(v.criticalDays, 1, 364)) errors.criticalDays = 'Enter a whole number between 1 and 364';
    else if (parseIntField(v.criticalDays) >= parseIntField(v.warningDays)) {
      errors.criticalDays = 'Use fewer days than the first notice';
    }
    if (manualDateRequired && !v.manualExpiresAt) errors.manualExpiresAt = 'Enter the expiry date';
  }

  if (v.type === 'dns') {
    if (!target) errors.target = 'Enter a hostname';
    else if (!isHostnameNotIp(target)) errors.target = 'Enter a hostname, not an IP address or URL';
  }

  if (v.displayName.length > 255) errors.displayName = 'Use 255 characters or fewer';
  if (v.groupName.length > 100) errors.groupName = 'Use 100 characters or fewer';

  return errors;
}

export function buildHttpConfig(v: MonitorFormValues): HttpConfig {
  const config: HttpConfig = { method: v.method.toUpperCase() };
  if (v.expectedStatus.trim() !== '') config.expectedStatus = parseIntField(v.expectedStatus);
  const headers: Record<string, string> = {};
  for (const h of v.headers) {
    const name = h.name.trim();
    if (name) headers[name] = h.value;
  }
  if (Object.keys(headers).length > 0) config.headers = headers;
  if (v.bodyAssertionKind === 'contains' && v.bodyAssertionValue) {
    config.bodyAssertion = { type: 'contains', value: v.bodyAssertionValue };
  } else if (v.bodyAssertionKind === 'regex' && v.bodyAssertionValue) {
    config.bodyAssertion = { type: 'regex', pattern: v.bodyAssertionValue };
  }
  return config;
}

export function buildPayload(
  v: MonitorFormValues,
  ctx: { organizationId: string; projectId: string }
): CreateMonitorInput {
  const payload: CreateMonitorInput = {
    organizationId: ctx.organizationId,
    projectId: ctx.projectId,
    name: v.name.trim(),
    type: v.type,
    target: v.type === 'heartbeat' ? null : v.target.trim() || null,
    intervalSeconds: parseIntField(v.intervalSeconds),
    failureThreshold: parseIntField(v.failureThreshold),
    gracePeriodSeconds:
      v.type === 'log_heartbeat' && v.gracePeriodSeconds.trim() !== ''
        ? parseIntField(v.gracePeriodSeconds)
        : null,
    autoResolve: v.autoResolve,
    enabled: v.enabled,
    severity: v.severity,
    displayName: v.displayName.trim() || null,
    groupName: v.groupName.trim() || null,
  };
  if (hasProbeFields(v.type)) payload.timeoutSeconds = parseIntField(v.timeoutSeconds);
  if (v.type === 'http') payload.httpConfig = buildHttpConfig(v);
  if (v.type === 'ssl') payload.checkConfig = { warnDays: parseIntField(v.warnDays) };
  if (v.type === 'domain') {
    payload.checkConfig = {
      warningDays: parseIntField(v.warningDays),
      criticalDays: parseIntField(v.criticalDays),
      ...(v.manualExpiresAt ? { manualExpiresAt: v.manualExpiresAt } : {}),
    };
  }
  if (v.type === 'dns') {
    const expected = v.expectedValue.trim();
    payload.checkConfig = {
      recordType: v.recordType,
      ...(expected ? { expectedValue: expected } : {}),
    };
  }
  return payload;
}
