import {
  SOURCE_STATUS_RANK,
  formatMetricValue,
  formatPlainNumber,
  type HostSourceSummary,
  type MetricAttrFilter,
  type MetricSourceKind,
  type MetricSourceStatus,
  type ServiceSourceSummary,
  type SourceSignalValue,
} from '@logtide/shared';
import type { DataTableSort } from '$lib/components/app/data-table';
import { markEstimated } from '$lib/components/traces/estimated';
import { defaultExplorerQuery, writeExplorerQuery } from '$lib/utils/metrics-explorer-url';

// Pure helpers of the Metrics Sources pages: kind filter, sorting, filtering
// and the links that leave a source page.

export type KindFilter = 'all' | MetricSourceKind;

export const SETUP_DOCS = {
  hardware: 'https://logtide.dev/docs/hardware-health/',
  otlp: 'https://logtide.dev/docs/opentelemetry/',
} as const;

/** `?kind=host|service`; anything else shows every kind. */
export function parseKind(value: string | null | undefined): KindFilter {
  return value === 'host' || value === 'service' ? value : 'all';
}

/**
 * Requests per second for people: a quiet service handles a few requests an
 * hour, which "/s" with two decimals would show as "0/s". Below one request
 * every 10 seconds the value switches to per minute, then per hour.
 */
export function formatRequestRate(perSecond: number | null | undefined): string {
  if (perSecond === null || perSecond === undefined || !Number.isFinite(perSecond)) return 'n/a';
  if (perSecond <= 0) return '0/s';
  if (perSecond >= 0.1) return formatMetricValue(perSecond, 'req/s');
  const perMinute = perSecond * 60;
  if (perMinute >= 0.1) return `${formatPlainNumber(perMinute, 1)}/min`;
  const perHour = perSecond * 3600;
  return perHour >= 0.1 ? `${formatPlainNumber(perHour, 1)}/h` : '<0.1/h';
}

/** A request rate with the `~` of an estimate (a zero or a "<" text stays plain). */
export function requestRateText(perSecond: number | null | undefined, estimated?: boolean): string {
  return markEstimated(formatRequestRate(perSecond), estimated, perSecond ?? 0);
}

/** A headline value as text, marked when it is estimated from sampled spans. */
export function signalText(signal: SourceSignalValue): string {
  if (signal.value === null) return 'n/a';
  return markEstimated(formatMetricValue(signal.value, signal.unit), signal.estimated, signal.value);
}

/** Where a service's RED numbers come from, as shown in the UI. */
export function redSourceLabel(source: ServiceSourceSummary['redSource']): string | null {
  if (source === 'traces') return 'From traces';
  if (source === 'metrics') return 'From HTTP metrics';
  return null;
}

/** How to get RED for a service that has none. */
export const RED_MISSING_HINT =
  'No request data yet. Send traces from this service, or HTTP server metrics (http.server.request.duration) with OpenTelemetry.';

export function sourceHref(kind: MetricSourceKind, name: string): string {
  return `/dashboard/metrics/${kind === 'host' ? 'hosts' : 'services'}/${encodeURIComponent(name)}`;
}

/** `?source=host:<name>` of the catalog; anything else means every source. */
export function parseCatalogSource(value: string | null | undefined): { kind: MetricSourceKind; name: string } | null {
  const m = /^(host|service):(.+)$/.exec(value ?? '');
  return m ? { kind: m[1] as MetricSourceKind, name: m[2] } : null;
}

/** The metric catalog filtered on one source. */
export function catalogHrefForSource(kind: MetricSourceKind, name: string): string {
  return `/dashboard/metrics/catalog?${new URLSearchParams({ source: `${kind}:${name}` }).toString()}`;
}

// ---------------------------------------------------------------------------
// sorting
// ---------------------------------------------------------------------------

export type HostSortKey = 'status' | 'name' | 'hardware' | 'cpu' | 'memory' | 'disk' | 'network' | 'load' | 'services' | 'lastSeen';
export type ServiceSortKey = 'status' | 'name' | 'requestRate' | 'errorRate' | 'p95' | 'hosts' | 'lastSeen';

/** Worst status first, then name: the order of a list nobody sorted. */
export const DEFAULT_SORT: DataTableSort = { key: 'status', dir: 'desc' };

function signalValue(s: SourceSignalValue | null | undefined): number | null {
  return s && s.value !== null && Number.isFinite(s.value) ? s.value : null;
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name.localeCompare(b.name, 'en', { sensitivity: 'base', numeric: true });
}

function hostValue(h: HostSourceSummary, key: string): number | string | null {
  switch (key) {
    case 'status':
      return SOURCE_STATUS_RANK[h.status] ?? 0;
    case 'name':
      return h.name.toLowerCase();
    case 'hardware':
      return h.hardwareStatus === null ? null : (SOURCE_STATUS_RANK[h.hardwareStatus] ?? 0);
    case 'cpu':
    case 'memory':
    case 'disk':
    case 'network':
    case 'load':
      return signalValue(h[key]);
    case 'services':
      return h.services.length;
    case 'lastSeen':
      return new Date(h.lastSeen).getTime();
    default:
      return null;
  }
}

