import {
  METRIC_ALERT_MAX_EVALUATIONS,
  METRIC_ALERT_MIN_EVALUATIONS,
  METRIC_ALERT_WINDOWS,
  METRIC_ALERT_WINDOW_MINUTES,
  SPAN_ALERT_MAX_MIN_SPANS,
  SPAN_ALERT_MEASURE_LABELS,
  SPAN_KINDS,
  isNumericFilterOp,
  parseLogQuery,
  removeFieldClause,
  spanAlertUnit,
  type MetricAlertCondition,
  type SpanAlertConfig,
  type SpanAlertMeasure,
  type SpanKind,
} from '@logtide/shared';
import type { OperationRow } from '$lib/api/traces';
import type { TraceUrlFilters } from '$lib/utils/trace-filters';
import { validateAttr } from '$lib/components/traces/attr';
import {
  MAX_ATTRIBUTE_KEY_LENGTH,
  MAX_GROUP_BY,
  groupByParam,
  measureValue,
  type GroupDim,
  type MeasureId,
} from '$lib/components/traces/analyze-model';

// Pure helpers of the span alert dialog, the rules list and the Create alert
// entry points. No component imports, so everything is unit tested without
// rendering.

/** The rule fields a "Create alert" entry point fills in; the dialog supplies the rest. */
export type SpanAlertSeedConfig = Partial<SpanAlertConfig>;

export interface SpanAlertSeed {
  projectId: string;
  config: SpanAlertSeedConfig;
  /** What the rule cannot say or says differently from the view it came from. Shown in the dialog. */
  notes: string[];
}

/** What a "Create alert" entry point hands to the page that hosts the dialog. */
export interface CreateAlertSeed extends SpanAlertSeed {
  /** The current value of the seed measure in the rule's unit, to suggest a threshold. */
  current: number | null;
}

export const MAX_SERVICE_FILTERS = 100;
const MAX_NAME_LENGTH = 200;
const DEFAULT_SUGGESTION_WINDOW_MINUTES = 5;

const DEFAULT_THRESHOLD: Record<SpanAlertMeasure, number> = {
  count: 100,
  throughput: 10,
  errorRate: 5,
  avgMs: 500,
  p50Ms: 500,
  p95Ms: 500,
  p99Ms: 500,
};

const ANALYZE_TO_RULE: Record<MeasureId, SpanAlertMeasure> = {
  count: 'count',
  errorRate: 'errorRate',
  avg: 'avgMs',
  p50: 'p50Ms',
  p95: 'p95Ms',
  p99: 'p99Ms',
};

/** Count and throughput are not subject to `minSpans`: an empty window is a real zero. */
export function usesMinSpans(measure: SpanAlertMeasure): boolean {
  return measure !== 'count' && measure !== 'throughput';
}

/**
 * A starting threshold from the current value: 1.5 times it for "above", half of it for "below",
 * two significant digits. Without a usable current value the defaults apply.
 */
export function suggestSpanThreshold(
  measure: SpanAlertMeasure,
  condition: MetricAlertCondition,
  current: number | null
): number {
  if (current === null || !Number.isFinite(current) || current <= 0) return DEFAULT_THRESHOLD[measure];
  const raw = Number((current * (condition === 'above' ? 1.5 : 0.5)).toPrecision(2));
  if (measure === 'errorRate') return Math.min(100, raw);
  if (measure === 'count') return Math.max(1, Math.round(raw));
  return raw;
}

/**
 * The value an Analyze group gives the rule's own unit: an error rate is percent, a count is scaled
 * from the selected range to a 5 minute window (the dialog's default window), durations are as is.
 */
export function currentForSeed(
  group: { count: number; errorRate: number; avgMs?: number; p50Ms: number; p95Ms: number; p99Ms: number } | null,
  measure: MeasureId,
  rangeMs: number
): number | null {
  if (!group) return null;
  const value = measureValue(group, measure);
  if (measure === 'errorRate') return value * 100;
  if (measure === 'count') {
    if (!(rangeMs > 0)) return null;
    return (value * DEFAULT_SUGGESTION_WINDOW_MINUTES * 60_000) / rangeMs;
  }
  return value;
}

