import { describe, it, expect } from 'vitest';
import { SvelteMap } from 'svelte/reactivity';
import type { TraceRecord } from '$lib/api/traces';
import { createTraceListState } from './trace-list-state.svelte';

function rec(id: string): TraceRecord {
  return {
    trace_id: id,
    service_name: 'api',
    root_service_name: 'api',
    root_operation_name: 'GET /',
    start_time: '2026-10-22T10:00:00.000Z',
    end_time: '2026-10-22T10:00:01.000Z',
    duration_ms: 1000,
    span_count: 3,
    error: false,
  };
}

function make(opts: { qs?: string; ids?: string[]; total?: number; stored?: number } = {}) {
  // A reactive cell, like page.url in the app: the state derives from it.
  const cell = new SvelteMap<string, URL>([['url', new URL(`http://localhost/dashboard/traces${opts.qs ?? ''}`)]]);
  let ids = opts.ids ?? ['t1', 't2', 't3'];
  let total = opts.total ?? ids.length;
  const state = createTraceListState({
    url: () => cell.get('url')!,
    navigate: (next) => {
      cell.set('url', next);
    },
    traces: () => ids.map(rec),
    total: () => total,
    storedPageSize: () => opts.stored,
  });
  return {
    state,
    url: () => cell.get('url')!,
    setRows: (next: string[]) => {
      ids = next;
    },
    setTotal: (n: number) => {
      total = n;
    },
  };
}

describe('trace list state: filters', () => {
  it('reads filters from the url reactively', () => {
    const t = make({ qs: '?service=a&tab=operations' });
    expect(t.state.filters.services).toEqual(['a']);
    expect(t.state.filters.tab).toBe('operations');
    t.state.patch({ tab: 'map' });
    expect(t.state.filters.tab).toBe('map');
  });

  it('uses the stored page size when the url has none', () => {
    expect(make({ stored: 100 }).state.filters.pageSize).toBe(100);
  });

  it('toggleService replaces the selection, then clears on the same value', () => {
    const t = make({ qs: '?service=a&service=b' });
    t.state.toggleService('c');
    expect(t.state.filters.services).toEqual(['c']);
    t.state.toggleService('c');
    expect(t.state.filters.services).toEqual([]);
  });

  it('excludeService selects every other value', () => {
    const t = make();
    t.state.excludeService('b', ['a', 'b', 'c']);
    expect(t.state.filters.services).toEqual(['a', 'c']);
  });

  it('a facet toggle resets page to 1', () => {
    const t = make({ qs: '?page=3' });
    t.state.toggleService('a');
    expect(t.state.filters.page).toBe(1);
    t.state.patch({ page: 4 });
    expect(t.state.filters.page).toBe(4);
    t.state.toggleStatus('errors');
    expect(t.state.filters.page).toBe(1);
  });

  it('toggleRootOperation and toggleStatus set then clear', () => {
    const t = make();
    t.state.toggleRootOperation('GET /a');
    expect(t.state.filters.rootOperation).toBe('GET /a');
    t.state.toggleRootOperation('GET /a');
    expect(t.state.filters.rootOperation).toBeUndefined();
    t.state.toggleStatus('errors');
    expect(t.state.filters.status).toBe('errors');
    t.state.toggleStatus('errors');
    expect(t.state.filters.status).toBeUndefined();
    t.state.toggleStatus('ok');
    t.state.toggleStatus('errors');
    expect(t.state.filters.status).toBe('errors');
  });

  it('filterCount counts chips and clearFilters keeps tab, sort and size', () => {
    const t = make({ qs: '?service=a&rootOperation=x&status=ok&minDuration=5&tab=operations&sortBy=duration&size=100' });
    expect(t.state.filterCount).toBe(4);
    t.state.clearFilters();
    expect(t.state.filterCount).toBe(0);
    expect(t.state.filters.tab).toBe('operations');
    expect(t.state.filters.sortBy).toBe('duration');
    expect(t.state.filters.pageSize).toBe(100);
  });

  it('clearFilters also clears the saved view id', () => {
    const t = make({ qs: '?view=sv1&status=ok' });
    t.state.clearFilters();
    expect(t.state.filters.viewId).toBeUndefined();
  });

  it('pageOutOfRange is true past the last page', () => {
    expect(make({ qs: '?page=999', total: 43 }).state.pageOutOfRange).toBe(true);
    expect(make({ qs: '?page=1', total: 43 }).state.pageOutOfRange).toBe(false);
    expect(make({ qs: '?page=1', total: 0 }).state.pageOutOfRange).toBe(false);
    expect(make({ qs: '?page=2', total: 51 }).state.pageOutOfRange).toBe(false);
  });
});

