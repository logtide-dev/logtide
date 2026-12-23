import type { TraceViewState } from '@logtide/shared';
import type { TimeRangeValue } from '$lib/stores/scope-url';
import {
  DEFAULT_TRACE_SORT_BY,
  DEFAULT_TRACE_SORT_ORDER,
  type TraceUrlFilters,
} from '$lib/utils/trace-filters';

// What a saved trace view keeps of the page, and how it goes back onto the page.
// Page, peek, page size and project are navigation, not part of a view.

/** The page state a view stores. Defaults are left out so equal pages give equal states. */
export function viewStateFromPage(filters: TraceUrlFilters, range: TimeRangeValue): TraceViewState {
  const state: TraceViewState = {};
  if (filters.services.length > 0) state.services = [...filters.services];
  if (filters.touches.length > 0) state.touches = [...filters.touches];
  if (filters.operation !== undefined) state.operation = filters.operation;
  if (filters.rootOperation !== undefined) state.rootOperation = filters.rootOperation;
  if (filters.status !== undefined) state.status = filters.status;
  if (filters.minDuration !== undefined) state.minDuration = filters.minDuration;
  if (filters.maxDuration !== undefined) state.maxDuration = filters.maxDuration;
  if (filters.attr !== undefined) state.attr = filters.attr;
  if (filters.sortBy !== DEFAULT_TRACE_SORT_BY) state.sortBy = filters.sortBy;
  if (filters.sortOrder !== DEFAULT_TRACE_SORT_ORDER) state.sortOrder = filters.sortOrder;
  // Saved views carry the list tabs only; the Analyze tab has its own state.
  if (filters.tab === 'operations' || filters.tab === 'map') state.tab = filters.tab;
  if (range.kind === 'preset') state.range = range.preset;
  else {
    state.from = range.from;
    state.to = range.to;
  }
  return state;
}

/**
 * Filters to write to the URL (every view-owned key is present, so what the view does not
 * carry is reset) and the range, or null when the view has none and the scope stays.
 */
export function applyViewState(state: TraceViewState): {
  filters: Partial<TraceUrlFilters>;
  range: TimeRangeValue | null;
} {
  const filters: Partial<TraceUrlFilters> = {
    services: state.services ?? [],
    touches: state.touches ?? [],
    // Not part of a view, but a leftover scope would narrow the numbers next to it.
    opService: undefined,
    operation: state.operation,
    rootOperation: state.rootOperation,
    status: state.status,
    minDuration: state.minDuration,
    maxDuration: state.maxDuration,
    attr: state.attr,
    sortBy: state.sortBy ?? DEFAULT_TRACE_SORT_BY,
    sortOrder: state.sortOrder ?? DEFAULT_TRACE_SORT_ORDER,
    tab: state.tab ?? 'traces',
    page: 1,
    peek: undefined,
  };
  let range: TimeRangeValue | null = null;
  if (state.range !== undefined) range = { kind: 'preset', preset: state.range };
  else if (state.from !== undefined && state.to !== undefined) {
    range = { kind: 'custom', from: state.from, to: state.to };
  }
  return { filters, range };
}

function normalize(state: TraceViewState): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    if (value === undefined) continue;
    // Service order does not matter and an empty list is no filter.
    if (key === 'services' || key === 'touches') {
      if ((value as string[]).length > 0) out[key] = [...(value as string[])].sort().join('\u0000');
      continue;
    }
    if (key === 'sortBy' && value === DEFAULT_TRACE_SORT_BY) continue;
    if (key === 'sortOrder' && value === DEFAULT_TRACE_SORT_ORDER) continue;
    if (key === 'tab' && value === 'traces') continue;
    out[key] = value;
  }
  return out;
}

/** True when the page no longer matches the saved state. Key order and undefined values do not count. */
export function isViewEdited(saved: TraceViewState, current: TraceViewState): boolean {
  const a = normalize(saved);
  const b = normalize(current);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) if (a[key] !== b[key]) return true;
  return false;
}
