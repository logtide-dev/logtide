import { describe, it, expect, vi } from 'vitest';
import { parseTraceFilters, type TraceUrlFilters } from '$lib/utils/trace-filters';
import { createAnalyzeState } from './analyze-state.svelte';

function setup(search = '') {
  let filters: TraceUrlFilters = parseTraceFilters(new URL(`http://localhost/dashboard/traces?tab=analyze${search}`));
  const patch = vi.fn((p: Partial<TraceUrlFilters>) => {
    filters = { ...filters, ...p };
  });
  const state = createAnalyzeState({ filters: () => filters, patch });
  return { state, patch, get: () => filters };
}

describe('createAnalyzeState', () => {
  it('reads dims, measure and viz from the filters', () => {
    const { state } = setup('&gb=service&gb=attr:http.route&measure=p95&viz=table');
    expect(state.dims).toEqual([{ field: 'service' }, { attribute: 'http.route' }]);
    expect(state.measure).toBe('p95');
    expect(state.viz).toBe('table');
  });

  it('setGroupBy writes the group by and nothing else', () => {
    const { state, patch } = setup('&attr=a:b');
    state.setGroupBy(['service', 'attr:http.route']);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledWith({ groupBy: ['service', 'attr:http.route'] });
  });

  it('setMeasure and setViz write their own key only', () => {
    const { state, patch } = setup();
    state.setMeasure('p99');
    state.setViz('heatmap');
    expect(patch).toHaveBeenNthCalledWith(1, { measure: 'p99' });
    expect(patch).toHaveBeenNthCalledWith(2, { viz: 'heatmap' });
  });

  it("applyGroup('filter') narrows to the group", () => {
    const { state, patch } = setup();
    state.applyGroup('filter', [{ field: 'service' }], ['api']);
    expect(patch).toHaveBeenCalledWith({ services: ['api'] });
  });

  it("applyGroup('exclude') adds a negated attribute clause", () => {
    const { state, patch } = setup('&attr=a:b');
    state.applyGroup('exclude', [{ attribute: 'http.route' }], ['/x']);
    const arg = patch.mock.calls[0][0] as Partial<TraceUrlFilters>;
    expect(arg.attr).toContain('-http.route');
    expect(arg.spansOpen).toBeUndefined();
  });

  it("applyGroup('view') filters and opens the span list", () => {
    const { state, patch } = setup();
    state.applyGroup('view', [{ field: 'service' }], ['api']);
    expect(patch).toHaveBeenCalledWith({ services: ['api'], spansOpen: true });
  });

  it('applyGroup does nothing when the group cannot be expressed', () => {
    const { state, patch } = setup();
    state.applyGroup('exclude', [{ field: 'service' }], ['api']);
    expect(patch).not.toHaveBeenCalled();
  });

  it('applyHeatmap sets the durations and opens the list', () => {
    const { state, patch } = setup();
    state.applyHeatmap({ from: new Date(0), to: new Date(1), minMs: 51, maxMs: 100 });
    expect(patch).toHaveBeenCalledWith({ minDuration: 51, maxDuration: 100, spansOpen: true });
  });

  it('applyHeatmap clears an open end', () => {
    const { state, patch } = setup();
    state.applyHeatmap({ from: new Date(0), to: new Date(1), minMs: null, maxMs: 5 });
    expect(patch).toHaveBeenCalledWith({ minDuration: undefined, maxDuration: 5, spansOpen: true });
  });
});
