import { describe, it, expect, beforeEach } from 'vitest';
import type { SpanRecord, TraceRecord } from '$lib/api/traces';
import {
  createTraceViewState,
  DOCK_STORAGE_KEY,
  PINS_STORAGE_PREFIX,
  SPAN_CAP,
} from './trace-view-state.svelte';

function sp(
  id: string,
  parent: string | null,
  start: number,
  end: number,
  extra: Partial<SpanRecord> = {}
): SpanRecord {
  return {
    span_id: id,
    trace_id: 't',
    parent_span_id: parent,
    service_name: 'svc',
    operation_name: 'op',
    start_time: new Date(start).toISOString(),
    end_time: new Date(end).toISOString(),
    duration_ms: end - start,
    kind: 'INTERNAL',
    status_code: 'OK',
    status_message: null,
    attributes: null,
    events: null,
    links: null,
    resource_attributes: null,
    scope_name: null,
    scope_version: null,
    ...extra,
  };
}

function make(spans: SpanRecord[], opts: { total?: number; projectId?: string; trace?: TraceRecord | null } = {}) {
  return createTraceViewState({
    spans: () => spans,
    trace: () => opts.trace ?? null,
    total: () => opts.total ?? spans.length,
    projectId: () => opts.projectId ?? 'p1',
  });
}

beforeEach(() => {
  localStorage.clear();
});

describe('clock skew', () => {
  it('builds the tree from adjusted times and keeps the raw ones', () => {
    const T = Date.parse('2026-12-20T10:00:00.000Z');
    const s = make([
      sp('web', null, T - 300_000, T - 299_950, { service_name: 'browser' }),
      sp('api', 'web', T, T + 40, { service_name: 'api' }),
    ]);
    expect(s.traceDuration).toBe(50);
    expect(s.clockSkew.count).toBe(1);
    const api = s.spans.find((x) => x.span_id === 'api')!;
    expect(api.clock_skew?.raw_start_time).toBe(new Date(T).toISOString());
    expect(s.timings.get('api')!.start).toBe(T - 300_000 + 5);
  });

  it('reports nothing for a consistent trace', () => {
    const s = make([sp('a', null, 0, 100), sp('b', 'a', 10, 50, { service_name: 'other' })]);
    expect(s.clockSkew.count).toBe(0);
    expect(s.traceDuration).toBe(100);
  });
});

describe('window', () => {
  const spans = [sp('r', null, 1000, 2000)];

  it('starts as the whole trace', () => {
    const s = make(spans);
    expect(s.traceStart).toBe(1000);
    expect(s.traceDuration).toBe(1000);
    expect(s.window).toEqual({ from: 0, to: 1000 });
  });

  it('clamps zoomTo into the trace', () => {
    const s = make(spans);
    s.zoomTo(-50, 5000);
    expect(s.window).toEqual({ from: 0, to: 1000 });
    s.zoomTo(900, 1200);
    expect(s.window.to).toBe(1000);
    expect(s.window.to - s.window.from).toBe(300);
  });

  it('enforces a minimum width of 1ms or duration / 10000', () => {
    const s = make(spans);
    s.zoomTo(500, 500.0001);
    expect(s.window.to - s.window.from).toBe(1);
    const long = make([sp('r', null, 0, 100_000_000)]);
    long.zoomTo(10, 11);
    expect(long.window.to - long.window.from).toBe(10_000);
  });

  it('zoomBy keeps the anchor in place and fit resets', () => {
    const s = make(spans);
    s.zoomBy(0.5, 250);
    expect(s.window).toEqual({ from: 125, to: 625 });
    s.zoomBy(0.5);
    expect(s.window.to - s.window.from).toBe(250);
    s.fit();
    expect(s.window).toEqual({ from: 0, to: 1000 });
  });

  it('pan moves the window and stops at the edges', () => {
    const s = make(spans);
    s.zoomTo(100, 200);
    s.pan(50);
    expect(s.window).toEqual({ from: 150, to: 250 });
    s.pan(10_000);
    expect(s.window).toEqual({ from: 900, to: 1000 });
    s.pan(-10_000);
    expect(s.window).toEqual({ from: 0, to: 100 });
  });

  it('every zoom method is a no-op with a zero duration trace', () => {
    const s = make([sp('r', null, 1000, 1000)]);
    expect(s.traceDuration).toBe(0);
    s.zoomTo(0, 10);
    s.zoomBy(0.5, 1);
    s.pan(5);
    expect(s.window).toEqual({ from: 0, to: 0 });
  });
});