function isSpanKind(value: string): value is SpanKind {
  return (SPAN_KINDS as readonly string[]).includes(value);
}

const RANGE_NOTE = 'The rule watches a sliding window of the last few minutes, not the selected time range.';

/** The Analyze view as a rule: every span filter, the group-by and the measure. */
export function spanAlertFromView(input: {
  filters: TraceUrlFilters;
  dims: GroupDim[];
  measure: MeasureId;
  projectId: string;
}): SpanAlertSeed {
  const f = input.filters;
  const notes: string[] = [RANGE_NOTE];
  const filters: SpanAlertConfig['filters'] = {};
  if (f.services.length > 0) filters.service = [...f.services];
  if (f.operation) filters.operation = f.operation;
  const kinds = f.kinds.filter(isSpanKind);
  const unknown = f.kinds.filter((k) => !isSpanKind(k));
  if (kinds.length > 0) filters.kind = kinds;
  if (unknown.length > 0) notes.push(`These span kinds cannot be used in a rule and were left out: ${unknown.join(', ')}.`);
  // The same precedence as the span queries: an exact span status wins over the coarse filter.
  if (f.spanStatuses.length > 0) filters.status = [...f.spanStatuses];
  else if (f.status === 'errors') filters.status = ['ERROR'];
  else if (f.status === 'ok') filters.status = ['OK', 'UNSET'];
  if (f.attr) filters.attr = f.attr;
  if (f.minDuration !== undefined) filters.minDurationMs = f.minDuration;
  if (f.maxDuration !== undefined) filters.maxDurationMs = f.maxDuration;
  return {
    projectId: input.projectId,
    config: {
      measure: ANALYZE_TO_RULE[input.measure],
      filters,
      groupBy: input.dims.slice(0, MAX_GROUP_BY).map(groupByParam),
    },
    notes,
  };
}

/** Trace level `duration` and `spans` comparisons mean something else on a span, so a rule does not take them. */
function withoutTraceComparisons(attr: string): { attr: string; dropped: string[] } {
  const parsed = attr ? parseLogQuery(attr, { durationKeys: ['duration'] }) : null;
  if (!parsed || !parsed.ok) return { attr, dropped: [] };
  let next = attr;
  const dropped: string[] = [];
  for (const key of ['duration', 'spans']) {
    const compared = parsed.query.fields.some(
      (c) => 'metadata' in c.field && c.field.metadata === key && isNumericFilterOp(c.op)
    );
    if (!compared) continue;
    next = removeFieldClause(next, key);
    dropped.push(key);
  }
  return { attr: next, dropped };
}

/**
 * The trace list as a rule. The list filters whole traces and a rule filters spans: without an
 * attribute filter the rule watches the entry spans, which is what the list shows one row for.
 * A filter for errors or for a duration asks how many there are, anything else how slow they are.
 */
export function spanAlertFromTraceList(list: TraceUrlFilters, projectId: string): SpanAlertSeed {
  const { attr, dropped } = withoutTraceComparisons(list.attr);
  const filters = { ...list, attr };
  const byDuration = filters.minDuration !== undefined || filters.maxDuration !== undefined || dropped.includes('duration');
  const operation = filters.rootOperation ?? filters.operation;
  const seed = spanAlertFromView({
    filters: { ...filters, operation, kinds: filters.attr ? [] : ['SERVER', 'CONSUMER'], spanStatuses: [] },
    dims: [],
    measure: filters.status === 'errors' || byDuration ? 'count' : 'p95',
    projectId,
  });
  const notes = [...seed.notes];
  if (list.touches.length > 0) {
    notes.push('The "touches service" filter was left out: it selects whole traces, and a rule watches spans.');
  }
  if (dropped.length > 0) {
    notes.push(`The ${dropped.join(' and ')} comparisons were left out: they apply to whole traces, and a rule watches spans.`);
  }
  if (filters.attr) notes.push('The list matches a trace when any of its spans has the attributes. The rule counts those spans, and every filter applies to the same span.');
  else notes.push('Matches the entry spans (server and consumer kinds) of the traces in the list.');
  return { ...seed, notes };
}

