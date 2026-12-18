import { describe, it, expect } from 'vitest';
import type { SpanRecord } from '$lib/api/traces';
import { compareTraces, REPEAT_GROUP_THRESHOLD } from './trace-compare';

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

const op = (name: string, service = 'svc'): Partial<SpanRecord> => ({ operation_name: name, service_name: service });

/** Same trace shape, different span ids (as two real traces would have). */
function renamed(spans: SpanRecord[], prefix: string): SpanRecord[] {
  return spans.map((s) => ({
    ...s,
    span_id: prefix + s.span_id,
    parent_span_id: s.parent_span_id ? prefix + s.parent_span_id : null,
  }));
}

const base = () => [
  sp('r', null, 0, 100, op('root')),
  sp('a', 'r', 0, 40, op('auth')),
  sp('b', 'r', 40, 90, op('db')),
  sp('c', 'b', 50, 70, op('query')),
];

describe('compareTraces', () => {
  it('matches identical traces row for row', () => {
    const cmp = compareTraces(base(), renamed(base(), 'x'));
    expect(cmp.rows.map((r) => r.operation)).toEqual(['root', 'auth', 'db', 'query']);
    expect(cmp.rows.every((r) => r.presence === 'both' && !r.changed && !r.statusChanged)).toBe(true);
    expect(cmp.rows.every((r) => r.durationDeltaMs === 0 && r.selfDeltaMs === 0)).toBe(true);
    expect(cmp.rows.map((r) => r.depth)).toEqual([0, 1, 1, 2]);
    expect(cmp.sameTrace).toBe(false);
    expect(cmp.totals).toEqual({ durationA: 100, durationB: 100, spansA: 4, spansB: 4, errorsA: 0, errorsB: 0 });
    expect(new Set(cmp.rows.map((r) => r.key)).size).toBe(4);
  });

  it('compares a trace with itself as the same trace', () => {
    const cmp = compareTraces(base(), base());
    expect(cmp.sameTrace).toBe(true);
    expect(cmp.rows.every((r) => r.presence === 'both' && !r.changed)).toBe(true);
    expect(cmp.rows.every((r) => r.durationDeltaMs === 0 && r.selfDeltaMs === 0)).toBe(true);
    expect(cmp.services.every((s) => s.deltaMs === 0)).toBe(true);
  });

  it('marks an extra child in B, with its subtree, as B only', () => {
    const b = [...renamed(base(), 'x'), sp('xn', 'xr', 90, 99, op('cache')), sp('xn2', 'xn', 91, 95, op('redis'))];
    const cmp = compareTraces(base(), b);
    const added = cmp.rows.filter((r) => r.presence === 'b');
    expect(added.map((r) => r.operation)).toEqual(['cache', 'redis']);
    expect(added[0].a).toBeNull();
    expect(added[0].b).not.toBeNull();
    expect(added.every((r) => r.changed && r.durationDeltaMs === null)).toBe(true);
    // B only rows come after the matched siblings at the same depth
    expect(cmp.rows.map((r) => r.operation)).toEqual(['root', 'auth', 'db', 'query', 'cache', 'redis']);
  });

  it('marks a removed child as A only', () => {
    const b = renamed(base().filter((s) => s.span_id !== 'a'), 'x');
    const cmp = compareTraces(base(), b);
    const removed = cmp.rows.filter((r) => r.presence === 'a');
    expect(removed.map((r) => r.operation)).toEqual(['auth']);
    expect(removed[0].changed).toBe(true);
  });

  it('matches same-key siblings by occurrence and leaves the extra one as B only', () => {
    const kids = (p: string, n: number) =>
      Array.from({ length: n }, (_, i) => sp(`${p}k${i}`, `${p}r`, i * 10, i * 10 + 5, op('call')));
    // Give each a child so they are not leaves (no repeat group).
    const withKids = (p: string, n: number) => [
      sp(`${p}r`, null, 0, 100, op('root')),
      ...kids(p, n),
      ...kids(p, n).map((k) => sp(`${k.span_id}c`, k.span_id, Date.parse(k.start_time), Date.parse(k.start_time) + 1, op('leaf'))),
    ];
    const cmp = compareTraces(withKids('a', 3), withKids('b', 4));
    const calls = cmp.rows.filter((r) => r.operation === 'call');
    expect(calls.map((r) => r.presence)).toEqual(['both', 'both', 'both', 'b']);
    expect(calls[0].a!.spanId).toBe('ak0');
    expect(calls[0].b!.spanId).toBe('bk0');
    expect(calls[2].a!.spanId).toBe('ak2');
    expect(calls[3].b!.spanId).toBe('bk3');
  });

  it('turns six and seven same-key leaf siblings into one repeat group', () => {
    const t = (p: string, n: number) => [
      sp(`${p}r`, null, 0, 1000, op('root')),
      ...Array.from({ length: n }, (_, i) => sp(`${p}${i}`, `${p}r`, i * 10, i * 10 + (p === 'a' ? 5 : 6), op('q'))),
    ];
    expect(REPEAT_GROUP_THRESHOLD).toBe(5);
    const cmp = compareTraces(t('a', 6), t('b', 7));
    expect(cmp.rows).toHaveLength(2);
    const g = cmp.rows[1];
    expect(g.group).toEqual({ countA: 6, countB: 7, totalMsA: 30, totalMsB: 42 });
    expect(g.presence).toBe('both');
    expect(g.durationDeltaMs).toBe(12);
    expect(g.changed).toBe(true);
  });

  it('groups repeated leaves regardless of adjacency and keeps a group unchanged when counts and totals match', () => {
    const t = (p: string) => [
      sp(`${p}r`, null, 0, 1000, op('root')),
      ...Array.from({ length: 5 }, (_, i) => sp(`${p}q${i}`, `${p}r`, i * 100, i * 100 + 5, op('q'))),
      sp(`${p}x`, `${p}r`, 250, 260, op('other')),
    ];
    const cmp = compareTraces(t('a'), t('b'));
    expect(cmp.rows.map((r) => r.operation)).toEqual(['root', 'q', 'other']);
    expect(cmp.rows[1].group).not.toBeNull();
    expect(cmp.rows.every((r) => !r.changed)).toBe(true);
  });

  it('matches reordered siblings of different keys', () => {
    const a = [sp('r', null, 0, 100, op('root')), sp('x', 'r', 0, 10, op('one')), sp('y', 'r', 20, 30, op('two'))];
    const b = [sp('r2', null, 0, 100, op('root')), sp('y2', 'r2', 0, 10, op('two')), sp('x2', 'r2', 20, 30, op('one'))];
    const cmp = compareTraces(a, b);
    expect(cmp.rows.map((r) => [r.operation, r.presence])).toEqual([
      ['root', 'both'],
      ['one', 'both'],
      ['two', 'both'],
    ]);
    expect(cmp.rows.some((r) => r.changed)).toBe(false);
  });

  it('does not match the same operation under a different service', () => {
    const a = [sp('r', null, 0, 100, op('root')), sp('x', 'r', 0, 10, op('call', 'billing'))];
    const b = [sp('r2', null, 0, 100, op('root')), sp('x2', 'r2', 0, 10, op('call', 'search'))];
    const cmp = compareTraces(a, b);
    expect(cmp.rows.map((r) => r.presence)).toEqual(['both', 'a', 'b']);
  });

  it('flags an error on one side only', () => {
    const b = renamed(base(), 'x').map((s) => (s.span_id === 'xa' ? { ...s, status_code: 'ERROR' as const } : s));
    const cmp = compareTraces(base(), b);
    const auth = cmp.rows.find((r) => r.operation === 'auth')!;
    expect(auth.statusChanged).toBe(true);
    expect(auth.changed).toBe(true);
    expect(auth.b!.error).toBe(true);
    expect(auth.a!.error).toBe(false);
    expect(cmp.totals.errorsA).toBe(0);
    expect(cmp.totals.errorsB).toBe(1);
    // an error on both sides is not a status change
    const both = compareTraces(b, renamed(b, 'y'));
    expect(both.rows.find((r) => r.operation === 'auth')!.statusChanged).toBe(false);
  });

  it('applies the duration threshold of 10 percent, at least 1 ms', () => {
    const t = (p: string, d: number) => [sp(`${p}r`, null, 0, 1000, op('root')), sp(`${p}c`, `${p}r`, 0, d, op('work'))];
    const big = compareTraces(t('a', 100), t('b', 150)).rows.find((r) => r.operation === 'work')!;
    expect(big.durationDeltaMs).toBe(50);
    expect(big.changed).toBe(true);
    const small = compareTraces(t('a', 100), t('b', 101)).rows.find((r) => r.operation === 'work')!;
    expect(small.durationDeltaMs).toBe(1);
    expect(small.changed).toBe(false);
    const faster = compareTraces(t('a', 100), t('b', 50)).rows.find((r) => r.operation === 'work')!;
    expect(faster.durationDeltaMs).toBe(-50);
    expect(faster.changed).toBe(true);
  });

  it('computes self time deltas and per service totals', () => {
    const a = [sp('r', null, 0, 100, op('root', 'web')), sp('c', 'r', 0, 60, op('db', 'pg'))];
    const b = [sp('r2', null, 0, 100, op('root', 'web')), sp('c2', 'r2', 0, 80, op('db', 'pg'))];
    const cmp = compareTraces(a, b);
    expect(cmp.rows[0].selfDeltaMs).toBe(-20);
    expect(cmp.services).toEqual([
      { service: 'pg', selfMsA: 60, selfMsB: 80, deltaMs: 20 },
      { service: 'web', selfMsA: 40, selfMsB: 20, deltaMs: -20 },
    ]);
  });

  it('compares two roots, as when a parent is missing', () => {
    const t = (p: string) => [
      sp(`${p}r`, null, 0, 100, op('root')),
      sp(`${p}o`, `${p}ghost`, 10, 50, op('orphan')),
    ];
    const cmp = compareTraces(t('a'), t('b'));
    expect(cmp.rows.map((r) => [r.operation, r.presence, r.depth])).toEqual([
      ['root', 'both', 0],
      ['orphan', 'both', 0],
    ]);
  });

  it('terminates on a parent cycle and compares its spans', () => {
    const t = (p: string) => [
      sp(`${p}a`, `${p}b`, 0, 10, op('one')),
      sp(`${p}b`, `${p}a`, 5, 20, op('two')),
    ];
    const cmp = compareTraces(t('x'), t('y'));
    expect(cmp.rows).toHaveLength(2);
    expect(cmp.rows.every((r) => r.presence === 'both')).toBe(true);
  });

  it('gives no rows for empty inputs', () => {
    const cmp = compareTraces([], []);
    expect(cmp.rows).toEqual([]);
    expect(cmp.services).toEqual([]);
    expect(cmp.totals).toEqual({ durationA: 0, durationB: 0, spansA: 0, spansB: 0, errorsA: 0, errorsB: 0 });
    const oneSided = compareTraces(base(), []);
    expect(oneSided.rows.every((r) => r.presence === 'a')).toBe(true);
    expect(oneSided.sameTrace).toBe(false);
  });

  it('compares a 10,000 span trace without quadratic behaviour', () => {
    const t = (p: string) => {
      const spans = [sp(`${p}r`, null, 0, 100000, op('root'))];
      for (let i = 0; i < 100; i++) {
        spans.push(sp(`${p}c${i}`, `${p}r`, i * 1000, i * 1000 + 900, op(`child-${i}`)));
        for (let j = 0; j < 99; j++) {
          spans.push(sp(`${p}c${i}g${j}`, `${p}c${i}`, i * 1000 + j, i * 1000 + j + 5, op(`leaf-${j}`)));
        }
      }
      return spans;
    };
    const a = t('a');
    const b = t('b');
    expect(a).toHaveLength(10_001);
    const t0 = performance.now();
    const cmp = compareTraces(a, b);
    // Takes about 100 ms alone; the budget is generous so a loaded machine does not fail it, and a quadratic walk still would.
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(cmp.rows).toHaveLength(10_001);
    expect(cmp.rows.some((r) => r.changed)).toBe(false);
  });

  it('handles a chain of 10,000 nested spans without overflowing the stack', () => {
    const t = (p: string) =>
      Array.from({ length: 10_000 }, (_, i) =>
        sp(`${p}${i}`, i === 0 ? null : `${p}${i - 1}`, i, 20_000 - i, op(`n${i}`))
      );
    const cmp = compareTraces(t('a'), t('b'));
    expect(cmp.rows).toHaveLength(10_000);
    expect(cmp.rows[9_999].depth).toBe(9_999);
  });
});

describe('compareTraces offsets', () => {
  it('gives each side its start relative to the start of its own trace', () => {
    const a = [sp('r', null, 1000, 1100, op('root')), sp('c', 'r', 1030, 1060, op('work'))];
    const b = [sp('r2', null, 5000, 5100, op('root')), sp('c2', 'r2', 5050, 5090, op('work'))];
    const work = compareTraces(a, b).rows[1];
    expect(work.a!.offsetMs).toBe(30);
    expect(work.b!.offsetMs).toBe(50);
  });
});