describe('trace list state: peek and focus', () => {
  it('peek writes and removes the param without changing the page', () => {
    const t = make({ qs: '?page=2' });
    t.state.peek('t2');
    expect(t.state.peekId).toBe('t2');
    expect(t.state.filters.page).toBe(2);
    t.state.peek(null);
    expect(t.state.peekId).toBeNull();
    expect(t.url().searchParams.has('peek')).toBe(false);
  });

  it('moveFocus starts at the first row and clamps at both ends', () => {
    const t = make();
    expect(t.state.focusedId).toBeNull();
    t.state.moveFocus(-1);
    expect(t.state.focusedId).toBe('t1');
    t.state.moveFocus(1);
    t.state.moveFocus(1);
    t.state.moveFocus(1);
    expect(t.state.focusedId).toBe('t3');
    t.state.moveFocus(-1);
    t.state.moveFocus(-1);
    t.state.moveFocus(-1);
    expect(t.state.focusedId).toBe('t1');
  });

  it('moveFocus from the first move with delta 1 starts at the first row', () => {
    const t = make();
    t.state.moveFocus(1);
    expect(t.state.focusedId).toBe('t1');
  });

  it('moveFocus on an empty list stays null', () => {
    const t = make({ ids: [] });
    t.state.moveFocus(1);
    expect(t.state.focusedId).toBeNull();
  });

  it('focus sets the id', () => {
    const t = make();
    t.state.focus('t2');
    expect(t.state.focusedId).toBe('t2');
    t.state.focus(null);
    expect(t.state.focusedId).toBeNull();
  });
});

describe('trace list state: step', () => {
  it('moves within the page', () => {
    const t = make({ qs: '?peek=t2' });
    expect(t.state.step(1)).toEqual({ kind: 'row', traceId: 't3' });
    expect(t.state.step(-1)).toEqual({ kind: 'row', traceId: 't1' });
  });

  it('with no peeked row step returns the first row', () => {
    expect(make().state.step(1)).toEqual({ kind: 'row', traceId: 't1' });
    expect(make().state.step(-1)).toEqual({ kind: 'row', traceId: 't1' });
    expect(make({ qs: '?peek=gone' }).state.step(1)).toEqual({ kind: 'row', traceId: 't1' });
    expect(make({ ids: [] }).state.step(1)).toEqual({ kind: 'none' });
  });

  it('crosses to the next page at the last row, then picks the first row', () => {
    const t = make({ qs: '?page=2&peek=t3', total: 130 });
    expect(t.state.step(1)).toEqual({ kind: 'page', page: 3, then: 'first' });
    expect(t.state.pending).toBe('first');
    t.state.patch({ page: 3 });
    t.setRows(['n1', 'n2']);
    expect(t.state.applyPending()).toBe('n1');
    expect(t.state.pending).toBeNull();
  });

  it('crosses to the previous page at the first row, then picks the last row', () => {
    const t = make({ qs: '?page=2&peek=t1', total: 130 });
    expect(t.state.step(-1)).toEqual({ kind: 'page', page: 1, then: 'last' });
    t.state.patch({ page: 1 });
    t.setRows(['p1', 'p2', 'p3']);
    expect(t.state.applyPending()).toBe('p3');
  });

  it('applyPending ignores stale rows and waits for the target page', () => {
    const t = make({ qs: '?page=1&peek=t3', total: 130 });
    expect(t.state.applyPending()).toBeNull();
    t.state.step(1);
    // still on page 1: nothing resolves
    expect(t.state.applyPending()).toBeNull();
    t.state.patch({ page: 2 });
    // on page 2 but the old rows are still shown
    expect(t.state.applyPending()).toBeNull();
    expect(t.state.pending).toBe('first');
    t.setRows([]);
    expect(t.state.applyPending()).toBeNull();
    t.setRows(['n1', 'n2']);
    expect(t.state.applyPending()).toBe('n1');
    expect(t.state.applyPending()).toBeNull();
  });

  it('closing the peek cancels a pending step', () => {
    const t = make({ qs: '?page=1&peek=t3', total: 130 });
    t.state.step(1);
    t.state.peek(null);
    expect(t.state.pending).toBeNull();
    t.state.patch({ page: 2 });
    t.setRows(['n1']);
    expect(t.state.applyPending()).toBeNull();
  });

  it('a filter change or clearFilters cancels a pending step', () => {
    const a = make({ qs: '?page=1&peek=t3', total: 130 });
    a.state.step(1);
    a.state.toggleStatus('errors');
    expect(a.state.pending).toBeNull();
    const b = make({ qs: '?page=1&peek=t3', total: 130 });
    b.state.step(1);
    b.state.clearFilters();
    expect(b.state.pending).toBeNull();
  });

  it('does nothing at the first row of page 1 and the last row of the last page', () => {
    expect(make({ qs: '?peek=t1', total: 130 }).state.step(-1)).toEqual({ kind: 'none' });
    const last = make({ qs: '?page=3&peek=t3', total: 130 });
    expect(last.state.step(1)).toEqual({ kind: 'none' });
    expect(last.state.pending).toBeNull();
  });
});