/** One row of the Operations tab: the entry spans of that operation, p95. */
export function spanAlertFromOperation(row: OperationRow, projectId: string): SpanAlertSeed {
  return {
    projectId,
    config: {
      measure: 'p95Ms',
      filters: { service: [row.service], operation: row.operation, kind: ['SERVER', 'CONSUMER'] },
      groupBy: [],
    },
    notes: ['Matches the entry spans (server and consumer kinds), like the Operations tab.'],
  };
}

/** The root operation of a trace, watched over time (p95). */
export function spanAlertFromTrace(
  trace: { root_service_name: string | null; root_operation_name: string | null },
  projectId: string
): SpanAlertSeed {
  const filters: SpanAlertConfig['filters'] = {};
  const notes: string[] = [];
  if (trace.root_service_name) filters.service = [trace.root_service_name];
  if (trace.root_operation_name) filters.operation = trace.root_operation_name;
  if (!trace.root_service_name && !trace.root_operation_name) {
    notes.push('This trace has no root service or operation, so the rule watches every span of the project.');
  } else if (!trace.root_operation_name) {
    notes.push('This trace has no root operation, so the rule watches every span of the service.');
  } else {
    notes.push('The rule watches this operation over time, not this single trace.');
  }
  return { projectId, config: { measure: 'p95Ms', filters, groupBy: [] }, notes };
}

export interface SpanAlertDraft {
  name: string;
  projectId: string | null;
  config: Omit<SpanAlertConfig, 'threshold'> & { threshold: number | null };
}

// The first branch lists field and message as optional so they can be read without narrowing.
export type SpanAlertValidation =
  | { ok: true; field?: undefined; message?: undefined }
  | { ok: false; field: string; message: string };

const fail = (field: string, message: string): SpanAlertValidation => ({ ok: false, field, message });

function isWholeNumber(n: unknown, min: number, max: number): boolean {
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
}

/**
 * The first reason the rule would be refused, or ok. Mirrors what the server checks so that a
 * request that is known to fail (and every preview request) is never sent.
 */
export function validateSpanAlert(draft: SpanAlertDraft): SpanAlertValidation {
  const { config } = draft;
  const name = draft.name.trim();
  if (name === '') return fail('name', 'Name is required');
  if (name.length > MAX_NAME_LENGTH) return fail('name', `Name is at most ${MAX_NAME_LENGTH} characters`);
  if (!draft.projectId) return fail('projectId', 'A span alert belongs to one project');

  const t = config.threshold;
  if (t === null || typeof t !== 'number' || !Number.isFinite(t)) return fail('threshold', 'Enter a number');
  if (t < 0) return fail('threshold', 'The threshold cannot be negative');
  if (config.measure === 'errorRate' && t > 100) return fail('threshold', 'An error rate threshold is between 0 and 100');

  if (!METRIC_ALERT_WINDOWS.includes(config.window)) return fail('window', 'Pick a window');
  if (!isWholeNumber(config.forEvaluations, METRIC_ALERT_MIN_EVALUATIONS, METRIC_ALERT_MAX_EVALUATIONS)) {
    return fail('forEvaluations', `Between ${METRIC_ALERT_MIN_EVALUATIONS} and ${METRIC_ALERT_MAX_EVALUATIONS}`);
  }
  if (usesMinSpans(config.measure) && !isWholeNumber(config.minSpans, 1, SPAN_ALERT_MAX_MIN_SPANS)) {
    return fail('minSpans', `Between 1 and ${SPAN_ALERT_MAX_MIN_SPANS.toLocaleString('en-US')}`);
  }

  const f = config.filters;
  if ((f.service?.length ?? 0) > MAX_SERVICE_FILTERS) {
    return fail('service', `At most ${MAX_SERVICE_FILTERS} services`);
  }
  if ((f.service ?? []).some((s) => s.trim() === '')) return fail('service', 'A service name cannot be empty');
  if (f.attr) {
    const attr = validateAttr(f.attr, 'span');
    if (!attr.ok) return fail('attr', attr.error);
  }
  const min = f.minDurationMs;
  const max = f.maxDurationMs;
  if (min !== undefined && !(Number.isFinite(min) && min >= 0)) return fail('duration', 'The minimum duration cannot be negative');
  if (max !== undefined && !(Number.isFinite(max) && max >= 0)) return fail('duration', 'The maximum duration cannot be negative');
  if (min !== undefined && max !== undefined && min > max) {
    return fail('duration', 'The minimum duration is above the maximum');
  }

  if (config.groupBy.length > MAX_GROUP_BY) return fail('groupBy', `At most ${MAX_GROUP_BY} group-by fields`);
  for (const g of config.groupBy) {
    if (g.startsWith('attr:')) {
      const key = g.slice('attr:'.length);
      if (key.length < 1 || key.length > MAX_ATTRIBUTE_KEY_LENGTH) {
        return fail('groupBy', `Attribute keys are 1 to ${MAX_ATTRIBUTE_KEY_LENGTH} characters`);
      }
    }
  }
  return { ok: true };
}

