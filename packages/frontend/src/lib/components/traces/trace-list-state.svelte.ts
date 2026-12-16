import type { TraceRecord } from '$lib/api/traces';
import {
  activeFilterChips,
  parseTraceFilters,
  toFacetsQuery,
  toListQuery,
  toVolumeQuery,
  writeTraceFilters,
  type TraceTab,
  type TraceUrlFilters,
} from '$lib/utils/trace-filters';

export type StepResult =
  | { kind: 'row'; traceId: string }
  | { kind: 'page'; page: number; then: 'first' | 'last' }
  | { kind: 'none' };

export interface TraceListStateInput {
  url: () => URL;
  navigate: (url: URL) => void;
  traces: () => TraceRecord[];
  total: () => number;
  /** Remembered page size, used when the URL has no `size`. */
  storedPageSize?: () => number | undefined;
}

// The keys cover the filter part of each request only; project and range are the caller's.
const KEY_RANGE = { from: new Date(0), to: new Date(0) };
const KEY_FACET_LIMIT = 100;

interface PendingStep {
  /** Page the step navigates to. */
  page: number;
  /** First row id on screen when the step was taken, to tell stale rows from arrived ones. */
  firstId: string | null;
  then: 'first' | 'last';
}

/**
 * URL backed state of the trace list. It reads `url()` on every access (so it follows
 * whatever reactive source the caller reads) and only writes through `navigate`.
 * It does no fetching.
 */
export function createTraceListState(input: TraceListStateInput) {
  let focusedId = $state<string | null>(null);
  let pendingStep = $state<PendingStep | null>(null);

  // Derived, so a consumer effect only reruns when the parsed value or a key really changes.
  const parsed = $derived(parseTraceFilters(input.url(), input.storedPageSize?.()));
  const listKey = $derived(JSON.stringify(toListQuery(parsed, KEY_RANGE, '')));
  const facetsKey = $derived(JSON.stringify(toFacetsQuery(parsed, KEY_RANGE, '', KEY_FACET_LIMIT)));
  const volumeKey = $derived(JSON.stringify(toVolumeQuery(parsed, KEY_RANGE, '')));

  const read = (): TraceUrlFilters => parsed;

  function patch(next: Partial<TraceUrlFilters>): void {
    // Going to the page a step asked for keeps the step; any other change cancels it.
    const keys = Object.keys(next);
    const isStepPage = keys.length === 1 && keys[0] === 'page' && next.page === pendingStep?.page;
    if (!isStepPage) pendingStep = null;
    // A coarse status replaces an exact span status of Analyze, so the two never disagree.
    const base = 'status' in next && !('spanStatuses' in next) ? { ...next, spanStatuses: [] } : next;
    const withPage = 'page' in base ? base : { ...base, page: 1 };
    input.navigate(writeTraceFilters(input.url(), withPage));
  }

  function setTab(tab: TraceTab): void {
    patch({ tab });
  }

  function clearFilters(): void {
    patch({
      viewId: undefined,
      services: [],
      operation: undefined,
      rootOperation: undefined,
      status: undefined,
      minDuration: undefined,
      maxDuration: undefined,
      attr: undefined,
    });
  }

  function toggleService(value: string): void {
    const current = read().services;
    patch({ services: current.length === 1 && current[0] === value ? [] : [value] });
  }

  function excludeService(value: string, allValues: string[]): void {
    patch({ services: allValues.filter((v) => v !== value) });
  }

  function toggleRootOperation(value: string): void {
    patch({ rootOperation: read().rootOperation === value ? undefined : value });
  }

  function toggleStatus(status: 'errors' | 'ok'): void {
    patch({ status: read().status === status ? undefined : status });
  }

  function peek(traceId: string | null): void {
    if (traceId === null) pendingStep = null;
    input.navigate(writeTraceFilters(input.url(), { peek: traceId ?? undefined, spanId: undefined }));
  }

  /** Peek at a trace with one of its spans selected (the Analyze tab's span list). */
  function peekSpan(traceId: string, spanId: string): void {
    input.navigate(writeTraceFilters(input.url(), { peek: traceId, spanId }));
  }

  function focus(traceId: string | null): void {
    focusedId = traceId;
  }

  function moveFocus(delta: 1 | -1): void {
    const rows = input.traces();
    if (rows.length === 0) return;
    const at = focusedId === null ? -1 : rows.findIndex((r) => r.trace_id === focusedId);
    const next = at === -1 ? 0 : Math.min(rows.length - 1, Math.max(0, at + delta));
    focusedId = rows[next].trace_id;
  }

  function lastPage(pageSize: number): number {
    return Math.max(1, Math.ceil(input.total() / pageSize));
  }

  function step(delta: 1 | -1): StepResult {
    const rows = input.traces();
    if (rows.length === 0) return { kind: 'none' };
    const { peek: peeked, page, pageSize } = read();
    const at = peeked === undefined ? -1 : rows.findIndex((r) => r.trace_id === peeked);
    if (at === -1) return { kind: 'row', traceId: rows[0].trace_id };

    const target = at + delta;
    if (target >= 0 && target < rows.length) return { kind: 'row', traceId: rows[target].trace_id };

    if (delta === 1) {
      if (page >= lastPage(pageSize)) return { kind: 'none' };
      pendingStep = { page: page + 1, firstId: rows[0].trace_id, then: 'first' };
      return { kind: 'page', page: page + 1, then: 'first' };
    }
    if (page <= 1) return { kind: 'none' };
    pendingStep = { page: page - 1, firstId: rows[0].trace_id, then: 'last' };
    return { kind: 'page', page: page - 1, then: 'last' };
  }

  /**
   * Call when rows arrive after a page change: returns the id to peek, once. Null until the
   * URL is on the target page and the rows differ from the ones on screen at the step.
   */
  function applyPending(): string | null {
    const step = pendingStep;
    if (step === null) return null;
    if (read().page !== step.page) return null;
    const rows = input.traces();
    if (rows.length === 0 || rows[0].trace_id === step.firstId) return null;
    pendingStep = null;
    return step.then === 'first' ? rows[0].trace_id : rows[rows.length - 1].trace_id;
  }

  return {
    get filters(): TraceUrlFilters { return read(); },
    get peekId(): string | null { return read().peek ?? null; },
    get focusedId(): string | null { return focusedId; },
    /** Meaningful only after the list has loaded: true for page > 1 while `total` is still 0. */
    get pageOutOfRange(): boolean {
      const { page, pageSize } = read();
      return page > 1 && (page - 1) * pageSize >= input.total();
    },
    get filterCount(): number {
      const f = read();
      return activeFilterChips(f).length + (f.attr ? 1 : 0);
    },
    get pending(): 'first' | 'last' | null { return pendingStep?.then ?? null; },
    /** Serialized filter part of the list, facets and volume requests; stable across peek, tab and view changes. */
    get listKey(): string { return listKey; },
    get facetsKey(): string { return facetsKey; },
    get volumeKey(): string { return volumeKey; },

    patch, setTab, clearFilters,
    toggleService, excludeService, toggleRootOperation, toggleStatus,
    peek, peekSpan, focus, moveFocus, step, applyPending,
  };
}

export type TraceListState = ReturnType<typeof createTraceListState>;
