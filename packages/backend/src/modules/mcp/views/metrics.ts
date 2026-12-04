import type { MetricTimeBucket, MetricsOverviewResult } from '@logtide/reservoir';

export const MAX_SERIES = 20;
export const MAX_POINTS_PER_SERIES = 300;
export const MAX_OVERVIEW_SERVICES = 50;
export const MAX_OVERVIEW_METRICS_PER_SERVICE = 50;

export interface MetricSeriesView {
  labels: Record<string, string>;
  points: Array<{ time: string; value: number }>;
}

/**
 * Groups aggregate buckets into series (one per label set), oldest point
 * first. At most MAX_SERIES series and MAX_POINTS_PER_SERIES points each;
 * `truncated` tells the agent something was cut.
 */
export function viewMetricSeries(
  buckets: MetricTimeBucket[],
  seriesTotal?: number,
): { series: MetricSeriesView[]; truncated: boolean } {
  const bySeries = new Map<string, MetricSeriesView>();
  for (const b of buckets) {
    const labels = b.labels ?? {};
    const key = JSON.stringify(Object.entries(labels).sort(([a], [z]) => (a < z ? -1 : a > z ? 1 : 0)));
    let s = bySeries.get(key);
    if (!s) {
      s = { labels, points: [] };
      bySeries.set(key, s);
    }
    s.points.push({ time: new Date(b.bucket).toISOString(), value: b.value });
  }
  let truncated = (seriesTotal ?? bySeries.size) > bySeries.size;
  let series = [...bySeries.values()];
  if (series.length > MAX_SERIES) {
    series = series.slice(0, MAX_SERIES);
    truncated = true;
  }
  for (const s of series) {
    s.points.sort((a, z) => (a.time < z.time ? -1 : a.time > z.time ? 1 : 0));
    if (s.points.length > MAX_POINTS_PER_SERIES) {
      s.points = s.points.slice(-MAX_POINTS_PER_SERIES);
      truncated = true;
    }
  }
  return { series, truncated };
}

/** At most MAX_OVERVIEW_SERVICES services and MAX_OVERVIEW_METRICS_PER_SERVICE metrics each; `truncated` tells the agent something was cut. */
export function viewMetricsOverview(result: MetricsOverviewResult) {
  let truncated = result.services.length > MAX_OVERVIEW_SERVICES;
  const services = result.services.slice(0, MAX_OVERVIEW_SERVICES).map((svc) => {
    if (svc.metrics.length > MAX_OVERVIEW_METRICS_PER_SERVICE) truncated = true;
    return {
      serviceName: svc.serviceName,
      metrics: svc.metrics.slice(0, MAX_OVERVIEW_METRICS_PER_SERVICE).map((m) => ({
        metricName: m.metricName,
        metricType: m.metricType,
        latestValue: m.latestValue,
        avgValue: m.avgValue,
        minValue: m.minValue,
        maxValue: m.maxValue,
        pointCount: m.pointCount,
      })),
    };
  });
  return { services, truncated };
}