/** Measures computed from the span weights of a sampled project; percentiles come from stored spans. */
export function isScaledSpanMeasure(measure: SpanAlertMeasure): boolean {
  return measure === 'count' || measure === 'throughput' || measure === 'errorRate' || measure === 'avgMs';
}

/** Display text of one measure value in the rule's unit; a small non-zero value never reads as 0. */
export function formatSpanAlertValue(value: number, measure: SpanAlertMeasure): string {
  if (!Number.isFinite(value)) return 'n/a';
  switch (spanAlertUnit(measure)) {
    case '%': {
      if (value <= 0) return '0%';
      if (value < 0.05) return '<0.1%';
      return `${(Math.round(value * 10) / 10).toLocaleString('en-US')}%`;
    }
    case 'spans/min': {
      if (value > 0 && value < 0.05) return '<0.1 spans/min';
      return `${(value >= 10 ? Math.round(value) : Math.round(value * 10) / 10).toLocaleString('en-US')} spans/min`;
    }
    case 'spans':
      if (value > 0 && value < 0.5) return '<1 span';
      return `${Math.round(value).toLocaleString('en-US')} ${Math.round(value) === 1 ? 'span' : 'spans'}`;
    default: {
      if (value > 0 && value < 1) return '<1 ms';
      return `${Math.round(value).toLocaleString('en-US')} ms`;
    }
  }
}

const MEASURE_PHRASE: Record<SpanAlertMeasure, string> = {
  count: 'span count',
  throughput: 'throughput',
  errorRate: 'error rate',
  avgMs: 'average duration',
  p50Ms: 'p50 duration',
  p95Ms: 'p95 duration',
  p99Ms: 'p99 duration',
};

function windowPhrase(minutes: number): string {
  if (minutes % 60 === 0) {
    const h = minutes / 60;
    return `${h.toLocaleString('en-US')} ${h === 1 ? 'hour' : 'hours'}`;
  }
  return `${minutes.toLocaleString('en-US')} ${minutes === 1 ? 'minute' : 'minutes'}`;
}

function groupPhrase(encoded: string): string {
  return encoded.startsWith('attr:') ? encoded.slice('attr:'.length) : encoded;
}

function joinWithAnd(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** "p95 duration above 500 ms for 5 minutes, grouped by service" */
export function summarizeSpanRule(config: SpanAlertConfig): string {
  const minutes = METRIC_ALERT_WINDOW_MINUTES[config.window] ?? 0;
  const text = `${MEASURE_PHRASE[config.measure]} ${config.condition} ${formatSpanAlertValue(config.threshold, config.measure)} for ${windowPhrase(minutes)}`;
  return config.groupBy.length > 0 ? `${text}, grouped by ${joinWithAnd(config.groupBy.map(groupPhrase))}` : text;
}

/** Name suggested for a new rule: "p95 duration of shop POST /checkout". */
export function defaultSpanAlertName(config: Partial<SpanAlertConfig>): string {
  const measure = config.measure ?? 'p95Ms';
  const f = config.filters ?? {};
  const where = [f.service?.length === 1 ? f.service[0] : null, f.operation ?? null].filter(Boolean).join(' ');
  const base = where ? `${SPAN_ALERT_MEASURE_LABELS[measure]} of ${where}` : SPAN_ALERT_MEASURE_LABELS[measure];
  return base.slice(0, MAX_NAME_LENGTH);
}
