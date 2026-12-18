export type TimeSeriesBucketSeconds = 60 | 300 | 900 | 3600 | 86400;

/**
 * Bucket size of a time series over a window: up to 1 hour 60 s, up to
 * 6 hours 300 s, up to 12 hours 900 s, up to 14 days 3600 s, else 86400 s.
 * Shared by the dashboards time series panel and the trace volume chart so
 * both draw the same resolution for the same window.
 */
export function timeSeriesBucketSeconds(windowMs: number): TimeSeriesBucketSeconds {
  const hour = 60 * 60 * 1000;
  if (windowMs <= hour) return 60;
  if (windowMs <= 6 * hour) return 300;
  if (windowMs <= 12 * hour) return 900;
  if (windowMs <= 14 * 24 * hour) return 3600;
  return 86400;
}
