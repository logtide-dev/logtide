import type { TraceFacetValue } from '$lib/api/traces';

export interface DurationPreset {
  id: 'p50' | 'p95' | 'p99' | '1s';
  /** Shown on the button, for example `> p95`. */
  label: string;
  minMs: number;
}

/** Selected values the facet did not return are kept visible, with count 0, so they can be cleared. */
export function withSelected(values: TraceFacetValue[], selected: string[]): TraceFacetValue[] {
  const present = new Set(values.map((v) => v.value));
  const out = [...values];
  for (const value of selected) {
    if (present.has(value)) continue;
    present.add(value);
    out.push({ value, count: 0 });
  }
  return out;
}

/**
 * Excluding means "everything except these", which is only right when the list is complete.
 * A list as long as the request limit may be truncated.
 */
export function canExclude(values: TraceFacetValue[], limit: number): boolean {
  return values.length < limit;
}
