import { describe, it, expect } from 'vitest';
import type { SpanRecord } from '$lib/api/traces';
import { buildSpanTree } from './trace-tree';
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
function rowsOf(roots: ReturnType<typeof buildSpanTree>, collapsed = new Set<string>(), merges = new Set<string>()) {
  return displayRows(roots, collapsed, merges, spanTimings(roots));
}

describe('spanTimings', () => {
  it('subtracts the union of overlapping children', () => {
    const { timings } = analyse([sp('p', null, 0, 100), sp('a', 'p', 10, 40), sp('b', 'p', 30, 60)]);
    expect(timings.get('p')).toEqual({ start: 0, end: 100, duration: 100, self: 50 });
  });

  it('clips a child that overflows the parent', () => {
    const { timings } = analyse([sp('p', null, 0, 100), sp('c', 'p', 80, 150)]);
    expect(timings.get('p')!.self).toBe(80);
  });

  it('never goes below zero', () => {
    const { timings } = analyse([sp('p', null, 10, 20), sp('c', 'p', 0, 100)]);
    expect(timings.get('p')!.self).toBe(0);
  });

  it('falls back to start plus duration when end_time is invalid', () => {
    const { timings } = analyse([sp('p', null, 1000, 1000, { end_time: 'nope', duration_ms: 50 })]);
    expect(timings.get('p')).toMatchObject({ start: 1000, end: 1050, duration: 50 });
  });

  it('never reports a negative duration', () => {
    const { timings } = analyse([sp('p', null, 100, 50)]);
    expect(timings.get('p')!.duration).toBe(0);
  });
});

describe('criticalPath', () => {
  it('walks back through the latest ending children', () => {
    const { cp } = analyse([sp('p', null, 0, 100), sp('A', 'p', 0, 30), sp('B', 'p', 20, 90)]);
    expect(cp.ids).toEqual(new Set(['p', 'B', 'A']));
    expect(cp.time.get('p')).toBe(10);
    expect(cp.time.get('B')).toBe(70);
    expect(cp.time.get('A')).toBe(20);
  });

  it('recurses into the chosen child', () => {
    const { cp } = analyse([sp('p', null, 0, 100), sp('c', 'p', 0, 100), sp('g', 'c', 20, 60)]);
    expect(cp.time.get('c')).toBe(60);
    expect(cp.time.get('g')).toBe(40);
    expect(cp.time.get('p')).toBe(0);
  });

  it('picks the longest root', () => {
    const { cp } = analyse([sp('short', null, 0, 10), sp('long', null, 0, 500)]);
    expect([...cp.ids]).toEqual(['long']);
  });

  it('returns an empty path for no spans', () => {
    const cp = criticalPath([], new Map());
    expect(cp.ids.size).toBe(0);
  });

  it('terminates on zero duration spans, identical times and overflowing children', () => {
    const { cp, timings } = analyse([
      sp('p', null, 100, 200),
      sp('z', 'p', 150, 150),
      sp('i1', 'p', 120, 180),
      sp('i2', 'p', 120, 180),
      sp('early', 'p', 50, 130),
      sp('late', 'p', 170, 400),
    ]);
    const total = [...cp.time.values()].reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(timings.get('p')!.duration);
    expect(cp.ids.has('p')).toBe(true);
  });

  it('handles 10,000 sequential children under one parent quickly', () => {
    const n = 10_000;
    const spans = [sp('p', null, 0, n * 10)];
    for (let i = 0; i < n; i++) spans.push(sp(`c${i}`, 'p', i * 10, i * 10 + 10));
    const roots = buildSpanTree(spans);
    const timings = spanTimings(roots);
    const t0 = performance.now();
    const cp = criticalPath(roots, timings);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(500);
    expect(cp.ids.size).toBe(n + 1);
    expect([...cp.time.values()].reduce((a, b) => a + b, 0)).toBe(n * 10);
    expect(cp.time.get('c0')).toBe(10);
    expect(cp.time.get('p')).toBe(0);
  });

  it('picks the same spans as before on overlapping fan-out', () => {
    // Children ending at or after the cursor tie on their clipped end: the earliest start wins.
    const { cp } = analyse([
      sp('p', null, 0, 100),
      sp('a', 'p', 10, 100),
      sp('b', 'p', 5, 120),
      sp('c', 'p', 0, 4),
      sp('d', 'p', 2, 3),
    ]);
    expect(cp.ids).toEqual(new Set(['p', 'b', 'c']));
    expect(cp.time.get('b')).toBe(95);
    expect(cp.time.get('c')).toBe(4);
    expect(cp.time.get('p')).toBe(1);
  });

  it('critical time of a trace sums to the root duration when children are inside it', () => {
    const { cp } = analyse([sp('p', null, 0, 100), sp('A', 'p', 0, 30), sp('B', 'p', 20, 90)]);
    expect([...cp.time.values()].reduce((a, b) => a + b, 0)).toBe(100);
  });
});

describe('serviceShares', () => {
  it('sums self time per service sorted descending', () => {
    const { roots, timings } = analyse([
      sp('p', null, 0, 100, { service_name: 'a' }),
      sp('c', 'p', 0, 60, { service_name: 'b' }),
    ]);
    const shares = serviceShares(roots, timings);
    expect(shares.map((s) => s.service)).toEqual(['b', 'a']);
    expect(shares[0]).toMatchObject({ selfMs: 60, percent: 60 });
    expect(shares[1]).toMatchObject({ selfMs: 40, percent: 40 });
  });

  it('returns percent 0 and no NaN on a zero duration trace', () => {
    const { roots, timings } = analyse([sp('p', null, 5, 5)]);
    const shares = serviceShares(roots, timings);
    expect(shares).toHaveLength(1);
    expect(shares[0].percent).toBe(0);
    expect(Number.isNaN(shares[0].percent)).toBe(false);
  });
});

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

describe('traceStats', () => {
  it('groups by service and sums match the totals', () => {
    const { roots, timings, cp } = analyse([
      sp('p', null, 0, 100, { service_name: 'a' }),
      sp('c', 'p', 0, 60, { service_name: 'b', status_code: 'ERROR' }),
      sp('d', 'p', 60, 80, { service_name: 'b' }),
    ]);
    const rows = traceStats(roots, timings, cp, 'service');
    const b = rows.find((r) => r.key === 'b')!;
    expect(b).toMatchObject({ count: 2, errors: 1, totalMs: 80, selfMs: 80 });
    expect(rows.reduce((s, r) => s + r.count, 0)).toBe(3);
    expect(rows.reduce((s, r) => s + r.selfMs, 0)).toBe(100);
    expect(rows.reduce((s, r) => s + r.criticalMs, 0)).toBe(100);
  });

  it('groups by operation, kind and status', () => {
    const { roots, timings, cp } = analyse([
      sp('p', null, 0, 100, { operation_name: 'GET /', kind: 'SERVER', status_code: null }),
      sp('c', 'p', 0, 10, { operation_name: 'db', kind: 'CLIENT', status_code: 'OK' }),
    ]);
    expect(traceStats(roots, timings, cp, 'operation').map((r) => r.key).sort()).toEqual(['GET /', 'db']);
    expect(traceStats(roots, timings, cp, 'kind').map((r) => r.key).sort()).toEqual(['CLIENT', 'SERVER']);
    expect(traceStats(roots, timings, cp, 'status').map((r) => r.key).sort()).toEqual(['OK', 'UNSET']);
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
