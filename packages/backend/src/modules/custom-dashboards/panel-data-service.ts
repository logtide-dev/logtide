// ============================================================================
// Panel Data Service
// ============================================================================
//
// Implements the PanelDataSource interface for each panel type. Adding a new
// panel type means adding a new fetcher object here and registering it in
// `dataFetchers`. No other backend file (routes, service, registry) needs to
// change to support a new data source.
//
// Each fetcher delegates to existing services (dashboardService, alertsService,
// reservoir) instead of duplicating query logic.

import { markPartialDay } from '../../utils/date-range.js';
import { startOfUtcDay } from '../../utils/time-buckets.js';
import { readLogBuckets } from '../query/log-buckets.js';
import type {
  PanelConfig,
  PanelType,
  TimeSeriesConfig,
  SingleStatConfig,
  TopNTableConfig,
  LiveLogStreamConfig,
  AlertStatusConfig,
  MetricsPanelConfig,
  TraceLatencyConfig,
  TraceVolumeConfig,
  DetectionEventsConfig,
  MonitorStatusConfig,
  SystemStatusConfig,
  ActivityOverviewConfig,
  ActivityOverviewSeries,
  GeoMapConfig,
  LogTableConfig,
} from '@logtide/shared';
import { dayIndex, type ZonedDays } from '@logtide/shared';
import { planDays } from '../../utils/day-plan.js';
import {
  dayTimes,
  detectionsPerDay,
  logsPerDay,
  spanVolumePerDay,
} from './panel-days.js';
import { resolveMetadataPath, formatMetadataCell, panelTimeRangeToMs, timeSeriesBucketSeconds } from '@logtide/shared';
import type { PanelTimeRange } from '@logtide/shared';
import type { RegisteredPanelType } from './panel-registry.js';
import { dashboardService } from '../dashboard/service.js';
import { alertsService } from '../alerts/service.js';
import { fetchMetricsPanelData } from '../metrics/query/panel.js';
import { monitorService } from '../monitoring/routes.js';
import { SiemDashboardService } from '../siem/dashboard-service.js';
import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import { sql } from 'kysely';
import { parseGeoPlace } from '../log-pipeline/geo-place.js';
import { COUNTRY_CENTROIDS } from './geo-centroids.js';
import { isEstimated } from '../traces/estimated.js';
import {
  GEO_IP_SAMPLE_LIMIT,
  IP_FIELD_PATTERN,
  aggregateIpsToGeo,
  pickIpField,
  type IpGeoLookup,
} from './geo-from-ip.js';

const siemDashboardService = new SiemDashboardService(db);

export interface PanelDataContext {
  organizationId: string;
  userId: string;
  /** Dashboard variable values by name; null or absent = All. */
  variables?: Record<string, string | null>;
  /** IANA zone of the viewer; daily series use its days where the data allows. */
  timeZone?: string;
}

export interface PanelDataSource<TConfig extends PanelConfig, TData> {
  readonly type: PanelType;
  fetchData(config: TConfig, ctx: PanelDataContext): Promise<TData>;
}

// ─── Result types (frontend consumes these directly) ───────────────────────

export interface TimeSeriesPanelData {
  series: Array<{
    time: string;
    total: number;
    debug: number;
    info: number;
    warn: number;
    error: number;
    critical: number;
    partial?: true;
  }>;
  interval: string;
  // Bucket granularity actually used for the window, so the frontend can pick
  // a matching axis label style ('1m' | '5m' | '15m' | '1h' | '1d').
  bucket: string;
  /** Daily buckets only: the zone whose days these are ('UTC' when not the viewer's). */
  dayZone?: string;
}

export interface SingleStatPanelData {
  value: number;
  trend: number; // signed delta vs previous period
  unit: string; // 'count' | 'percent' | 'rate'
  metric: SingleStatConfig['metric'];
}

export interface TopNTableData {
  rows: Array<{ key: string; count: number; percentage: number; lastSeen?: string }>;
  total: number;
}

export interface GeoMapData {
  points: Array<{
    lat: number;
    lon: number;
    count: number;
    label: string;
    countryCode?: string;
  }>;
  total: number; // sum of counts of ALL aggregated values, dropped included
  droppedCount: number; // distinct values dropped (invalid parse / unknown country)
  /**
   * Where the locations come from: the GeoIP pipeline fields, the client IPs
   * located at read time, or nothing usable ('none').
   */
  source?: 'geo_fields' | 'ip' | 'none';
  /** The metadata key the IPs were read from (source 'ip'). */
  ipField?: string;
  /** More distinct IPs than GEO_IP_SAMPLE_LIMIT: only the most frequent were located. */
  ipLimitReached?: boolean;
  /** The GeoLite2 database is not loaded on this server. */
  geoipUnavailable?: boolean;
}

export interface LiveLogStreamSnapshot {
  logs: Array<{
    time: string;
    service: string;
    level: string;
    message: string;
    projectId: string;
    traceId?: string;
  }>;
}

export interface LogTableRow {
  id: string;
  projectId: string;
  time: string; // ISO
  level: string;
  service: string;
  message: string;
  cells: (string | null)[]; // aligned index-by-index with config.columns
}

export interface LogTableSnapshot {
  logs: LogTableRow[];
}

export interface AlertStatusData {
  rules: Array<{
    id: string;
    name: string;
    enabled: boolean;
    lastTriggeredAt: string | null;
    triggerCount24h: number;
  }>;
  recentHistory: Array<{
    id: string;
    ruleName: string;
    triggeredAt: string;
    logCount: number;
  }>;
}

export interface TraceLatencyData {
  series: Array<{
    time: string;
    p50: number | null;
    p95: number | null;
    p99: number | null;
    spanCount: number;
    errorRate: number;
  }>;
  serviceName: string | null;
  /** Whether the counts and rates include sampled spans. */
  estimated: boolean;
}

export interface TraceVolumePanelData {
  series: Array<{
    time: string;
    total: number;
    errors: number;
  }>;
  /** Whether the counts include sampled spans. */
  estimated: boolean;
  serviceName: string | null;
  timeRange: string;
  bucket: 'hour' | 'day';
  dayZone?: string;
}

export interface ActivityOverviewPanelData {
  series: Array<{
    time: string;
    logs: number;
    log_errors: number;
    spans: number;
    span_errors: number;
    detections: number;
    alerts: number;
  }>;
  timeRange: string;
  bucket: 'hour' | 'day';
  dayZone?: string;
  enabled: ActivityOverviewSeries[];
}

export interface DetectionEventsData {
  series: Array<{ time: string; count: number }>;
  totalDetections: number;
  bySeverity: Array<{ severity: string; count: number }>;
  dayZone?: string;
}

export interface MonitorStatusEntry {
  id: string;
  name: string;
  type: string;
  status: string | null;
  enabled: boolean;
  lastCheckedAt: string | null;
  responseTimeMs: number | null;
  consecutiveFailures: number;
  severity: string;
}

export interface MonitorStatusData {
  monitors: MonitorStatusEntry[];
  totalUp: number;
  totalDown: number;
  totalUnknown: number;
}

export interface SystemStatusData {
  overallStatus: 'operational' | 'degraded' | 'outage' | 'no_monitors';
  totalMonitors: number;
  upCount: number;
  downCount: number;
  unknownCount: number;
}

// ─── Fetchers ──────────────────────────────────────────────────────────────

// Bucket granularity per window (#305): small windows need sub-hour buckets
// to draw a useful line, hourly stays readable up to two weeks (14d = 336
// points), and only the 30d window drops to daily buckets.
type TimeSeriesBucket = '1m' | '5m' | '15m' | '1h' | '1d';

const TIME_SERIES_BUCKET_MS: Record<TimeSeriesBucket, number> = {
  '1m': 60 * 1000,
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '1d': 24 * 60 * 60 * 1000,
};

const TIME_SERIES_BUCKET_BY_SECONDS: Record<number, TimeSeriesBucket> = {
  60: '1m',
  300: '5m',
  900: '15m',
  3600: '1h',
  86400: '1d',
};