describe('reveal and selection', () => {
  it('reveal opens collapsed ancestors', () => {
    const s = make([sp('r', null, 0, 100), sp('a', 'r', 10, 90), sp('b', 'a', 20, 80)]);
    s.collapseAll();
    expect(s.rows.map((r) => r.key)).toEqual(['r']);
    s.reveal('b');
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'a', 'b']);
  });

  it('reveal expands the merged row holding the id', () => {
    const kids = [1, 2, 3, 4, 5, 6].map((i) => sp(`c${i}`, 'r', i * 10, i * 10 + 5));
    const s = make([sp('r', null, 0, 100), ...kids]);
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'merge:c1']);
    s.reveal('c4');
    expect(s.expandedMerges.has('merge:c1')).toBe(true);
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
  });

  it('select of an unknown id sets null', () => {
    const s = make([sp('r', null, 0, 100)]);
    s.select('r');
    expect(s.selectedSpanId).toBe('r');
    s.select('nope');
    expect(s.selectedSpanId).toBeNull();
    s.select('r');
    s.select(null);
    expect(s.selectedSpanId).toBeNull();
  });

  it('toggle, expandAll and collapseAll replace the set', () => {
    const s = make([sp('r', null, 0, 100), sp('a', 'r', 10, 90), sp('b', 'a', 20, 80)]);
    const before = s.collapsed;
    s.toggle('a');
    expect(s.collapsed).not.toBe(before);
    expect(s.collapsed.has('a')).toBe(true);
    s.collapseAll();
    expect([...s.collapsed].sort()).toEqual(['a', 'r']);
    s.expandAll();
    expect(s.collapsed.size).toBe(0);
  });

  it('collapseLevel and expandLevel move the deepest level by one', () => {
    const s = make([sp('r', null, 0, 100), sp('a', 'r', 10, 90), sp('b', 'a', 20, 80), sp('c', 'b', 30, 70)]);
    expect(s.rows.map((r) => r.depth)).toEqual([0, 1, 2, 3]);
    s.collapseLevel();
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'a', 'b']);
    s.collapseLevel();
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'a']);
    s.expandLevel();
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'a', 'b']);
    s.expandLevel();
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'a', 'b', 'c']);
  });

  it('expandLevel opens the shallowest collapsed level when deeper rows are already open', () => {
    // r > a > a1 stays open while b (same depth as a) is collapsed: the deepest visible level is 2.
    const s = make([
      sp('r', null, 0, 100),
      sp('a', 'r', 10, 40),
      sp('a1', 'a', 15, 30),
      sp('b', 'r', 50, 90),
      sp('b1', 'b', 55, 80),
      sp('b2', 'b1', 60, 70),
    ]);
    s.toggle('b');
    s.toggle('b1');
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'a', 'a1', 'b']);
    s.expandLevel();
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'a', 'a1', 'b', 'b1']);
    s.expandLevel();
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'a', 'a1', 'b', 'b1', 'b2']);
  });

  it('handles a chain of 10,000 nested spans', () => {
    const n = 10_000;
    const chain = Array.from({ length: n }, (_, i) =>
      sp(`s${i}`, i === 0 ? null : `s${i - 1}`, i, 2 * n - i, i === n - 1 ? { status_code: 'ERROR' } : {})
    );
    const s = make(chain);
    const t0 = performance.now();
    expect(s.rows).toHaveLength(n);
    s.errorsOnly = true;
    expect(s.rows).toHaveLength(n);
    s.collapseAll();
    expect(s.rows).toHaveLength(1);
    s.reveal(`s${n - 1}`);
    expect(s.rows).toHaveLength(n);
    expect(s.critical.ids.size).toBe(n);
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it('expandAll leaves merged rows merged', () => {
    const kids = [1, 2, 3, 4, 5].map((i) => sp(`c${i}`, 'r', i * 10, i * 10 + 5));
    const s = make([sp('r', null, 0, 100), ...kids]);
    s.collapseAll();
    s.expandAll();
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'merge:c1']);
  });
});

