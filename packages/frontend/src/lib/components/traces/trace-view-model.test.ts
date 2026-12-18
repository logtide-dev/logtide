import { describe, it, expect } from 'vitest';
import { parseTraceFilters } from '$lib/utils/trace-filters';
import type { TraceViewState } from '@logtide/shared';
import { viewStateFromPage, applyViewState, isViewEdited } from './trace-view-model';

const base = () => parseTraceFilters(new URL('http://x/dashboard/traces'));
const preset = { kind: 'preset', preset: '24h' } as const;

describe('viewStateFromPage', () => {
  it('stores a preset range as range', () => {
    expect(viewStateFromPage(base(), preset)).toEqual({ range: '24h' });
  });

  it('stores from and to for a custom range', () => {
    const state = viewStateFromPage(base(), {
      kind: 'custom',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T00:00:00.000Z',
    });
    expect(state).toEqual({ from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' });
    expect('range' in state).toBe(false);
  });

  it('stores filters and sort but not page, peek, size or project', () => {
    const url = new URL(
      'http://x/?service=checkout&rootOperation=POST%20%2Fpay&operation=db&status=errors&minDuration=10&maxDuration=500' +
        '&attr=http.status:500&sortBy=duration&sortOrder=asc&tab=operations&page=3&peek=t1&size=100&view=v9&project=p1',
    );
    const state = viewStateFromPage(parseTraceFilters(url), preset);
    expect(state).toEqual({
      services: ['checkout'],
      rootOperation: 'POST /pay',
      operation: 'db',
      status: 'errors',
      minDuration: 10,
      maxDuration: 500,
      attr: 'http.status:500',
      sortBy: 'duration',
      sortOrder: 'asc',
      tab: 'operations',
      range: '24h',
    });
    for (const key of ['page', 'peek', 'size', 'pageSize', 'project', 'viewId']) expect(key in state).toBe(false);
  });

  it('leaves out defaults so an untouched page is just the range', () => {
    const state = viewStateFromPage(parseTraceFilters(new URL('http://x/?sortBy=start_time&sortOrder=desc&tab=traces')), preset);
    expect(state).toEqual({ range: '24h' });
  });
});

describe('applyViewState', () => {
  it('round trips what viewStateFromPage stored', () => {
    const url = new URL('http://x/?service=a&service=b&status=ok&sortBy=duration&tab=map&minDuration=5');
    const filters = parseTraceFilters(url);
    const state = viewStateFromPage(filters, preset);
    const applied = applyViewState(state);
    expect(applied.range).toEqual(preset);
    const next = { ...filters, ...applied.filters };
    expect(viewStateFromPage(next as typeof filters, applied.range ?? preset)).toEqual(state);
  });

  it('keeps every selected service', () => {
    const state = viewStateFromPage(parseTraceFilters(new URL('http://x/?service=a&service=b')), preset);
    expect(state.services).toEqual(['a', 'b']);
    expect(applyViewState(state).filters.services).toEqual(['a', 'b']);
  });

  it('resets filters the view does not carry', () => {
    const { filters, range } = applyViewState({ services: ['a'] });
    expect(filters).toMatchObject({
      services: ['a'],
      operation: undefined,
      rootOperation: undefined,
      status: undefined,
      minDuration: undefined,
      maxDuration: undefined,
      attr: undefined,
      sortBy: 'start_time',
      sortOrder: 'desc',
      tab: 'traces',
      page: 1,
      peek: undefined,
    });
    expect(range).toBeNull();
  });

  it('maps a custom window to a custom range', () => {
    const { range } = applyViewState({ from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' });
    expect(range).toEqual({ kind: 'custom', from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' });
  });

  it('keeps an empty service list for a view without a service', () => {
    expect(applyViewState({}).filters.services).toEqual([]);
  });
});

describe('isViewEdited', () => {
  const saved: TraceViewState = { services: ['a'], sortBy: 'duration', range: '24h' };

  it('is false for the same state in another key order', () => {
    expect(isViewEdited(saved, { range: '24h', sortBy: 'duration', services: ['a'] })).toBe(false);
  });

  it('treats undefined as missing', () => {
    expect(isViewEdited(saved, { ...saved, status: undefined })).toBe(false);
  });

  it('ignores service order and an empty service list', () => {
    expect(isViewEdited({ services: ['a', 'b'] }, { services: ['b', 'a'] })).toBe(false);
    expect(isViewEdited({ range: '24h' }, { services: [], range: '24h' })).toBe(false);
  });

  it('is true when a service is added or removed', () => {
    expect(isViewEdited({ services: ['a', 'b'] }, { services: ['a'] })).toBe(true);
    expect(isViewEdited({ services: ['a'] }, { services: ['a', 'b'] })).toBe(true);
    expect(isViewEdited({ services: ['a'] }, {})).toBe(true);
  });

  it('treats default sort and tab as missing', () => {
    expect(isViewEdited({ range: '24h' }, { range: '24h', sortBy: 'start_time', sortOrder: 'desc', tab: 'traces' })).toBe(false);
  });

  it('is true for a changed sort', () => {
    expect(isViewEdited(saved, { ...saved, sortOrder: 'asc' })).toBe(true);
  });

  it('is true for an added or removed filter and a changed range', () => {
    expect(isViewEdited(saved, { ...saved, status: 'errors' })).toBe(true);
    expect(isViewEdited(saved, { sortBy: 'duration', range: '24h' })).toBe(true);
    expect(isViewEdited(saved, { ...saved, range: '7d' })).toBe(true);
  });
});

describe('analyze keys', () => {
  const analyze = new URL(
    'http://x/?tab=analyze&gb=service&gb=attr:http.route&measure=p95&viz=table&kind=SERVER&spans=1&span=s1',
  );

  it('never reach a saved view, so a view is not edited by them', () => {
    const plain = viewStateFromPage(base(), preset);
    const withAnalyze = viewStateFromPage(parseTraceFilters(analyze), preset);
    expect(withAnalyze).toEqual(plain);
    expect(isViewEdited(plain, withAnalyze)).toBe(false);
  });

  it('keep the span filters of the page like any other filter', () => {
    const url = new URL(`${analyze.href}&service=api&attr=a:b`);
    expect(viewStateFromPage(parseTraceFilters(url), preset)).toEqual({ services: ['api'], attr: 'a:b', range: '24h' });
  });
});
