import { describe, it, expect } from 'vitest';
import { buildSpanTree, type TraceSpanLike } from './trace-tree.js';
import { spanTimings, criticalPath, serviceShares, traceStats } from './trace-analysis.js';

type SpanRecord = TraceSpanLike & { trace_id: string };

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
    ...extra,
  };
}

function analyse(spans: SpanRecord[]) {
  const roots = buildSpanTree(spans);
  const timings = spanTimings(roots);
  return { roots, timings, cp: criticalPath(roots, timings) };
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
    const shares = serviceShares(roots, timings);
    const stats = traceStats(roots, timings, cp, 'service');
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(cp.ids.size).toBe(n);
    expect(shares[0].selfMs).toBe(2 * n);
    expect(stats[0].count).toBe(n);
  });
});

describe('cyclic input', () => {
  it('analysis handles a parent cycle', () => {
    const { roots, timings, cp } = analyse([sp('a', 'b', 0, 10), sp('b', 'a', 0, 20)]);
    expect(roots).toHaveLength(2);
    expect(cp.ids.has('b')).toBe(true);
    expect(timings.size).toBe(2);
  });
});

describe('Date and ISO string inputs', () => {
  // Millisecond precision must survive: Date.parse(date) would go through toString and drop it.
  const base = [
    sp('p', null, 1000.0 + 123, 1000 + 923, { service_name: 'a' }),
    sp('c1', 'p', 1000 + 223, 1000 + 523, { service_name: 'b' }),
    sp('c2', 'p', 1000 + 423, 1000 + 823, { service_name: 'c' }),
  ];
  const asDates = base.map((s) => ({
    ...s,
    start_time: new Date(s.start_time),
    end_time: new Date(s.end_time),
  }));

  it('gives identical timings, critical path and service shares', () => {
    const a = analyse(base);
    const b = analyse(asDates);
    expect([...b.timings]).toEqual([...a.timings]);
    expect(a.timings.get('p')!.start % 1000).not.toBe(0);
    expect([...b.cp.time]).toEqual([...a.cp.time]);
    expect([...b.cp.ids]).toEqual([...a.cp.ids]);
    expect(serviceShares(b.roots, b.timings)).toEqual(serviceShares(a.roots, a.timings));
  });

  it('sorts a tree built from Date values by start time', () => {
    const tree = buildSpanTree([...asDates].reverse());
    expect(tree[0].children.map((c) => c.span_id)).toEqual(['c1', 'c2']);
  });
});