describe('search', () => {
  const spans = [
    sp('r', null, 0, 100, { operation_name: 'GET /Checkout', attributes: { 'http.status_code': 503 } }),
    sp('a', 'r', 10, 50, { service_name: 'Payments', resource_attributes: { 'host.name': 'node-7' } }),
    sp('b', 'r', 60, 90, { attributes: { 'db.system': 'pg' } }),
  ];

  it('matches a numeric attribute value', () => {
    const s = make(spans);
    s.setQuery('503');
    expect(s.matches).toEqual(['r']);
  });

  it('matches operation, service, span id, keys and resource values, case-insensitively', () => {
    const s = make(spans);
    s.setQuery('checkout');
    expect(s.matches).toEqual(['r']);
    s.setQuery('PAYMENTS');
    expect(s.matches).toEqual(['a']);
    s.setQuery('db.sys');
    expect(s.matches).toEqual(['b']);
    s.setQuery('NODE-7');
    expect(s.matches).toEqual(['a']);
    s.setQuery('b');
    expect(s.matches).toContain('b');
    s.setQuery('');
    expect(s.matches).toEqual([]);
  });

  it('nextMatch and prevMatch wrap, select and reveal', () => {
    const s = make([...spans.slice(0, 1), sp('a', 'r', 10, 50, { operation_name: 'GET /Checkout' })]);
    s.setQuery('checkout');
    s.collapseAll();
    s.nextMatch();
    expect(s.selectedSpanId).toBe('r');
    s.nextMatch();
    expect(s.selectedSpanId).toBe('a');
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'a']);
    s.nextMatch();
    expect(s.selectedSpanId).toBe('r');
    s.prevMatch();
    expect(s.selectedSpanId).toBe('a');
  });
});

describe('services', () => {
  it('lists every service once, sorted', () => {
    const s = make([
      sp('r', null, 0, 100, { service_name: 'web' }),
      sp('a', 'r', 10, 50, { service_name: 'api' }),
      sp('b', 'r', 60, 90, { service_name: 'web' }),
    ]);
    expect(s.services).toEqual(['api', 'web']);
  });
});

describe('serviceOrder', () => {
  const spans = [
    sp('r', null, 0, 100, { service_name: 'web' }),
    sp('a', 'r', 10, 50, { service_name: 'zeta' }),
  ];

  function withProject(list: string[]) {
    return createTraceViewState({
      spans: () => spans,
      trace: () => null,
      total: () => spans.length,
      projectId: () => 'p1',
      projectServices: () => list,
    });
  }

  it('is the sorted trace services without a project list', () => {
    expect(make(spans).serviceOrder).toEqual(['web', 'zeta']);
  });

  it('follows projectServices first', () => {
    const s = withProject(['api', 'zeta', 'web']);
    expect(s.serviceOrder).toEqual(['api', 'zeta', 'web']);
    expect(s.services).toEqual(s.serviceOrder);
  });

  it('appends trace services missing from the project list', () => {
    expect(withProject(['zeta']).serviceOrder).toEqual(['zeta', 'web']);
  });
});

