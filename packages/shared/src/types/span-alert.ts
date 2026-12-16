// Span alert rules (1.9): the `span` alert rule kind. The rule watches one
// measure of the spans of one project (the filters and group-by of the Analyze
// tab); every group is its own alert instance, like metric rules.

import type { Severity } from '../constants/siem-constants.js';
import type { SpanKind, SpanStatusCode } from '../constants/log-constants.js';
import type { MetricAlertCondition, MetricAlertWindow } from './metric-alert.js';

export type SpanAlertMeasure = 'count' | 'throughput' | 'errorRate' | 'avgMs' | 'p50Ms' | 'p95Ms' | 'p99Ms';

export const SPAN_ALERT_MEASURES: readonly SpanAlertMeasure[] = [
  'count',
  'throughput',
  'errorRate',
  'avgMs',
  'p50Ms',
  'p95Ms',
  'p99Ms',
];

export const SPAN_ALERT_MEASURE_LABELS: Record<SpanAlertMeasure, string> = {
  count: 'Span count',
  throughput: 'Throughput',
  errorRate: 'Error rate',
  avgMs: 'Average duration',
  p50Ms: 'p50 duration',
  p95Ms: 'p95 duration',
  p99Ms: 'p99 duration',
};

/** A group with fewer stored spans gives no value for error rate, average and percentiles. */
export const SPAN_ALERT_DEFAULT_MIN_SPANS = 10;
export const SPAN_ALERT_MAX_MIN_SPANS = 100000;
/** The evaluated window ends this many minutes in the past: spans arrive when they end. */
export const SPAN_ALERT_DELAY_MINUTES = 1;

export interface SpanAlertFilters {
  service?: string[];
  operation?: string;
  kind?: SpanKind[];
  status?: SpanStatusCode[];
  /** Attribute clauses in the field clause syntax of the trace list. */
  attr?: string;
  minDurationMs?: number;
  maxDurationMs?: number;
}

export interface SpanAlertConfig {
  measure: SpanAlertMeasure;
  filters: SpanAlertFilters;
  /** 'service' | 'operation' | 'kind' | 'status' | 'attr:<key>', at most 2. */
  groupBy: string[];
  condition: MetricAlertCondition;
  threshold: number;
  window: MetricAlertWindow;
  forEvaluations: number;
  severity: Severity;
  minSpans: number;
}

/** Unit of the measure; errorRate thresholds and values are percent 0 to 100. */
export function spanAlertUnit(measure: SpanAlertMeasure): 'spans' | 'spans/min' | '%' | 'ms' {
  switch (measure) {
    case 'count':
      return 'spans';
    case 'throughput':
      return 'spans/min';
    case 'errorRate':
      return '%';
    default:
      return 'ms';
  }
}

const ANALYZE_MEASURE: Record<SpanAlertMeasure, string> = {
  count: 'count',
  throughput: 'count',
  errorRate: 'errorRate',
  avgMs: 'avg',
  p50Ms: 'p50',
  p95Ms: 'p95',
  p99Ms: 'p99',
};

/** Query string (without `?`) of the Analyze tab with the filters of the rule and the given window. */
export function spanAlertAnalyzeQuery(
  config: SpanAlertConfig,
  projectId: string,
  range: { from: Date; to: Date }
): string {
  const params = new URLSearchParams();
  const f = config.filters;
  params.set('tab', 'analyze');
  params.set('project', projectId);
  params.set('from', range.from.toISOString());
  params.set('to', range.to.toISOString());
  for (const s of f.service ?? []) params.append('service', s);
  if (f.operation) params.set('operation', f.operation);
  for (const k of f.kind ?? []) params.append('kind', k);
  for (const s of f.status ?? []) params.append('spanStatus', s);
  if (f.attr) params.set('attr', f.attr);
  if (f.minDurationMs !== undefined) params.set('minDuration', String(f.minDurationMs));
  if (f.maxDurationMs !== undefined) params.set('maxDuration', String(f.maxDurationMs));
  for (const g of config.groupBy) params.append('gb', g);
  params.set('measure', ANALYZE_MEASURE[config.measure]);
  params.set('viz', 'table');
  return params.toString();
}

/** Span part of a metric alert instance payload (unit is spanAlertUnit, source is the measure label). */
export interface SpanAlertInstanceContext {
  measure: SpanAlertMeasure;
  /** Stored spans behind the value (before any sampling estimate). */
  stored: number;
  /** True when the project samples spans and the value is an estimate. */
  estimated: boolean;
  /** True when more groups existed than the per-rule cap. */
  groups_capped: boolean;
  window_from: string;
  window_to: string;
  analyze_query: string;
}
