import type { SpanGroupBy, SpanOrderBy } from '$lib/api/traces';
import { formatDuration } from './format';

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

/** Display text for one measure value; a low but non-zero value never reads as zero. */
export function formatMeasure(value: number, id: MeasureId): string {
  if (id === 'count') return Math.round(Number.isFinite(value) ? value : 0).toLocaleString('en-US');
  if (id === 'errorRate') return formatRate(value);
  return formatDuration(value);
}
