import { METRIC_ALERT_WINDOW_MINUTES, metricAlertBreaches, type SpanAlertConfig } from '@logtide/shared';
import type { SpanAggregateSeriesPoint } from '@logtide/reservoir';
import { reservoir } from '../../database/reservoir.js';
import { METRIC_NO_DATA_MAX_MINUTES } from './metric-evaluator.js';
import {
  isTrafficMeasure,
  SPAN_ALERT_DELAY_MS,
  spanAlertMaxDurationMs,
  spanAlertQuery,
  spanMeasureValue,
} from './span-evaluator.js';

const HOUR_SECONDS = 3600;
/** 24 hours; 6 for 1 minute windows, which would not fit the bucket limit of one query. */
const PREVIEW_HOURS = 24;
const PREVIEW_HOURS_1M = 6;
const PREVIEW_MAX_GROUPS = 5;

export interface SpanAlertPreview {
  from: string;
  to: string;
  bucketSeconds: number;
  threshold: number;
  estimated: boolean;
  groupsCapped: boolean;
  wouldFire: number;
  groups: Array<{
    values: Array<string | null>;
    points: Array<{ time: string; value: number | null; stored: number }>;
  }>;
}

/**
 * Times an instance would have fired over consecutive window values, with the
 * lifecycle of the evaluation: a missing value holds the breach counter (and a
 * firing instance) until the no-data bound. Buckets stand for the sliding
 * windows of the rule, so this is an approximation.
 */
export function countPreviewFirings(
  config: Pick<SpanAlertConfig, 'condition' | 'threshold' | 'forEvaluations'>,
  values: Array<number | null>,
  bucketSeconds: number
): number {
  let fired = 0;
  let breaches = 0;
  let missingSeconds = 0;
  for (const value of values) {
    if (value === null) {
      missingSeconds += bucketSeconds;
      if (missingSeconds >= METRIC_NO_DATA_MAX_MINUTES * 60) breaches = 0;
      continue;
    }
    missingSeconds = 0;
    breaches = metricAlertBreaches(config.condition, value, config.threshold) ? breaches + 1 : 0;
    if (breaches === config.forEvaluations) fired++;
  }
  return fired;
}

/**
 * The measure of a span rule over the last hours, one bucket per window, for
 * the top groups in the breaching direction. Read only, one bounded query, with
 * the query and the value function of the evaluation. Spans that ended too late
 * for the rule to see them are left out.
 */
export async function previewSpanAlert(
  projectId: string,
  config: SpanAlertConfig,
  now: Date = new Date()
): Promise<SpanAlertPreview> {
  const bucketSeconds = METRIC_ALERT_WINDOW_MINUTES[config.window] * 60;
  const bucketMs = bucketSeconds * 1000;
  const hours = config.window === '1m' ? PREVIEW_HOURS_1M : PREVIEW_HOURS;
  // Whole buckets only (they start at multiples of their size), past the evaluation delay.
  const to = Math.floor((now.getTime() - SPAN_ALERT_DELAY_MS) / bucketMs) * bucketMs;
  const from = to - hours * HOUR_SECONDS * 1000;

  const result = await reservoir.aggregateSpans({
    ...spanAlertQuery(projectId, config),
    maxDurationMs: Math.min(config.filters.maxDurationMs ?? Infinity, spanAlertMaxDurationMs(config.window)),
    from: new Date(from),
    to: new Date(to - 1),
    bucketSeconds,
    limit: PREVIEW_MAX_GROUPS,
  });

  const traffic = isTrafficMeasure(config.measure);
  const grouped = config.groupBy.length > 0;
  const found = result.groups.map((g) => ({ values: g.values, series: g.series ?? [] }));
  // An ungrouped traffic rule reads 0 without any span.
  if (!grouped && traffic && found.length === 0) found.push({ values: [], series: [] });

  let wouldFire = 0;
  const groups = found.map(({ values, series }) => {
    const byTime = new Map<number, SpanAggregateSeriesPoint>(series.map((p) => [p.time.getTime(), p]));
    const points = [];
    for (let t = from; t < to; t += bucketMs) {
      const spans = byTime.get(t);
      points.push({ time: new Date(t).toISOString(), value: spanMeasureValue(config, spans), stored: spans?.stored ?? 0 });
    }
    // The rule learns about a group from its first span: no traffic before it is no breach.
    // A `below` rule on traffic also skips the window it appears in, which it fills in part only.
    const first = grouped ? Math.max(0, points.findIndex((p) => p.stored > 0)) : 0;
    const judgedFrom = grouped && traffic && config.condition === 'below' ? first + 1 : first;
    wouldFire += countPreviewFirings(config, points.slice(judgedFrom).map((p) => p.value), bucketSeconds);
    return { values, points };
  });

  return {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    bucketSeconds,
    threshold: config.threshold,
    estimated: result.estimated,
    groupsCapped: result.totalGroups > result.groups.length,
    wouldFire,
    groups,
  };
}