function serviceValue(s: ServiceSourceSummary, key: string): number | string | null {
  switch (key) {
    case 'status':
      return SOURCE_STATUS_RANK[s.status] ?? 0;
    case 'name':
      return s.name.toLowerCase();
    case 'requestRate':
    case 'errorRate':
    case 'p95':
      return signalValue(s[key]);
    case 'hosts':
      return s.hosts.length;
    case 'lastSeen':
      return new Date(s.lastSeen).getTime();
    default:
      return null;
  }
}

function sortBy<T extends { name: string }>(
  rows: T[],
  sort: DataTableSort | undefined,
  value: (row: T, key: string) => number | string | null,
): T[] {
  const { key, dir } = sort ?? DEFAULT_SORT;
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = value(a, key);
    const vb = value(b, key);
    // Rows without a value always sink to the bottom, whatever the direction.
    if (va === null && vb !== null) return 1;
    if (vb === null && va !== null) return -1;
    if (va !== null && vb !== null && va !== vb) {
      const cmp = typeof va === 'string' && typeof vb === 'string' ? va.localeCompare(vb, 'en', { numeric: true }) : (va as number) - (vb as number);
      if (cmp !== 0) return cmp * sign;
    }
    return byName(a, b);
  });
}

export function sortHosts(rows: HostSourceSummary[], sort?: DataTableSort): HostSourceSummary[] {
  return sortBy(rows, sort, hostValue);
}

export function sortServices(rows: ServiceSourceSummary[], sort?: DataTableSort): ServiceSourceSummary[] {
  return sortBy(rows, sort, serviceValue);
}

// ---------------------------------------------------------------------------
// filtering
// ---------------------------------------------------------------------------

function matches(text: string[], query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return text.some((t) => t.toLowerCase().includes(q));
}

export function filterHostRows(rows: HostSourceSummary[], query: string): HostSourceSummary[] {
  return rows.filter((h) => matches([h.name, h.os ?? '', ...h.services], query));
}

export function filterServiceRows(rows: ServiceSourceSummary[], query: string): ServiceSourceSummary[] {
  return rows.filter((s) => matches([s.name, ...s.hosts], query));
}

// ---------------------------------------------------------------------------
// status tiles
// ---------------------------------------------------------------------------

export type StatusFilter = 'all' | MetricSourceStatus;

const STATUS_FILTERS: readonly StatusFilter[] = ['all', 'ok', 'warning', 'critical', 'stale', 'unknown'];

/** `?status=ok|warning|critical|stale|unknown`; anything else shows every status. */
export function parseStatusFilter(value: string | null | undefined): StatusFilter {
  return STATUS_FILTERS.includes(value as StatusFilter) ? (value as StatusFilter) : 'all';
}

export type StatusCounts = Record<StatusFilter, number>;

export function countStatuses(rows: Array<{ status: MetricSourceStatus }>): StatusCounts {
  const counts: StatusCounts = { all: rows.length, ok: 0, warning: 0, critical: 0, stale: 0, unknown: 0 };
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  return counts;
}

export function filterByStatus<T extends { status: MetricSourceStatus }>(rows: T[], status: StatusFilter): T[] {
  return status === 'all' ? rows : rows.filter((r) => r.status === status);
}

/** Host page opened on the Hardware tab. */
export function hostHardwareHref(name: string): string {
  return `${sourceHref('host', name)}?tab=hardware`;
}

// ---------------------------------------------------------------------------
// links
// ---------------------------------------------------------------------------

const SOURCE_ATTR: Record<MetricSourceKind, string> = { host: 'host.name', service: 'service.name' };
const PREFERRED_METRIC: Record<MetricSourceKind, string> = {
  host: 'system.cpu.utilization.total',
  service: 'http.server.request.duration',
};

/** Explorer URL with the first query filtered on the source (a resource attribute filter). */
export function buildExploreHref(
  kind: MetricSourceKind,
  name: string,
  metricNames: string[],
  projectIds: string[] | null,
  search = '',
): string {
  const base = defaultExplorerQuery();
  const filter: MetricAttrFilter = { scope: 'resource', key: SOURCE_ATTR[kind], op: 'eq', values: [name] };
  const metricName = metricNames.includes(PREFERRED_METRIC[kind]) ? PREFERRED_METRIC[kind] : (metricNames[0] ?? '');
  const query = {
    ...base,
    projectIds: projectIds && projectIds.length > 0 ? projectIds : null,
    queries: [{ ...base.queries[0], metricName, filters: [filter] }],
  };
  const params = writeExplorerQuery(new URLSearchParams(search), query);
  return `/dashboard/metrics/explore?${params.toString()}`;
}