function timeSeriesBucketFor(windowMs: number): TimeSeriesBucket {
  return TIME_SERIES_BUCKET_BY_SECONDS[timeSeriesBucketSeconds(windowMs)];
}

// Bucket timestamps stepping by stepMs, epoch-floor aligned (the same rule
// time_bucket / toStartOf* / $dateTrunc use in UTC). The start is CEILED to
// the first boundary at or after `from`, so the series never begins with a
// bucket the window only partially covers (it would always render short).
function buildBucketTimesForStep(from: Date, to: Date, stepMs: number): string[] {
  const out: string[] = [];
  for (let t = Math.ceil(from.getTime() / stepMs) * stepMs; t <= to.getTime(); t += stepMs) {
    out.push(new Date(t).toISOString());
  }
  return out;
}

const timeSeriesFetcher: PanelDataSource<TimeSeriesConfig, TimeSeriesPanelData> = {
  type: 'time_series',
  async fetchData(config, ctx) {
    const windowMs = panelTimeRangeToMs(config.interval);
    const bucket = timeSeriesBucketFor(windowMs);

    const projectIds = config.projectId
      ? [config.projectId]
      : await resolveProjectIdsForOrg(ctx.organizationId);
    if (projectIds.length === 0) {
      return { series: [], interval: config.interval, bucket };
    }

    const now = new Date();
    const from = new Date(now.getTime() - windowMs);

    const days = bucket === '1d' ? planDays(from, now, ctx.timeZone, 'logs') : null;
    const dayZone = bucket === '1d' ? (days?.zone ?? 'UTC') : undefined;
    // Daily series start with the day holding `from`, counted from `from` on.
    const bucketTimes = days
      ? dayTimes(days)
      : buildBucketTimesForStep(bucket === '1d' ? startOfUtcDay(from) : from, now, TIME_SERIES_BUCKET_MS[bucket]);
    const index = new Map<string, number>();
    bucketTimes.forEach((t, i) => index.set(t, i));
    const series: TimeSeriesPanelData['series'] = bucketTimes.map((time) => ({
      time,
      total: 0,
      debug: 0,
      info: 0,
      warn: 0,
      error: 0,
      critical: 0,
    }));

    // Levels outside the config stay zero (the chart only draws configured
    // levels, but the payload shape stays stable) and total counts only the
    // configured ones, matching the pre-#305 behavior.
    const allowed = new Set<string>(config.levels);
    const add = (key: string, level: string, count: number) => {
      const i = index.get(key);
      if (i === undefined || count <= 0 || !allowed.has(level)) return;
      const point = series[i];
      switch (level) {
        case 'debug': point.debug += count; break;
        case 'info': point.info += count; break;
        case 'warn': point.warn += count; break;
        case 'error': point.error += count; break;
        case 'critical': point.critical += count; break;
        default: return;
      }
      point.total += count;
    };

    const isTimescale = reservoir.getEngineType() === 'timescale';

    if (days) {
      await logsPerDay(days, from, now, projectIds, config.service ?? undefined, (day, level, count) =>
        add(bucketTimes[day], level, count),
      ).catch(() => void 0);
    } else if (isTimescale && (bucket === '1h' || bucket === '1d')) {
      // Cagg fast path with live tail backfill, same strategy (and caveats) as
      // the activity_overview fetcher: the cagg lags real time, so read it only
      // up to a bucket-aligned cutoff and take the recent tail from raw logs.
      const caggBucket = bucket === '1h' ? ('hour' as const) : ('day' as const);
      const caggTable = bucket === '1h' ? ('logs_hourly_stats' as const) : ('logs_daily_stats' as const);
      const { caggCutoff, tailEnd } = computeCaggBackfillWindow(now, caggBucket);
      const trunc = bucket === '1h'
        ? sql<Date>`date_trunc('hour', time)`
        : sql<Date>`date_trunc('day', time)`;

      const rawRows = (fromD: Date, toD: Date) => {
        let q = db
          .selectFrom('logs')
          .select([trunc.as('bucket'), 'level', sql<string>`COUNT(*)`.as('count')])
          .where('project_id', 'in', projectIds)
          .where('time', '>=', fromD)
          .where('time', '<', toD);
        if (config.service) q = q.where('service', '=', config.service);
        return q
          .groupBy([trunc, 'level'])
          .execute()
          .catch(() => [] as Array<{ bucket: unknown; level: string; count: string }>);
      };

      // The daily aggregate has whole days only: the one holding `from` is read
      // from the minute volume below.
      const wholeFrom = bucket === '1d' ? firstWholeUtcDay(from) : from;

      let caggQuery = db
        .selectFrom(caggTable)
        .select(['bucket', 'level', sql<string>`SUM(log_count)`.as('count')])
        .where('project_id', 'in', projectIds)
        .where('bucket', '>=', wholeFrom)
        .where('bucket', '<', caggCutoff)
        .groupBy(['bucket', 'level']);
      if (config.service) caggQuery = caggQuery.where('service', '=', config.service);
      const caggRows = await caggQuery
        .execute()
        .catch(() => [] as Array<{ bucket: unknown; level: string; count: string }>);

      // Raw fallback when the cagg is still empty (fresh install).
      const olderRows = caggRows.length > 0 ? caggRows : await rawRows(wholeFrom, caggCutoff);
      const tailRows = await rawRows(caggCutoff, tailEnd);

      for (const r of [...olderRows, ...tailRows]) {
        add(new Date(r.bucket as unknown as string).toISOString(), r.level, Number(r.count ?? 0));
      }
      if (wholeFrom > from) {
        await addPartialLogDay(projectIds, config.service ?? undefined, from, wholeFrom, add).catch(() => void 0);
      }
    } else {
      // Minute buckets have no cagg, and ClickHouse / MongoDB have no caggs at
      // all: aggregate over raw storage through the reservoir abstraction.
      const aggResult = await reservoir
        .aggregate({
          projectId: projectIds,
          from,
          to: now,
          interval: bucket,
          service: config.service ?? undefined,
        })
        .catch(() => ({
          timeseries: [] as Array<{ bucket: Date; byLevel?: Record<string, number> }>,
          total: 0,
        }));

      for (const b of aggResult.timeseries) {
        const key = (b.bucket instanceof Date ? b.bucket : new Date(b.bucket)).toISOString();
        if (!b.byLevel) continue;
        for (const [level, count] of Object.entries(b.byLevel) as Array<[string, number]>) {
          add(key, level, count);
        }
      }
    }

    return {
      series: bucket === '1d' ? markPartial(series, from, days) : series,
      interval: config.interval,
      bucket,
      ...(dayZone ? { dayZone } : {}),
    };
  },
};

const singleStatFetcher: PanelDataSource<SingleStatConfig, SingleStatPanelData> = {
  type: 'single_stat',
  async fetchData(config, ctx) {
    const stats = await dashboardService.getStats(
      ctx.organizationId,
      config.projectId ?? undefined
    );

    switch (config.metric) {
      case 'total_logs':
        return {
          value: stats.totalLogsToday.value,
          trend: stats.totalLogsToday.trend,
          ...(stats.totalLogsToday.accuracy ? { accuracy: stats.totalLogsToday.accuracy } : {}),
          unit: 'count',
          metric: 'total_logs',
        };
      case 'error_rate':
        return {
          value: stats.errorRate.value,
          trend: stats.errorRate.trend,
          ...(stats.errorRate.accuracy ? { accuracy: stats.errorRate.accuracy } : {}),
          unit: 'percent',
          metric: 'error_rate',
        };
      case 'active_services':
        return {
          value: stats.activeServices.value,
          trend: stats.activeServices.trend,
          unit: 'count',
          metric: 'active_services',
        };
      case 'throughput':
        return {
          value: stats.avgThroughput.value,
          trend: stats.avgThroughput.trend,
          ...(stats.avgThroughput.accuracy ? { accuracy: stats.avgThroughput.accuracy } : {}),
          unit: 'rate',
          metric: 'throughput',
        };
    }
  },
};

