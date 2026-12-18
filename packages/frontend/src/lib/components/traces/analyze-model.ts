import { addFieldClause, resolveFieldKey } from '@logtide/shared';
import type { SpanGroupBy, SpanOrderBy } from '$lib/api/traces';
import type { TraceUrlFilters } from '$lib/utils/trace-filters';
import { formatDuration } from './format';
import { markEstimated } from './estimated';

export type MeasureId = 'count' | 'errorRate' | 'avg' | 'p50' | 'p95' | 'p99';
export type VizId = 'series' | 'table' | 'heatmap';

export const MEASURES: Array<{ id: MeasureId; label: string; orderBy: SpanOrderBy }> = [
  { id: 'count', label: 'Count', orderBy: 'count' },
  { id: 'errorRate', label: 'Error rate', orderBy: 'errorRate' },
  { id: 'avg', label: 'Avg', orderBy: 'avgMs' },
  { id: 'p50', label: 'p50', orderBy: 'p50Ms' },
  { id: 'p95', label: 'p95', orderBy: 'p95Ms' },
  { id: 'p99', label: 'p99', orderBy: 'p99Ms' },
];

export const DEFAULT_MEASURE: MeasureId = 'count';
export const DEFAULT_VIZ: VizId = 'series';
export const MAX_GROUP_BY = 2;
export const MAX_ATTRIBUTE_KEY_LENGTH = 200;

export const isMeasureId = (value: string | null): value is MeasureId => MEASURES.some((m) => m.id === value);
export const isVizId = (value: string | null): value is VizId =>
  value === 'series' || value === 'table' || value === 'heatmap';

const BUILTIN_FIELDS = ['service', 'operation', 'kind', 'status'] as const;
export type BuiltinGroupField = (typeof BUILTIN_FIELDS)[number];

export type GroupDim = { field: BuiltinGroupField } | { attribute: string };

const ATTR_PREFIX = 'attr:';

function parseOne(raw: string): GroupDim | null {
  if ((BUILTIN_FIELDS as readonly string[]).includes(raw)) return { field: raw as BuiltinGroupField };
  if (raw.startsWith(ATTR_PREFIX)) {
    const key = raw.slice(ATTR_PREFIX.length);
    if (key.length >= 1 && key.length <= MAX_ATTRIBUTE_KEY_LENGTH) return { attribute: key };
  }
  return null;
}

/** Encoded dimensions to the model: unknown values and duplicates are skipped, at most two are kept. */
export function parseGroupBy(raw: string[]): GroupDim[] {
  const out: GroupDim[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const dim = parseOne(value);
    if (!dim) continue;
    const encoded = groupByParam(dim);
    if (seen.has(encoded)) continue;
    seen.add(encoded);
    out.push(dim);
    if (out.length === MAX_GROUP_BY) break;
  }
  return out;
}

export function groupByParam(dim: GroupDim): SpanGroupBy {
  return 'field' in dim ? dim.field : `attr:${dim.attribute}`;
}

const FIELD_LABELS: Record<BuiltinGroupField, string> = {
  service: 'Service',
  operation: 'Operation',
  kind: 'Kind',
  status: 'Status',
};

export function groupLabel(dim: GroupDim): string {
  return 'field' in dim ? FIELD_LABELS[dim.field] : dim.attribute;
}

const MEASURE_FIELD: Record<MeasureId, 'count' | 'errorRate' | 'avgMs' | 'p50Ms' | 'p95Ms' | 'p99Ms'> = {
  count: 'count',
  errorRate: 'errorRate',
  avg: 'avgMs',
  p50: 'p50Ms',
  p95: 'p95Ms',
  p99: 'p99Ms',
};

