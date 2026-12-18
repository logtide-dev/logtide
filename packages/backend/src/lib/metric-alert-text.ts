import { createHash } from 'node:crypto';
import { METRIC_ALERT_WINDOW_MINUTES, formatMetricValue, type MetricAlertInstancePayload } from '@logtide/shared';

/**
 * Text of a metric or span alert instance in notifications, incidents and chat
 * messages. Label values come from telemetry (attribute values, operation
 * names), so they are untrusted: put on one line, without control or text
 * direction characters, and cut. Each channel still escapes its own markup.
 */

const MAX_LABEL_LENGTH = 200;
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]+/gu;

export function alertLabelValue(value: string): string {
  const line = value.replace(UNSAFE, ' ').trim();
  return line.length <= MAX_LABEL_LENGTH ? line : `${line.slice(0, MAX_LABEL_LENGTH - 3)}...`;
}

/** "host.name=web-1, service=api" ('' when ungrouped). */
export function alertLabelsText(labels: Record<string, string>): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${alertLabelValue(labels[k])}`)
    .join(', ');
}

/** Rule name plus the group of an instance: "CPU high (host.name=web-1)". */
export function alertInstanceName(ruleName: string, labels: Record<string, string> | undefined): string {
  const text = labels ? alertLabelsText(labels) : '';
  return text ? `${ruleName} (${text})` : ruleName;
}

/** Metric rules average 1 minute buckets; a span measure is read over the whole window. */
export function alertWindowText(metric: Pick<MetricAlertInstancePayload, 'window' | 'span'>): string {
  const minutes = METRIC_ALERT_WINDOW_MINUTES[metric.window] ?? 0;
  return `${metric.span ? '' : 'averaged '}over the last ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** Measures computed with the sample weights; percentiles are over the stored spans. */
const WEIGHTED_MEASURES = new Set<string>(['count', 'throughput', 'errorRate', 'avgMs']);

/** Value of an instance, marked when it is an estimate from sampled spans: "1.2k spans (estimated)". */
export function alertValueText(metric: MetricAlertInstancePayload): string {
  const value = formatMetricValue(metric.value, metric.unit, metric.source);
  const estimated = metric.span?.estimated === true && WEIGHTED_MEASURES.has(metric.span.measure);
  return estimated ? `${value} (estimated)` : value;
}

/** "p95 duration at 650 ms (above 500 ms) over the last 5 minutes for service=api" */
export function describeMetricTrigger(metric: MetricAlertInstancePayload): string {
  const value = alertValueText(metric);
  const threshold = formatMetricValue(metric.threshold, metric.unit, metric.source);
  const labels = alertLabelsText(metric.labels);
  return (
    `${metric.source} at ${value} (${metric.condition} ${threshold}) ${alertWindowText(metric)}` +
    (labels ? ` for ${labels}` : '')
  );
}

/**
 * A group key inside another id. PagerDuty cuts dedup keys at 255 characters,
 * so two long keys could end up equal and one group would resolve the other:
 * long keys are replaced by their hash.
 */
export function alertGroupKeyId(groupKey: string): string {
  return groupKey.length <= 200 ? groupKey : createHash('sha256').update(groupKey).digest('hex');
}