// Matches the Zod regex in panel-registry.ts. Defense in depth: the metadata
// field name is interpolated into SQL by the reservoir translators, so revalidate
// here in case a fetcher call arrives from a path that did not go through Zod.
const TOP_N_METADATA_FIELD = /^[a-zA-Z_][a-zA-Z0-9_.]{0,63}$/;

const topNTableFetcher: PanelDataSource<TopNTableConfig, TopNTableData> = {
  type: 'top_n_table',
  async fetchData(config, ctx) {
    // The classic getTopServices fast path reads the daily continuous
    // aggregate, but it hardcodes a 7-day window and has no per-value max
    // event time. Use it only when the config asks for exactly that shape;
    // every other service-dimension request goes through the same windowed
    // reservoir path the other dimensions use (#305).
    if (config.dimension === 'service' && config.interval === '7d' && config.showLastSeen !== true) {
      const services = await dashboardService.getTopServices(
        ctx.organizationId,
        config.limit,
        config.projectId ?? undefined
      );
      const total = services.reduce((sum, s) => sum + s.count, 0);
      return {
        rows: services.map((s) => ({
          key: s.name,
          count: s.count,
          percentage: s.percentage,
        })),
        total,
      };
    }

    const projectIds = config.projectId
      ? [config.projectId]
      : await resolveProjectIdsForOrg(ctx.organizationId);

    if (projectIds.length === 0) {
      return { rows: [], total: 0 };
    }

    const now = new Date();
    const intervalMs = panelTimeRangeToMs(config.interval);
    const from = new Date(now.getTime() - intervalMs);

    if (config.dimension === 'service') {
      // RULING (#299, unchanged): levels/service filters stay metadata-dim
      // only; the service dimension ranks all logs in the window.
      const [top, totalResult] = await Promise.all([
        reservoir.topValues({
          field: 'service',
          projectId: projectIds,
          from,
          to: now,
          limit: config.limit,
          includeLastSeen: config.showLastSeen === true,
        }),
        // True total of all logs in the window, so percentages are a share of
        // the whole (same rule as the metadata/error_message dimensions).
        reservoir.count({ projectId: projectIds, from, to: now }),
      ]);
      const total = totalResult.count;
      return {
        rows: top.values.map((v: { value: string; count: number; lastSeen?: string }) => ({
          key: v.value,
          count: v.count,
          percentage: total > 0 ? Math.round((v.count / total) * 100) : 0,
          ...(v.lastSeen !== undefined ? { lastSeen: v.lastSeen } : {}),
        })),
        total,
      };
    }

    if (config.dimension === 'metadata') {
      // Rank a flat metadata key (GeoIP `geo_place`, `http_host`, ...) with the
      // panel's own level/service filters.
      const field = config.metadataField ?? '';
      if (!TOP_N_METADATA_FIELD.test(field)) {
        throw new Error(`Invalid top-n metadata field: ${field}`);
      }

      const levels = config.levels && config.levels.length > 0 ? config.levels : undefined;
      const service = config.service ?? undefined;

      const [metaTop, metaTotalResult] = await Promise.all([
        reservoir.topValues({
          field: `metadata.${field}`,
          projectId: projectIds,
          from,
          to: now,
          level: levels,
          service,
          limit: config.limit,
          includeLastSeen: config.showLastSeen === true,
        }),
        // True total of all matching logs in the window, so percentages are a
        // share of the whole, not of just the top-N rows that fit the limit.
        reservoir.count({
          projectId: projectIds,
          from,
          to: now,
          level: levels,
          service,
        }),
      ]);

      const metaTotal = metaTotalResult.count;

      return {
        rows: metaTop.values.map((v: { value: string; count: number; lastSeen?: string }) => ({
          key: v.value,
          count: v.count,
          percentage: metaTotal > 0 ? Math.round((v.count / metaTotal) * 100) : 0,
          ...(v.lastSeen !== undefined ? { lastSeen: v.lastSeen } : {}),
        })),
        total: metaTotal,
      };
    }

    // 'error_message': aggregate the most frequent error messages in the
    // selected time range. We use reservoir.topValues on the `message` field
    // restricted to error/critical levels.
    const [top, totalResult] = await Promise.all([
      reservoir.topValues({
        field: 'message',
        projectId: projectIds,
        from,
        to: now,
        level: ['error', 'critical'],
        limit: config.limit,
        includeLastSeen: config.showLastSeen === true,
      }),
      // True total of all error/critical logs in the window, so percentages are a
      // share of the whole, not of just the top-N rows that fit the limit.
      reservoir.count({
        projectId: projectIds,
        from,
        to: now,
        level: ['error', 'critical'],
      }),
    ]);

    const total = totalResult.count;

    return {
      rows: top.values.map((v: { value: string; count: number; lastSeen?: string }) => ({
        key: v.value,
        count: v.count,
        percentage: total > 0 ? Math.round((v.count / total) * 100) : 0,
        ...(v.lastSeen !== undefined ? { lastSeen: v.lastSeen } : {}),
      })),
      total,
    };
  },
};

// Matches the Zod regex in panel-registry.ts. Defense in depth: this fetcher
// builds a metadata field name from config, and the field name is interpolated
// into SQL by the reservoir translators. Zod already rejected bad prefixes at
// the API boundary; revalidate here so a fetcher call from any other path can
// never reach the translators with a hostile prefix.
const FIELD_PREFIX_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/;

// Lazy import, like the pipeline GeoIP step: the database may be missing.
async function loadIpGeoLookup(): Promise<IpGeoLookup | null> {
  try {
    const { geoLite2Service } = await import('../siem/geolite2-service.js');
    if (!geoLite2Service.isReady()) return null;
    return (ip) => geoLite2Service.lookup(ip);
  } catch {
    return null;
  }
}

const geoMapFetcher: PanelDataSource<GeoMapConfig, GeoMapData> = {
  type: 'geo_map',
  async fetchData(config, ctx) {
    if (!FIELD_PREFIX_PATTERN.test(config.fieldPrefix)) {
      throw new Error(`Invalid geo map field prefix: ${config.fieldPrefix}`);
    }
    if (config.ipField && !IP_FIELD_PATTERN.test(config.ipField)) {
      throw new Error(`Invalid geo map IP field: ${config.ipField}`);
    }

    const projectIds = config.projectId
      ? [config.projectId]
      : await resolveProjectIdsForOrg(ctx.organizationId);

    if (projectIds.length === 0) {
      return { points: [], total: 0, droppedCount: 0 };
    }

    const now = new Date();
    const from = new Date(now.getTime() - panelTimeRangeToMs(config.interval));
    const filters = {
      projectId: projectIds,
      from,
      to: now,
      level: config.levels.length > 0 ? config.levels : undefined,
      service: config.service ?? undefined,
      hostname: config.hostname ?? undefined,
    };

    // An explicit IP field means "locate the IPs"; otherwise the GeoIP
    // pipeline fields come first and the IPs are the fallback.
    if (!config.ipField) {
      const fromFields = await geoFromPipelineFields(config, filters);
      if (fromFields.total > 0) return { ...fromFields, source: 'geo_fields' };
    }

    const ipField =
      config.ipField ??
      pickIpField(
        (await reservoir.discoverMetadataKeys({ projectId: projectIds, from, to: now })).map((k) => k.key),
      );
    if (!ipField) return { points: [], total: 0, droppedCount: 0, source: 'none' };

    const lookup = await loadIpGeoLookup();
    if (!lookup) {
      return { points: [], total: 0, droppedCount: 0, source: 'ip', ipField, geoipUnavailable: true };
    }

    const ips = await reservoir.topValues({
      ...filters,
      field: `metadata.${ipField}`,
      limit: GEO_IP_SAMPLE_LIMIT,
    });
    return {
      ...aggregateIpsToGeo(ips.values, config.mode, config.limit, lookup),
      source: 'ip',
      ipField,
      ipLimitReached: ips.values.length >= GEO_IP_SAMPLE_LIMIT,
    };
  },
};