export function measureValue(
  item: { count: number; errorRate: number; avgMs?: number; p50Ms: number; p95Ms: number; p99Ms: number },
  id: MeasureId
): number {
  const value = item[MEASURE_FIELD[id]];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function formatRate(rate: number): string {
  if (!Number.isFinite(rate) || rate <= 0) return '0%';
  if (rate >= 1) return '100%';
  const pct = rate * 100;
  if (pct < 0.05) return '<0.1%';
  const text = pct.toFixed(1);
  // 99.96 would round to 100.0 while some spans still succeed
  return text === '100.0' ? '99.9%' : `${text}%`;
}

/**
 * Display text for one measure value; a low but non-zero value never reads as zero. `estimated` marks a count or an
 * error rate with `~` (the number is rounded for display); durations come from stored spans and are never marked.
 */
export function formatMeasure(value: number, id: MeasureId, options: { estimated?: boolean } = {}): string {
  const v = Number.isFinite(value) ? value : 0;
  if (id === 'count') {
    const shown = v > 0 ? Math.max(1, Math.round(v)) : 0;
    return markEstimated(shown.toLocaleString('en-US'), options.estimated, shown);
  }
  if (id === 'errorRate') return markEstimated(formatRate(value), options.estimated, v);
  return formatDuration(value);
}

/** Stable identity of a group, safe for `null` versus a string and for any separator inside a value. */
export function groupKey(values: Array<string | null>): string {
  return JSON.stringify(values);
}

/** One value as shown: `null` (attribute not set) and an empty string read differently. */
export function valueText(value: string | null): string {
  if (value === null) return '(not set)';
  return value === '' ? '(empty)' : value;
}

export function groupName(values: Array<string | null>): string {
  return values.map(valueText).join(' / ');
}

/** Appends a clause to a whitespace separated attr query. */
export function appendClause(attr: string | undefined, clause: string): string {
  const base = (attr ?? '').trim();
  return base === '' ? clause : `${base} ${clause}`;
}

const SPAN_STATUSES = ['OK', 'ERROR', 'UNSET'];

type GroupFilter = { patch: Partial<TraceUrlFilters> } | { reason: string };

function groupFilter(
  filters: Pick<TraceUrlFilters, 'attr'>,
  dims: GroupDim[],
  values: Array<string | null>,
  mode: 'filter' | 'exclude'
): GroupFilter {
  // "Not both" cannot be written: the grammar would drop every span with either value.
  if (mode === 'exclude' && dims.length > 1) {
    return { reason: 'Excluding a group of two fields is not possible: it would drop every span with either value.' };
  }
  const patch: Partial<TraceUrlFilters> = {};
  let attr = filters.attr ?? '';
  let attrTouched = false;
  for (let i = 0; i < dims.length; i++) {
    const dim = dims[i];
    const value = values[i] ?? null;
    if ('field' in dim) {
      if (mode === 'exclude') return { reason: 'Service, operation, kind and status can only be filtered, not excluded.' };
      if (value === null) return { reason: `This group has no ${dim.field}, so there is nothing to filter on.` };
      if (dim.field === 'service' || dim.field === 'operation') {
        if (value === '') return { reason: `The filters cannot match an empty ${dim.field}.` };
        if (dim.field === 'service') patch.services = [value];
        else patch.operation = value;
      } else if (dim.field === 'kind') patch.kinds = [value];
      else if (SPAN_STATUSES.includes(value)) patch.spanStatuses = [value as 'OK' | 'ERROR' | 'UNSET'];
      else return { reason: 'This status cannot be filtered.' };
      continue;
    }
    const key = dim.attribute;
    const ref = resolveFieldKey(key);
    if (ref === null) return { reason: 'This attribute key cannot be used in a filter.' };
    if (!('metadata' in ref)) {
      return { reason: `"${key}" is a reserved name in the filter grammar, so it cannot be filtered or excluded here.` };
    }
    attr =
      value === null
        ? appendClause(attr, mode === 'filter' ? `-${key}:*` : `${key}:*`)
        : addFieldClause(attr, key, value, mode === 'exclude');
    attrTouched = true;
  }
  if (attrTouched) patch.attr = attr;
  return { patch };
}

/**
 * Patch that narrows (mode 'filter') or excludes (mode 'exclude') one group; null when the filters
 * cannot express it exactly. Built-in dimensions only filter (their URL filters have no negation),
 * attribute dimensions go through the query grammar.
 */
export function groupFilterPatch(
  filters: Pick<TraceUrlFilters, 'attr'>,
  dims: GroupDim[],
  values: Array<string | null>,
  mode: 'filter' | 'exclude'
): Partial<TraceUrlFilters> | null {
  const result = groupFilter(filters, dims, values, mode);
  return 'patch' in result ? result.patch : null;
}

/** Why an action on a group is not available (tooltip of the disabled button), or null when it is. */
export function groupBlockReason(
  dims: GroupDim[],
  values: Array<string | null>,
  mode: 'filter' | 'exclude'
): string | null {
  const result = groupFilter({}, dims, values, mode);
  return 'reason' in result ? result.reason : null;
}

/** Whether a group can be narrowed or excluded at all. */
export function canExpressGroup(dims: GroupDim[], values: Array<string | null>, mode: 'filter' | 'exclude'): boolean {
  return groupBlockReason(dims, values, mode) === null;
}
