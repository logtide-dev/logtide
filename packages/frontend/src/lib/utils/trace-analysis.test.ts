import { describe, it, expect } from 'vitest';
import type { SpanRecord } from '$lib/api/traces';
import { buildSpanTree, type SpanNode } from './trace-tree';
import {
  spanTimings,
  criticalPath,
  serviceShares,
  displayRows,
  ancestorsOf,
  missingParentIds,
  traceStats,
} from './trace-analysis';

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

function analyse(spans: SpanRecord[]) {
  const roots = buildSpanTree(spans);
  const timings = spanTimings(roots);
  return { roots, timings, cp: criticalPath(roots, timings) };
}

/** displayRows with the timings of the same roots. */
function rowsOf(roots: SpanNode[], collapsed = new Set<string>(), merges = new Set<string>()) {
  return displayRows(roots, collapsed, merges, spanTimings(roots));
}

describe('displayRows', () => {
  const leaves = (n: number, extra: (i: number) => Partial<SpanRecord> = () => ({})) =>
    Array.from({ length: n }, (_, i) => sp(`l${i}`, 'p', i * 10, i * 10 + 5, extra(i)));

  it('merges five identical leaf siblings into one row', () => {
    const { roots } = analyse([sp('p', null, 0, 100), ...leaves(5)]);
    const rows = rowsOf(roots, new Set(), new Set());
    expect(rows).toHaveLength(2);
    expect(rows[1].key).toBe('merge:l0');
    expect(rows[1].merged).toHaveLength(5);
    expect(rows[1].node.span_id).toBe('l0');
    expect(rows[1].depth).toBe(1);
    expect(rows[1].start).toBe(0);
    expect(rows[1].end).toBe(45);
  });

  it('does not merge four', () => {
    const { roots } = analyse([sp('p', null, 0, 100), ...leaves(4)]);
    const rows = rowsOf(roots, new Set(), new Set());
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.merged === null)).toBe(true);
  });

  it('splits a run at an ERROR span', () => {
    const { roots } = analyse([
      sp('p', null, 0, 100),
      ...leaves(6, (i) => (i === 2 ? { status_code: 'ERROR' } : {})),
    ]);
    const rows = rowsOf(roots, new Set(), new Set());
    // l0 l1 | l2 error | l3 l4 l5: no run reaches 5
    expect(rows).toHaveLength(7);
    expect(rows.every((r) => r.merged === null)).toBe(true);
  });

  it('does not merge spans with children or different operations', () => {
    const { roots } = analyse([
      sp('p', null, 0, 100),
      ...leaves(5, (i) => (i === 4 ? { operation_name: 'other' } : {})),
    ]);
    expect(rowsOf(roots, new Set(), new Set()).every((r) => r.merged === null)).toBe(true);
  });

  it('merges two runs separated by an ERROR span', () => {
    const { roots } = analyse([
      sp('p', null, 0, 100),
      ...Array.from({ length: 11 }, (_, i) =>
        sp(`l${i}`, 'p', i * 5, i * 5 + 2, i === 5 ? { status_code: 'ERROR' } : {})
      ),
    ]);
    const rows = rowsOf(roots, new Set(), new Set());
    expect(rows.map((r) => r.key)).toEqual(['p', 'merge:l0', 'l5', 'merge:l6']);
    expect(rows[1].merged).toHaveLength(5);
    expect(rows[3].merged).toHaveLength(5);
  });

  it('does not merge same operation siblings that have children', () => {
    const { roots } = analyse([
      sp('p', null, 0, 100),
      ...leaves(5),
      ...leaves(5).map((l, i) => sp(`k${i}`, l.span_id, i * 10, i * 10 + 1)),
    ]);
    const rows = rowsOf(roots, new Set(), new Set());
    expect(rows.every((r) => r.merged === null)).toBe(true);
    expect(rows).toHaveLength(11);
  });

  it('shows every member singly when a long run is expanded', () => {
    const { roots } = analyse([sp('p', null, 0, 100), ...leaves(7)]);
    const rows = rowsOf(roots, new Set(), new Set(['merge:l0']));
    expect(rows.map((r) => r.key)).toEqual(['p', 'l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6']);
    expect(rows.every((r) => r.merged === null)).toBe(true);
  });

  it('un-merges when the merge key is expanded', () => {
    const { roots } = analyse([sp('p', null, 0, 100), ...leaves(5)]);
    const rows = rowsOf(roots, new Set(), new Set(['merge:l0']));
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.merged === null)).toBe(true);
  });

  it('takes start and end from the timings', () => {
    const { roots } = analyse([sp('p', null, 0, 100), sp('c', 'p', 10, 20)]);
    const timings = new Map([
      ['p', { start: 1, end: 2, duration: 1, self: 1 }],
      ['c', { start: 3, end: 4, duration: 1, self: 1 }],
    ]);
    const rows = displayRows(roots, new Set(), new Set(), timings);
    expect(rows.map((r) => [r.key, r.start, r.end])).toEqual([['p', 1, 2], ['c', 3, 4]]);
  });

  it('hides the children of a collapsed span', () => {
    const { roots } = analyse([sp('p', null, 0, 100), sp('c', 'p', 0, 50), sp('g', 'c', 0, 10)]);
    expect(rowsOf(roots, new Set(['c']), new Set()).map((r) => r.key)).toEqual(['p', 'c']);
    expect(rowsOf(roots, new Set(), new Set()).map((r) => r.depth)).toEqual([0, 1, 2]);
  });
});

describe('ancestorsOf', () => {
  it('returns the chain from the root down to the parent', () => {
    const { roots } = analyse([sp('r', null, 0, 10), sp('m', 'r', 0, 10), sp('x', 'm', 0, 10)]);
    expect(ancestorsOf('x', roots)).toEqual(['r', 'm']);
    expect(ancestorsOf('r', roots)).toEqual([]);
    expect(ancestorsOf('nope', roots)).toEqual([]);
  });
});

describe('missingParentIds', () => {
  it('returns spans whose parent is set but absent', () => {
    const ids = missingParentIds([sp('a', null, 0, 1), sp('b', 'a', 0, 1), sp('c', 'ghost', 0, 1)]);
    expect([...ids]).toEqual(['c']);
  });
});
describe('deep traces', () => {
  it('walks a chain of 10,000 nested spans without overflowing the stack', () => {
    const n = 10_000;
    const spans = Array.from({ length: n }, (_, i) => sp(`s${i}`, i === 0 ? null : `s${i - 1}`, i, 2 * n - i));
    const t0 = performance.now();
    const { roots, timings, cp } = analyse(spans);
    const rows = rowsOf(roots);
    const shares = serviceShares(roots, timings);
    const stats = traceStats(roots, timings, cp, 'service');
    const ancestors = ancestorsOf(`s${n - 1}`, roots);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(1000);
    expect(rows).toHaveLength(n);
    expect(rows[n - 1].depth).toBe(n - 1);
    expect(cp.ids.size).toBe(n);
    expect(shares[0].selfMs).toBe(2 * n);
    expect(stats[0].count).toBe(n);
    expect(ancestors).toHaveLength(n - 1);
    expect(ancestors[0]).toBe('s0');
  });
});

describe('cyclic input', () => {
  it('analysis handles a parent cycle', () => {
    const { roots, timings, cp } = analyse([sp('a', 'b', 0, 10), sp('b', 'a', 0, 20)]);
    expect(roots).toHaveLength(2);
    expect(cp.ids.has('b')).toBe(true);
    expect(rowsOf(roots, new Set(), new Set())).toHaveLength(2);
    expect(timings.size).toBe(2);
  });
});