async function geoFromPipelineFields(
  config: GeoMapConfig,
  filters: {
    projectId: string[];
    from: Date;
    to: Date;
    level?: GeoMapConfig['levels'];
    service?: string;
    hostname?: string;
  },
): Promise<Pick<GeoMapData, 'points' | 'total' | 'droppedCount'>> {
  const suffix = config.mode === 'country' ? '_country_code' : '_place';
  const result = await reservoir.topValues({
    ...filters,
    field: `metadata.${config.fieldPrefix}${suffix}`,
    // Country mode: fetch every country (the table has 235 entries).
    // Points mode: the configured top-N.
    limit: config.mode === 'country' ? 300 : config.limit,
  });

  const points: GeoMapData['points'] = [];
  let total = 0;
  let droppedCount = 0;

  for (const { value, count } of result.values) {
    total += count;

    if (config.mode === 'country') {
      const centroid = COUNTRY_CENTROIDS[value.toUpperCase()];
      if (!centroid) {
        droppedCount++;
        continue;
      }
      points.push({
        lat: centroid.lat,
        lon: centroid.lon,
        count,
        label: centroid.name,
        countryCode: value.toUpperCase(),
      });
    } else {
      // geo_place values are untrusted client-written metadata; parseGeoPlace
      // validates bounds and drops garbage.
      const parsed = parseGeoPlace(value);
      if (!parsed) {
        droppedCount++;
        continue;
      }
      points.push({ lat: parsed.lat, lon: parsed.lon, count, label: parsed.label });
    }
  }

  return { points, total, droppedCount };
}

const liveLogStreamFetcher: PanelDataSource<
  LiveLogStreamConfig,
  LiveLogStreamSnapshot
> = {
  type: 'live_log_stream',
  async fetchData(config, ctx) {
    // Snapshot fetch - the panel polls this endpoint every few seconds.
    // True SSE streaming is provided separately by the frontend if needed.
    const projectIds = config.projectId
      ? [config.projectId]
      : await resolveProjectIdsForOrg(ctx.organizationId);

    if (projectIds.length === 0) {
      return { logs: [] };
    }

    const now = new Date();
    const fiveMinAgo = new Date(now.getTime() - 5 * 60 * 1000);

    const result = await reservoir.query({
      projectId: projectIds,
      level: config.levels,
      service: config.service ?? undefined,
      from: fiveMinAgo,
      to: now,
      limit: config.maxRows,
      sortOrder: 'desc',
    });

    return {
      logs: result.logs.map(
        (l: {
          time: Date;
          service: string;
          level: string;
          message: string;
          projectId: string;
          traceId?: string;
        }) => ({
          time: l.time.toISOString(),
          service: l.service,
          level: l.level,
          message: l.message,
          projectId: l.projectId || '',
          traceId: l.traceId,
        })
      ),
    };
  },
};

const logTableFetcher: PanelDataSource<LogTableConfig, LogTableSnapshot> = {
  type: 'log_table',
  async fetchData(config, ctx) {
    // Live mode streams over the per-project WebSocket; the batch endpoint
    // still gets called for the panel, so answer cheaply and let the
    // frontend ignore snapshot data entirely.
    if (config.mode === 'live') {
      return { logs: [] };
    }

    const projectIds = config.projectId
      ? [config.projectId]
      : await resolveProjectIdsForOrg(ctx.organizationId);

    if (projectIds.length === 0) {
      return { logs: [] };
    }

    const now = new Date();
    const from = new Date(now.getTime() - panelTimeRangeToMs(config.timeRange));

    const result = await reservoir.query({
      projectId: projectIds,
      level: config.levels.length > 0 ? config.levels : undefined,
      service: config.service ?? undefined,
      from,
      to: now,
      limit: config.maxRows,
      sortOrder: 'desc',
    });

    return {
      logs: result.logs.map(
        (l: {
          id?: string;
          time: Date;
          service: string;
          level: string;
          message: string;
          projectId: string;
          metadata?: Record<string, unknown>;
        }) => ({
          id: l.id ?? '',
          projectId: l.projectId || '',
          time: l.time.toISOString(),
          level: l.level,
          service: l.service,
          message: l.message,
          // Columns are resolved in memory against the row's metadata; they
          // never touch SQL, so arbitrary user paths are safe here.
          cells: config.columns.map((col) =>
            formatMetadataCell(resolveMetadataPath(l.metadata, col))
          ),
        })
      ),
    };
  },
};

const alertStatusFetcher: PanelDataSource<AlertStatusConfig, AlertStatusData> = {
  type: 'alert_status',
  async fetchData(config, ctx) {
    // null means "all projects": pass undefined so project-scoped rules are
    // included (a literal null would return only org-level rules).
    const rules = await alertsService.getAlertRules(ctx.organizationId, {
      projectId: config.projectId ?? undefined,
      enabledOnly: false,
    });

    const filtered = config.ruleIds.length > 0
      ? rules.filter((r) => config.ruleIds.includes(r.id))
      : rules;

    const history = config.showHistory
      ? await alertsService.getAlertHistory(ctx.organizationId, {
          projectId: config.projectId ?? undefined,
          limit: config.limit,
        })
      : { history: [] as Array<{ id: string; ruleId: string; ruleName: string; triggeredAt: Date; logCount: number }> };

    // Build per-rule trigger counts from the history snapshot
    const triggerCounts = new Map<string, number>();
    const lastTriggered = new Map<string, Date>();
    for (const h of history.history) {
      triggerCounts.set(h.ruleId, (triggerCounts.get(h.ruleId) ?? 0) + 1);
      const existing = lastTriggered.get(h.ruleId);
      const triggeredAt = h.triggeredAt instanceof Date ? h.triggeredAt : new Date(h.triggeredAt);
      if (!existing || triggeredAt > existing) {
        lastTriggered.set(h.ruleId, triggeredAt);
      }
    }

    return {
      rules: filtered.slice(0, config.limit).map((r) => ({
        id: r.id,
        name: r.name,
        enabled: r.enabled,
        lastTriggeredAt: lastTriggered.get(r.id)?.toISOString() ?? null,
        triggerCount24h: triggerCounts.get(r.id) ?? 0,
      })),
      recentHistory: history.history.slice(0, config.limit).map((h) => ({
        id: h.id,
        ruleName: h.ruleName,
        triggeredAt: (h.triggeredAt instanceof Date
          ? h.triggeredAt
          : new Date(h.triggeredAt)
        ).toISOString(),
        logCount: h.logCount,
      })),
    };
  },
};

const traceLatencyFetcher: PanelDataSource<TraceLatencyConfig, TraceLatencyData> = {
  type: 'trace_latency',
  async fetchData(config, ctx) {
    const projectIds = config.projectId
      ? [config.projectId]
      : await resolveProjectIdsForOrg(ctx.organizationId);

    if (projectIds.length === 0) {
      return { series: [], serviceName: config.serviceName, estimated: false };
    }

    const now = new Date();
    const rangeMs = panelTimeRangeToMs(config.timeRange);
    const from = new Date(now.getTime() - rangeMs);
    const bucket: 'hour' | 'day' = rangeMs <= 48 * 60 * 60 * 1000 ? 'hour' : 'day';

    // Multi-engine: true window percentiles from raw spans on every storage
    // engine (Timescale percentile_cont / ClickHouse quantile / Mongo $percentile).
    const rows = await reservoir.getSpanTimeseries({
      projectIds,
      from,
      to: now,
      bucket,
      serviceName: config.serviceName ?? undefined,
    });

    return {
      serviceName: config.serviceName,
      estimated: rows.some(isEstimated),
      // Percentiles of a day cannot be built from hours: UTC days for everyone.
      ...(bucket === 'day' ? { dayZone: 'UTC' } : {}),
      series: markDays(bucket, rows.map((r) => ({
        time: r.time.toISOString(),
        p50: r.p50,
        p95: r.p95,
        p99: r.p99,
        // Sums of sample weights can be fractions.
        spanCount: Math.round(r.spanCount),
        errorRate: r.spanCount > 0 ? r.errorCount / r.spanCount : 0,
      })), from),
    };
  },
};