describe('errors', () => {
  const spans = [
    sp('r', null, 0, 100),
    sp('a', 'r', 10, 30, { status_code: 'ERROR' }),
    sp('ok', 'r', 35, 45),
    sp('b', 'r', 50, 70, { status_code: 'ERROR' }),
    sp('deep', 'ok', 36, 40),
  ];

  it('lists error ids in start order', () => {
    expect(make(spans).errorIds).toEqual(['a', 'b']);
  });

  it('nextError wraps around and prevError goes back', () => {
    const s = make(spans);
    s.nextError();
    expect(s.selectedSpanId).toBe('a');
    s.nextError();
    expect(s.selectedSpanId).toBe('b');
    s.nextError();
    expect(s.selectedSpanId).toBe('a');
    s.prevError();
    expect(s.selectedSpanId).toBe('b');
  });

  it('nextError from a non error span goes to the next error by time', () => {
    const s = make(spans);
    s.select('ok');
    s.nextError();
    expect(s.selectedSpanId).toBe('b');
    s.select('ok');
    s.prevError();
    expect(s.selectedSpanId).toBe('a');
  });

  it('errorsOnly keeps subtrees that contain an error', () => {
    const s = make(spans);
    s.errorsOnly = true;
    expect(s.rows.map((r) => r.key)).toEqual(['r', 'a', 'b']);
  });

  it('does nothing without errors', () => {
    const s = make([sp('r', null, 0, 10)]);
    s.nextError();
    s.prevError();
    expect(s.selectedSpanId).toBeNull();
  });
});

describe('persistence', () => {
  it('pin cap returns false on the 4th and unpin frees a slot', () => {
    const s = make([sp('r', null, 0, 10)]);
    expect(s.togglePin('a')).toBe(true);
    expect(s.togglePin('b')).toBe(true);
    expect(s.togglePin('c')).toBe(true);
    expect(s.togglePin('d')).toBe(false);
    expect(s.pinned).toEqual(['a', 'b', 'c']);
    expect(s.togglePin('a')).toBe(true);
    expect(s.pinned).toEqual(['b', 'c']);
    expect(s.togglePin('d')).toBe(true);
  });

  it('round trips pins per project', () => {
    const one = make([sp('r', null, 0, 10)], { projectId: 'p1' });
    one.togglePin('http.route');
    expect(JSON.parse(localStorage.getItem(PINS_STORAGE_PREFIX + 'p1')!)).toEqual(['http.route']);
    expect(make([sp('r', null, 0, 10)], { projectId: 'p1' }).pinned).toEqual(['http.route']);
    expect(make([sp('r', null, 0, 10)], { projectId: 'p2' }).pinned).toEqual([]);
  });

  it('ignores corrupt stored pins', () => {
    localStorage.setItem(PINS_STORAGE_PREFIX + 'p1', '{nope');
    expect(make([sp('r', null, 0, 10)]).pinned).toEqual([]);
  });

  it('round trips the dock', () => {
    const s = make([sp('r', null, 0, 10)]);
    expect(s.dock).toBe('right');
    s.dock = 'bottom';
    expect(localStorage.getItem(DOCK_STORAGE_KEY)).toBe('bottom');
    expect(make([sp('r', null, 0, 10)]).dock).toBe('bottom');
  });
});

describe('truncation', () => {
  it('is only true when the cap was reached and the total is larger', () => {
    const many = Array.from({ length: SPAN_CAP }, (_, i) => sp(`s${i}`, null, i, i + 1));
    expect(make(many, { total: SPAN_CAP + 5 }).truncated).toBe(true);
    expect(make(many, { total: SPAN_CAP }).truncated).toBe(false);
    const few = [sp('r', null, 0, 10)];
    expect(make(few, { total: 50 }).truncated).toBe(false);
    expect(make(few, { total: 50 }).total).toBe(50);
  });
});

describe('reset', () => {
  it('clears per trace state and keeps preferences and pins', () => {
    const s = make([sp('r', null, 1000, 2000), sp('c', 'r', 1100, 1200)]);
    s.zoomTo(100, 200);
    s.select('c');
    s.toggle('r');
    s.setQuery('op');
    s.serviceFilter = 'svc';
    s.criticalPathOn = true;
    s.togglePin('http.route');
    s.reset();
    expect(s.window).toEqual({ from: 0, to: 1000 });
    expect(s.selectedSpanId).toBeNull();
    expect(s.collapsed.size).toBe(0);
    expect(s.expandedMerges.size).toBe(0);
    expect(s.query).toBe('');
    expect(s.matchIndex).toBe(-1);
    expect(s.serviceFilter).toBeNull();
    expect(s.criticalPathOn).toBe(true);
    expect(s.pinned).toEqual(['http.route']);
  });
});
