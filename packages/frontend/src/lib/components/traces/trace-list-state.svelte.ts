import type { TraceRecord } from '$lib/api/traces';
import {
  activeFilterChips,
  parseTraceFilters,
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

/**
 * URL backed state of the trace list. It reads `url()` on every access (so it follows
 * whatever reactive source the caller reads) and only writes through `navigate`.
 * It does no fetching.
 */
export function createTraceListState(input: TraceListStateInput) {
  let focusedId = $state<string | null>(null);
  let pending = $state<'first' | 'last' | null>(null);

  const read = (): TraceUrlFilters => parseTraceFilters(input.url(), input.storedPageSize?.());

  function patch(next: Partial<TraceUrlFilters>): void {
    const withPage = 'page' in next ? next : { ...next, page: 1 };
    input.navigate(writeTraceFilters(input.url(), withPage));
  }

  function setTab(tab: TraceTab): void {
    patch({ tab });
  }

  function clearFilters(): void {
    patch({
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
    input.navigate(writeTraceFilters(input.url(), { peek: traceId ?? undefined }));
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
      pending = 'first';
      return { kind: 'page', page: page + 1, then: 'first' };
    }
    if (page <= 1) return { kind: 'none' };
    pending = 'last';
    return { kind: 'page', page: page - 1, then: 'last' };
  }

  /** Call when rows arrive after a page change: returns the id to peek, once. */
  function applyPending(): string | null {
    if (pending === null) return null;
    const rows = input.traces();
    if (rows.length === 0) return null;
    const id = pending === 'first' ? rows[0].trace_id : rows[rows.length - 1].trace_id;
    pending = null;
    return id;
  }

  return {
    get filters(): TraceUrlFilters { return read(); },
    get peekId(): string | null { return read().peek ?? null; },
    get focusedId(): string | null { return focusedId; },
    get pageOutOfRange(): boolean {
      const { page, pageSize } = read();
      return page > 1 && (page - 1) * pageSize >= input.total();
    },
    get filterCount(): number {
      const f = read();
      return activeFilterChips(f).length + (f.attr ? 1 : 0);
    },
    get pending(): 'first' | 'last' | null { return pending; },

    patch, setTab, clearFilters,
    toggleService, excludeService, toggleRootOperation, toggleStatus,
    peek, focus, moveFocus, step, applyPending,
  };
}

export type TraceListState = ReturnType<typeof createTraceListState>;