const traceVolumeFetcher: PanelDataSource<TraceVolumeConfig, TraceVolumePanelData> = {
  type: 'trace_volume',
  async fetchData(config, ctx) {
    const projectIds = config.projectId
      ? [config.projectId]
      : await resolveProjectIdsForOrg(ctx.organizationId);

    const bucket: 'hour' | 'day' =
      panelTimeRangeToMs(config.timeRange) <= 48 * 60 * 60 * 1000 ? 'hour' : 'day';

    if (projectIds.length === 0) {
      return {
        series: [],
        estimated: false,
        serviceName: config.serviceName,
        timeRange: config.timeRange,
        bucket,
      };
    }

    const now = new Date();
    const from = new Date(now.getTime() - panelTimeRangeToMs(config.timeRange));

    const days = bucket === 'day' ? planDays(from, now, ctx.timeZone, 'hourly') : null;
    const dayZone = bucket === 'day' ? (days?.zone ?? 'UTC') : undefined;
    if (days) {
      const volume = await spanVolumePerDay(days, from, now, projectIds, config.serviceName ?? undefined);
      return {
        series: markPartial(
          dayTimes(days)
            .map((time, i) => ({ time, total: Math.round(volume[i].total), errors: Math.round(volume[i].errors) }))
            .filter((_, i) => volume[i].rows > 0),
          from,
          days,
        ),
        estimated: volume.some((v) => v.estimated),
        serviceName: config.serviceName,
        timeRange: config.timeRange,
        bucket,
        dayZone,
      };
    }

    // Multi-engine span volume straight from raw spans via the reservoir
    // abstraction (works on Timescale, ClickHouse and MongoDB alike).
    const rows = await reservoir.getSpanTimeseries({
      projectIds,
      from,
      to: now,
      bucket,
      serviceName: config.serviceName ?? undefined,
    });

    return {
      series: markDays(bucket, rows.map((r) => ({
        time: r.time.toISOString(),
        total: Math.round(r.spanCount),
        errors: Math.round(r.errorCount),
      })), from),
      estimated: rows.some(isEstimated),
      serviceName: config.serviceName,
      timeRange: config.timeRange,
      bucket,
      ...(dayZone ? { dayZone } : {}),
    };
  },
};

const activityOverviewFetcher: PanelDataSource<
  ActivityOverviewConfig,
  ActivityOverviewPanelData
> = {
  type: 'activity_overview',
  async fetchData(config, ctx) {
    const bucket: 'hour' | 'day' =
      panelTimeRangeToMs(config.timeRange) <= 48 * 60 * 60 * 1000 ? 'hour' : 'day';
    const enabled = new Set(config.series);

    const projectIds = config.projectId
      ? [config.projectId]
      : await resolveProjectIdsForOrg(ctx.organizationId);

    const now = new Date();
    const from = new Date(now.getTime() - panelTimeRangeToMs(config.timeRange));

    // Spans and detections come in whole hours; logs and alerts can be cut finer.
    const hourly = ['spans', 'span_errors', 'detections'].some((s) => enabled.has(s as ActivityOverviewSeries));
    const days = bucket === 'day' ? planDays(from, now, ctx.timeZone, hourly ? 'hourly' : 'logs') : null;
    if (days) {
      return {
        series: markPartial(await activityPerDay(days, from, now, config, ctx, projectIds), from, days),
        timeRange: config.timeRange,
        bucket,
        dayZone: days.zone,
        enabled: config.series,
      };
    }

    // Build the ordered list of bucket timestamps we expect in the window,
    // truncated to bucket boundary (same rule Postgres date_trunc would use).
    const bucketTimes = buildBucketTimes(from, now, bucket);
    const index = new Map<string, number>();
    bucketTimes.forEach((t, i) => index.set(t, i));

    const series = bucketTimes.map((time) => ({
      time,
      logs: 0,
      log_errors: 0,
      spans: 0,
      span_errors: 0,
      detections: 0,
      alerts: 0,
    }));

    const isTimescale = reservoir.getEngineType() === 'timescale';
    const needsLogs = enabled.has('logs') || enabled.has('log_errors');
    const needsSpans = enabled.has('spans') || enabled.has('span_errors');

    // Continuous aggregates lag real time: their refresh policy has
    // `end_offset = 1 bucket` and only runs every bucket, so the most recent 1-2
    // buckets are never materialized while the raw tables are already live. Reading
    // the cagg for the whole window therefore leaves the chart's latest buckets stuck
    // at zero even though logs are still arriving (#274). Strategy: read the cagg only
    // up to `caggCutoff` and backfill the recent tail [caggCutoff, now] from the raw
    // tables. The cutoff is bucket-aligned and set two buckets back from the current
    // one, comfortably past the cagg's materialization edge, so the two reads are
    // disjoint (no double counting). Alerts have no cagg so they always hit raw.
    const { caggCutoff, tailEnd } = computeCaggBackfillWindow(now, bucket);
    // The daily aggregates have whole days only: the day holding `from` is read
    // from the rows themselves.
    const wholeFrom = bucket === 'day' ? firstWholeUtcDay(from) : from;
    const logsRawTrunc =
      bucket === 'hour'
        ? sql<Date>`date_trunc('hour', time)`
        : sql<Date>`date_trunc('day', time)`;
    const spansRawTrunc =
      bucket === 'hour'
        ? sql<Date>`date_trunc('hour', start_time)`
        : sql<Date>`date_trunc('day', start_time)`;
    const detectionsRawTrunc =
      bucket === 'hour'
        ? sql<Date>`date_trunc('hour', time)`
        : sql<Date>`date_trunc('day', time)`;
    const alertsTrunc =
      bucket === 'hour'
        ? sql<Date>`date_trunc('hour', ah.triggered_at)`
        : sql<Date>`date_trunc('day', ah.triggered_at)`;

    const tasks: Array<Promise<void>> = [];

    if (needsLogs && projectIds.length > 0) {
      if (isTimescale) {
        const logsTable = bucket === 'hour' ? 'logs_hourly_stats' : 'logs_daily_stats';
        // Raw log counts grouped by bucket over a half-open [fromD, toD) window.
        const rawLogs = (fromD: Date, toD: Date) =>
          db
            .selectFrom('logs')
            .select([
              logsRawTrunc.as('bucket'),
              'level',
              sql<string>`COUNT(*)`.as('count'),
            ])
            .where('project_id', 'in', projectIds)
            .where('time', '>=', fromD)
            .where('time', '<', toD)
            .groupBy([logsRawTrunc, 'level'])
            .execute()
            .catch(() => [] as Array<{ bucket: unknown; level: string; count: string }>);
        tasks.push(
          (async () => {
            const caggRows = await db
              .selectFrom(logsTable)
              .select([
                'bucket',
                'level',
                sql<string>`SUM(log_count)`.as('count'),
              ])
              .where('project_id', 'in', projectIds)
              .where('bucket', '>=', wholeFrom)
              .where('bucket', '<', caggCutoff)
              .groupBy(['bucket', 'level'])
              .execute()
              .catch(() => [] as Array<{ bucket: unknown; level: string; count: string }>);

            // Older part from the cagg (raw fallback when the cagg is still empty,
            // e.g. a fresh install) plus the recent tail always read live from raw.
            const olderRows = caggRows.length > 0 ? caggRows : await rawLogs(wholeFrom, caggCutoff);
            const tailRows = await rawLogs(caggCutoff, tailEnd);
            if (wholeFrom > from) {
              await addPartialLogDay(projectIds, undefined, from, wholeFrom, (day, level, count) => {
                const i = index.get(day);
                if (i === undefined) return;
                series[i].logs += count;
                if (level === 'error' || level === 'critical') series[i].log_errors += count;
              }).catch(() => void 0);
            }

            for (const r of [...olderRows, ...tailRows]) {
              const key = new Date(r.bucket as unknown as string).toISOString();
              const i = index.get(key);
              if (i === undefined) continue;
              const n = Number(r.count ?? 0);
              series[i].logs += n;
              if (r.level === 'error' || r.level === 'critical') {
                series[i].log_errors += n;
              }
            }
          })(),
        );
      } else {
        // ClickHouse / MongoDB: continuous aggregates are TimescaleDB-only,
        // so go through the reservoir aggregate API (same pattern used by
        // baseline-calculator). Bucket boundaries from toStartOfHour/$dateTrunc
        // align with buildBucketTimes (UTC), so keys collide cleanly.
        tasks.push(
          (async () => {
            const aggResult = await reservoir
              .aggregate({
                projectId: projectIds,
                from,
                to: now,
                interval: bucket === 'hour' ? '1h' : '1d',
              })
              .catch(() => ({ timeseries: [] as Array<{ bucket: Date; total: number; byLevel?: Record<string, number> }>, total: 0 }));

            for (const b of aggResult.timeseries) {
              const key = (b.bucket instanceof Date ? b.bucket : new Date(b.bucket)).toISOString();
              const i = index.get(key);
              if (i === undefined) continue;
              series[i].logs += b.total;
              if (b.byLevel) {
                series[i].log_errors += (b.byLevel.error ?? 0) + (b.byLevel.critical ?? 0);
              }
            }
          })(),
        );
      }
    }

    if (needsSpans && !isTimescale && projectIds.length > 0) {
      // ClickHouse / MongoDB: span count and errors per bucket from the
      // reservoir span timeseries (the hourly span totals where the engine
      // keeps them). Calendar buckets align with buildBucketTimes (UTC).
      tasks.push(
        (async () => {
          const rows = await reservoir
            .getSpanTimeseries({ projectIds, from, to: now, bucket })
            .catch(() => [] as Awaited<ReturnType<typeof reservoir.getSpanTimeseries>>);
          for (const r of rows) {
            const i = index.get(r.time.toISOString());
            if (i === undefined) continue;
            // Sums of sample weights: whole spans on the chart.
            series[i].spans += Math.round(r.spanCount);
            series[i].span_errors += Math.round(r.errorCount);
          }
        })(),
      );
    }

    if (needsSpans && isTimescale && projectIds.length > 0) {
      const spansTable = bucket === 'hour' ? 'spans_hourly_stats' : 'spans_daily_stats';
      // Raw span counts grouped by bucket over a half-open [fromD, toD) window.
      const rawSpans = (fromD: Date, toD: Date) =>
        db
          .selectFrom('spans')
          .select([
            spansRawTrunc.as('bucket'),
            sql<string>`COUNT(*)`.as('total'),
            sql<string>`SUM(CASE WHEN status_code = 'ERROR' THEN 1 ELSE 0 END)`.as(
              'errors',
            ),
          ])
          .where('project_id', 'in', projectIds)
          .where('start_time', '>=', fromD)
          .where('start_time', '<', toD)
          .groupBy(spansRawTrunc)
          .execute()
          .catch(() => [] as Array<{ bucket: unknown; total: string; errors: string }>);
      tasks.push(
        (async () => {
          const caggRows = await db
            .selectFrom(spansTable)
            .select([
              'bucket',
              sql<string>`SUM(span_count)`.as('total'),
              sql<string>`SUM(COALESCE(error_count, 0))`.as('errors'),
            ])
            .where('project_id', 'in', projectIds)
            .where('bucket', '>=', wholeFrom)
            .where('bucket', '<', caggCutoff)
            .groupBy('bucket')
            .execute()
            .catch(() => [] as Array<{ bucket: unknown; total: string; errors: string }>);

          const olderRows = caggRows.length > 0 ? caggRows : await rawSpans(wholeFrom, caggCutoff);
          const tailRows = await rawSpans(caggCutoff, tailEnd);
          const partialRows = wholeFrom > from ? await rawSpans(from, wholeFrom) : [];

          for (const r of [...partialRows, ...olderRows, ...tailRows]) {
            const key = new Date(r.bucket as unknown as string).toISOString();
            const i = index.get(key);
            if (i === undefined) continue;
            series[i].spans += Number(r.total ?? 0);
            series[i].span_errors += Number(r.errors ?? 0);
          }
        })(),
      );
    }

    if (enabled.has('detections')) {
      const detTable =
        bucket === 'hour'
          ? 'detection_events_hourly_stats'
          : 'detection_events_daily_stats';
      // Raw detection counts grouped by bucket over a half-open [fromD, toD) window.
      const rawDetections = (fromD: Date, toD: Date) => {
        let rawQuery = db
          .selectFrom('detection_events')
          .select([
            detectionsRawTrunc.as('bucket'),
            sql<string>`COUNT(*)`.as('count'),
          ])
          .where('organization_id', '=', ctx.organizationId)
          .where('time', '>=', fromD)
          .where('time', '<', toD);
        if (config.projectId) {
          rawQuery = rawQuery.where('project_id', '=', config.projectId);
        }
        return rawQuery
          .groupBy(detectionsRawTrunc)
          .execute()
          .catch(() => [] as Array<{ bucket: unknown; count: string }>);
      };
      tasks.push(
        (async () => {
          let caggQuery = db
            .selectFrom(detTable)
            .select([
              'bucket',
              sql<string>`SUM(detection_count)`.as('count'),
            ])
            .where('organization_id', '=', ctx.organizationId)
            .where('bucket', '>=', wholeFrom)
            .where('bucket', '<', caggCutoff);
          if (config.projectId) {
            caggQuery = caggQuery.where('project_id', '=', config.projectId);
          }
          const caggRows = await caggQuery
            .groupBy('bucket')
            .execute()
            .catch(() => [] as Array<{ bucket: unknown; count: string }>);

          const olderRows = caggRows.length > 0 ? caggRows : await rawDetections(wholeFrom, caggCutoff);
          const tailRows = await rawDetections(caggCutoff, tailEnd);
          const partialRows = wholeFrom > from ? await rawDetections(from, wholeFrom) : [];

          for (const r of [...partialRows, ...olderRows, ...tailRows]) {
            const key = new Date(r.bucket as unknown as string).toISOString();
            const i = index.get(key);
            if (i === undefined) continue;
            series[i].detections += Number(r.count ?? 0);
          }
        })(),
      );
    }

    if (enabled.has('alerts')) {
      let alertQuery = db
        .selectFrom('alert_history as ah')
        .innerJoin('alert_rules as ar', 'ar.id', 'ah.rule_id')
        .select([
          alertsTrunc.as('bucket'),
          sql<string>`COUNT(*)`.as('count'),
        ])
        .where('ar.organization_id', '=', ctx.organizationId)
        .where('ah.triggered_at', '>=', from)
        .where('ah.triggered_at', '<=', now);
      if (config.projectId) {
        alertQuery = alertQuery.where('ar.project_id', '=', config.projectId);
      }
      tasks.push(
        alertQuery
          .groupBy(alertsTrunc)
          .execute()
          .then((rows) => {
            for (const r of rows) {
              const key = new Date(r.bucket as unknown as string).toISOString();
              const i = index.get(key);
              if (i === undefined) continue;
              series[i].alerts += Number(r.count ?? 0);
            }
          })
          .catch(() => void 0),
      );
    }

    await Promise.all(tasks);

    return {
      series: markDays(bucket, series, from),
      timeRange: config.timeRange,
      bucket,
      ...(bucket === 'day' ? { dayZone: 'UTC' } : {}),
      enabled: config.series,
    };
  },
};

/**
 * The activity series by the days of a zone. Spans come from the same sources
 * as the hourly view (the hourly aggregate with its raw tail on TimescaleDB,
 * the span totals elsewhere), logs from the per-minute volume.
 */
async function activityPerDay(
  days: ZonedDays,
  from: Date,
  now: Date,
  config: ActivityOverviewConfig,
  ctx: PanelDataContext,
  projectIds: string[],
): Promise<ActivityOverviewPanelData['series']> {
  const enabled = new Set(config.series);
  const series = dayTimes(days).map((time) => ({
    time,
    logs: 0,
    log_errors: 0,
    spans: 0,
    span_errors: 0,
    detections: 0,
    alerts: 0,
  }));
  const tasks: Array<Promise<void>> = [];

  if ((enabled.has('logs') || enabled.has('log_errors')) && projectIds.length > 0) {
    tasks.push(
      logsPerDay(days, from, now, projectIds, undefined, (day, level, count) => {
        series[day].logs += count;
        if (level === 'error' || level === 'critical') series[day].log_errors += count;
      }).catch(() => void 0),
    );
  }

  if ((enabled.has('spans') || enabled.has('span_errors')) && projectIds.length > 0) {
    tasks.push(
      (async () => {
        if (reservoir.getEngineType() === 'timescale') {
          const { db } = await import('../../database/index.js');
          const { sql } = await import('kysely');
          const { caggCutoff, tailEnd } = computeCaggBackfillWindow(now, 'hour');
          // The hourly aggregate has whole hours: the first, cut one is read raw.
          const wholeFrom = new Date(Math.ceil(from.getTime() / 3_600_000) * 3_600_000);
          const older = await db
            .selectFrom('spans_hourly_stats')
            .select([
              'bucket',
              sql<string>`SUM(span_count)`.as('total'),
              sql<string>`SUM(COALESCE(error_count, 0))`.as('errors'),
            ])
            .where('project_id', 'in', projectIds)
            .where('bucket', '>=', wholeFrom)
            .where('bucket', '<', caggCutoff)
            .groupBy('bucket')
            .execute();
          const hour = sql<Date>`date_trunc('hour', start_time)`;
          const rawSpans = (fromD: Date, toD: Date) =>
            db
              .selectFrom('spans')
              .select([
                hour.as('bucket'),
                sql<string>`COUNT(*)`.as('total'),
                sql<string>`SUM(CASE WHEN status_code = 'ERROR' THEN 1 ELSE 0 END)`.as('errors'),
              ])
              .where('project_id', 'in', projectIds)
              .where('start_time', '>=', fromD)
              .where('start_time', '<', toD)
              .groupBy(hour)
              .execute();
          // Without aggregate rows everything comes from the spans.
          const raw = older.length > 0
            ? [...(await rawSpans(from, wholeFrom)), ...(await rawSpans(caggCutoff, tailEnd))]
            : await rawSpans(from, tailEnd);
          for (const r of [...older, ...raw]) {
            const at = new Date(r.bucket as unknown as string).getTime();
            const day = dayIndex(days.starts, Math.max(at, from.getTime()));
            if (day < 0) continue;
            series[day].spans += Number(r.total ?? 0);
            series[day].span_errors += Number(r.errors ?? 0);
          }
        } else {
          const volume = await spanVolumePerDay(days, from, now, projectIds, undefined);
          volume.forEach((v, day) => {
            series[day].spans += Math.round(v.total);
            series[day].span_errors += Math.round(v.errors);
          });
        }
      })().catch(() => void 0),
    );
  }

  if (enabled.has('detections')) {
    tasks.push(
      detectionsPerDay(
        days,
        from,
        now,
        { organizationId: ctx.organizationId, projectId: config.projectId },
        { securityOnly: false },
      )
        .then((points) => {
          for (const point of points) {
            const day = days.starts.indexOf(Date.parse(point.time));
            if (day >= 0) series[day].detections += point.count;
          }
        })
        .catch(() => void 0),
    );
  }

  if (enabled.has('alerts')) {
    tasks.push(
      (async () => {
        const { db } = await import('../../database/index.js');
        const { sql } = await import('kysely');
        const slot = sql<Date>`time_bucket('15 minutes', ah.triggered_at)`;
        let query = db
          .selectFrom('alert_history as ah')
          .innerJoin('alert_rules as ar', 'ar.id', 'ah.rule_id')
          .select([slot.as('bucket'), sql<string>`COUNT(*)`.as('count')])
          .where('ar.organization_id', '=', ctx.organizationId)
          .where('ah.triggered_at', '>=', from)
          .where('ah.triggered_at', '<=', now);
        if (config.projectId) query = query.where('ar.project_id', '=', config.projectId);
        for (const r of await query.groupBy(slot).execute()) {
          const day = dayIndex(days.starts, Math.max(new Date(r.bucket).getTime(), from.getTime()));
          if (day >= 0) series[day].alerts += Number(r.count ?? 0);
        }
      })().catch(() => void 0),
    );
  }

  await Promise.all(tasks);
  return series;
}

const firstWholeUtcDay = (from: Date): Date => new Date(Math.ceil(from.getTime() / 86_400_000) * 86_400_000);

/** Marks the point of the day `from` falls inside, in the zone's days or UTC ones. */
function markPartial<T extends { time: string }>(points: T[], from: Date, days: ZonedDays | null) {
  return markPartialDay(points, from, days ? days.starts[0] : startOfUtcDay(from).getTime(), (p) => Date.parse(p.time));
}

/** `markPartial` for a UTC series that is daily only on long windows. */
function markDays<T extends { time: string }>(bucket: 'hour' | 'day', points: T[], from: Date) {
  return bucket === 'day' ? markPartial(points, from, null) : points;
}

/** The logs of the part of a UTC day the window starts in, from the minute volume. */
async function addPartialLogDay(
  projectIds: string[],
  service: string | undefined,
  from: Date,
  until: Date,
  add: (day: string, level: string, count: number) => void,
): Promise<void> {
  const day = startOfUtcDay(from).toISOString();
  const buckets = await readLogBuckets({
    projectIds,
    service,
    from,
    to: new Date(until.getTime() - 1),
    bucketSeconds: 3600,
  });
  for (const bucket of buckets) {
    for (const [level, count] of Object.entries(bucket.byLevel)) add(day, level, Number(count));
  }
}

const detectionEventsFetcher: PanelDataSource<
  DetectionEventsConfig,
  DetectionEventsData
> = {
  type: 'detection_events',
  async fetchData(config, ctx) {
    const stats = await siemDashboardService.getDashboardStats({
      organizationId: ctx.organizationId,
      projectId: config.projectId ?? undefined,
      timeRange: config.timeRange,
      severity: config.severities,
    });

    // Past 14 days the SIEM timeline is one point per UTC day.
    const now = new Date();
    const windowMs = panelTimeRangeToMs(config.timeRange);
    const daily = windowMs > 14 * 24 * 60 * 60 * 1000;
    const from = new Date(now.getTime() - windowMs);
    const days = daily ? planDays(from, now, ctx.timeZone, 'hourly') : null;
    const mark = <T extends { time: string }>(points: T[]) => (daily ? markPartial(points, from, days) : points);

    return {
      ...(daily ? { dayZone: days?.zone ?? 'UTC' } : {}),
      series: mark(days
        ? await detectionsPerDay(days, from, now, {
            organizationId: ctx.organizationId,
            projectId: config.projectId,
            severities: config.severities,
          })
        : stats.timeline.map((b) => ({
            time: (b.timestamp instanceof Date
              ? b.timestamp
              : new Date(b.timestamp)
            ).toISOString(),
            count: b.count,
          }))),
      totalDetections: stats.totalDetections,
      bySeverity: stats.severityDistribution.map((s) => ({
        severity: s.severity,
        count: s.count,
      })),
    };
  },
};

const monitorStatusFetcher: PanelDataSource<MonitorStatusConfig, MonitorStatusData> = {
  type: 'monitor_status',
  async fetchData(config, ctx) {
    const monitors = await monitorService.listMonitors(
      ctx.organizationId,
      config.projectId ?? undefined
    );

    const filtered = config.monitorIds.length > 0
      ? monitors.filter((m) => config.monitorIds.includes(m.id))
      : monitors;

    // Totals counted across the full filtered list (not just the rows we
    // render), so the summary stays accurate even when limit truncates.
    const totalUp = filtered.filter((m) => m.status?.status === 'up').length;
    const totalDown = filtered.filter((m) => m.status?.status === 'down').length;
    const totalUnknown = filtered.length - totalUp - totalDown;

    const entries: MonitorStatusEntry[] = filtered.slice(0, config.limit).map((m) => ({
      id: m.id,
      name: m.name,
      type: m.type,
      status: m.status?.status ?? null,
      enabled: m.enabled,
      lastCheckedAt: m.status?.lastCheckedAt
        ? (m.status.lastCheckedAt instanceof Date
            ? m.status.lastCheckedAt
            : new Date(m.status.lastCheckedAt)
          ).toISOString()
        : null,
      responseTimeMs: m.status?.responseTimeMs ?? null,
      consecutiveFailures: m.status?.consecutiveFailures ?? 0,
      severity: m.severity,
    }));

    return {
      monitors: entries,
      totalUp,
      totalDown,
      totalUnknown,
    };
  },
};

const systemStatusFetcher: PanelDataSource<SystemStatusConfig, SystemStatusData> = {
  type: 'system_status',
  async fetchData(config, ctx) {
    const monitors = await monitorService.listMonitors(
      ctx.organizationId,
      config.projectId ?? undefined
    );

    const upCount = monitors.filter((m) => m.status?.status === 'up').length;
    const downCount = monitors.filter((m) => m.status?.status === 'down').length;
    const unknownCount = monitors.length - upCount - downCount;

    // Mirrors the logic in monitorService.getPublicStatus (service.ts:421-427)
    let overallStatus: SystemStatusData['overallStatus'];
    if (monitors.length === 0) {
      overallStatus = 'no_monitors';
    } else if (downCount === 0) {
      overallStatus = 'operational';
    } else if (downCount === monitors.length) {
      overallStatus = 'outage';
    } else {
      overallStatus = 'degraded';
    }

    return {
      overallStatus,
      totalMonitors: monitors.length,
      upCount,
      downCount,
      unknownCount,
    };
  },
};

// ─── Helpers ───────────────────────────────────────────────────────────────

async function resolveProjectIdsForOrg(organizationId: string): Promise<string[]> {
  const { db } = await import('../../database/index.js');
  const rows = await db
    .selectFrom('projects')
    .select('id')
    .where('organization_id', '=', organizationId)
    .execute();
  return rows.map((r) => r.id);
}

/**
 * Verify the panel's projectId (if any) belongs to the context organization.
 * Prevents cross-org data leaks via maliciously crafted panel configs (e.g.
 * an attacker who imports a YAML referencing a foreign projectId, then queries
 * panel data and gets results from another org).
 */
async function ensureProjectInOrg(
  projectId: string | null | undefined,
  organizationId: string
): Promise<void> {
  if (!projectId) return;
  const { db } = await import('../../database/index.js');
  const row = await db
    .selectFrom('projects')
    .select('id')
    .where('id', '=', projectId)
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!row) {
    throw new Error('Panel projectId does not belong to the requesting organization');
  }
}

/**
 * Window split for the Activity Overview cagg backfill (#274).
 *
 * Continuous aggregates lag real time (refresh policy `end_offset = 1 bucket`,
 * running once per bucket), so the most recent 1-2 buckets are never materialized.
 * `caggCutoff` is the bucket-aligned boundary two buckets back from the current
 * (partial) bucket: read the cagg strictly before it and backfill [caggCutoff, now]
 * live from the raw tables. Two buckets back sits comfortably past the cagg's
 * materialization edge, so the cagg and raw reads never overlap (no double counting).
 * `tailEnd` is an exclusive upper bound one millisecond past `now` so a `time < tailEnd`
 * predicate still includes rows stamped exactly at `now`.
 */
export function computeCaggBackfillWindow(
  now: Date,
  bucket: 'hour' | 'day',
): { caggCutoff: Date; tailEnd: Date } {
  const stepMs = bucket === 'hour' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  const nowBucketStart = new Date(now);
  if (bucket === 'hour') {
    nowBucketStart.setUTCMinutes(0, 0, 0);
  } else {
    nowBucketStart.setUTCHours(0, 0, 0, 0);
  }
  return {
    caggCutoff: new Date(nowBucketStart.getTime() - 2 * stepMs),
    tailEnd: new Date(now.getTime() + 1),
  };
}

function buildBucketTimes(
  from: Date,
  to: Date,
  bucket: 'hour' | 'day',
): string[] {
  const stepMs = bucket === 'hour' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  // Align `from` to bucket boundary to match Postgres date_trunc output so the
  // keys produced here collide with the keys built from SQL rows.
  const start = new Date(from);
  if (bucket === 'hour') {
    start.setUTCMinutes(0, 0, 0);
  } else {
    start.setUTCHours(0, 0, 0, 0);
  }
  const out: string[] = [];
  for (let t = start.getTime(); t <= to.getTime(); t += stepMs) {
    out.push(new Date(t).toISOString());
  }
  return out;
}

// ─── Registry ──────────────────────────────────────────────────────────────

type AnyFetcher = PanelDataSource<PanelConfig, unknown>;

const metricsPanelFetcher: PanelDataSource<MetricsPanelConfig, unknown> = {
  type: 'metrics',
  async fetchData(config, ctx) {
    const to = new Date();
    const from = new Date(to.getTime() - panelTimeRangeToMs(config.timeRange));
    return fetchMetricsPanelData(config, {
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      from,
      to,
      variables: ctx.variables,
      timeZone: ctx.timeZone,
    });
  },
};

const dataFetchers: Record<RegisteredPanelType, AnyFetcher> = {
  metrics: metricsPanelFetcher as AnyFetcher,
  time_series: timeSeriesFetcher as AnyFetcher,
  single_stat: singleStatFetcher as AnyFetcher,
  top_n_table: topNTableFetcher as AnyFetcher,
  live_log_stream: liveLogStreamFetcher as AnyFetcher,
  alert_status: alertStatusFetcher as AnyFetcher,
  trace_latency: traceLatencyFetcher as AnyFetcher,
  trace_volume: traceVolumeFetcher as AnyFetcher,
  detection_events: detectionEventsFetcher as AnyFetcher,
  monitor_status: monitorStatusFetcher as AnyFetcher,
  system_status: systemStatusFetcher as AnyFetcher,
  activity_overview: activityOverviewFetcher as AnyFetcher,
  geo_map: geoMapFetcher as AnyFetcher,
  log_table: logTableFetcher as AnyFetcher,
};

/**
 * Dashboard-level time override (#305): return a copy of the panel config with
 * its lookback window replaced by `range`. The override is a view-level tool,
 * never persisted: panels without window semantics (single_stat, streams,
 * alert/monitor status) and live-mode log tables are returned untouched.
 */
export function applyTimeRangeOverride(
  config: PanelConfig,
  range: PanelTimeRange
): PanelConfig {
  switch (config.type) {
    case 'time_series':
    case 'top_n_table':
    case 'geo_map':
      return { ...config, interval: range };
    case 'log_table':
      return config.mode === 'snapshot' ? { ...config, timeRange: range } : config;
    case 'metrics':
    case 'trace_latency':
    case 'trace_volume':
    case 'detection_events':
    case 'activity_overview':
      return { ...config, timeRange: range };
    default:
      return config;
  }
}

/**
 * trace_latency / trace_volume: a serviceName of "$name" takes the variable's
 * value; an unset (null or missing) variable means every service. Metrics
 * panels resolve their own filters in the metrics query service.
 */
function applyServiceVariable(
  config: PanelConfig,
  variables: Record<string, string | null> | undefined
): PanelConfig {
  if (config.type !== 'trace_latency' && config.type !== 'trace_volume') return config;
  const ref = config.serviceName;
  if (typeof ref !== 'string' || !ref.startsWith('$')) return config;
  return { ...config, serviceName: variables?.[ref.slice(1)] ?? null };
}

export async function fetchPanelData(
  config: PanelConfig,
  ctx: PanelDataContext
): Promise<unknown> {
  const fetcher = dataFetchers[config.type as RegisteredPanelType];
  if (!fetcher) {
    throw new Error(`No data fetcher registered for panel type: ${config.type}`);
  }

  // Cross-org isolation: every panel config that carries a projectId must
  // reference a project owned by the requesting org. This catches both
  // malicious imports and stale references after a project is moved/deleted.
  if ('projectId' in config) {
    await ensureProjectInOrg(config.projectId, ctx.organizationId);
  }
  if (config.type === 'metrics') {
    for (const id of config.query.projectIds ?? []) {
      await ensureProjectInOrg(id, ctx.organizationId);
    }
  }

  return fetcher.fetchData(applyServiceVariable(config, ctx.variables), ctx);
}
