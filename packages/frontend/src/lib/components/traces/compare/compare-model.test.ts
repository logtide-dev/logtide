import { describe, it, expect } from 'vitest';
import type { CompareRow, CompareSide } from '$lib/utils/trace-compare';
import { filterCompareRows, formatDelta, barGeometry } from './compare-model';

function side(error = false): CompareSide {
  return { spanId: 's', durationMs: 10, selfMs: 10, offsetMs: 0, error };
}

function row(depth: number, over: Partial<CompareRow> = {}): CompareRow {
  return {
    key: `k${Math.random()}`,
    depth,
    service: 'svc',
    operation: 'op',
    presence: 'both',
    a: side(),
    b: side(),
    group: null,
    durationDeltaMs: 0,
    selfDeltaMs: 0,
    statusChanged: false,
    changed: false,
    ...over,
  };
}

describe('filterCompareRows', () => {
  it('returns every row with the filters off', () => {
    const rows = [row(0), row(1)];
    expect(filterCompareRows(rows, { changedOnly: false, errorsOnly: false })).toEqual(rows);
  });

  it('changed only keeps changed rows and their ancestors, in order', () => {
    const root = row(0);
    const mid = row(1);
    const changed = row(2, { changed: true });
    const sibling = row(1);
    const cousin = row(2);
    const out = filterCompareRows([root, mid, changed, sibling, cousin], { changedOnly: true, errorsOnly: false });
    expect(out).toEqual([root, mid, changed]);
  });

  it('errors only keeps rows with an error on either side', () => {
    const root = row(0);
    const onA = row(1, { a: side(true) });
    const onB = row(1, { b: side(true) });
    const clean = row(1);
    const out = filterCompareRows([root, onA, onB, clean], { changedOnly: false, errorsOnly: true });
    expect(out).toEqual([root, onA, onB]);
  });

  it('both filters need the row to match both', () => {
    const root = row(0);
    const both = row(1, { changed: true, b: side(true) });
    const onlyChanged = row(1, { changed: true });
    expect(filterCompareRows([root, both, onlyChanged], { changedOnly: true, errorsOnly: true })).toEqual([root, both]);
  });

  it('is linear on a deep chain where every row matches', () => {
    const rows = Array.from({ length: 20_000 }, (_, i) => row(i, { changed: true }));
    const t0 = performance.now();
    const out = filterCompareRows(rows, { changedOnly: true, errorsOnly: false });
    expect(performance.now() - t0).toBeLessThan(200);
    expect(out).toHaveLength(20_000);
  });
});

describe('formatDelta', () => {
  it('shows sign and en-US numbers', () => {
    expect(formatDelta(12)).toBe('+12ms');
    expect(formatDelta(-50)).toBe('-50ms');
    expect(formatDelta(999)).toBe('+999ms');
    expect(formatDelta(1500)).toBe('+1.5s');
    expect(formatDelta(-61_000)).toBe('-1m');
  });

  it('never shows a small non-zero delta as 0', () => {
    expect(formatDelta(0.2)).toBe('+<1ms');
    expect(formatDelta(-0.0004)).toBe('-<1ms');
    expect(formatDelta(0)).toBe('0ms');
  });
});

describe('barGeometry', () => {
  it('positions a bar on the shared scale', () => {
    expect(barGeometry({ offsetMs: 25, durationMs: 50 }, 100)).toEqual({ left: 25, width: 50 });
  });

  it('clamps to the lane and keeps a visible width', () => {
    expect(barGeometry({ offsetMs: 90, durationMs: 50 }, 100)).toEqual({ left: 90, width: 10 });
    expect(barGeometry({ offsetMs: 0, durationMs: 0 }, 100).width).toBeGreaterThan(0);
    expect(barGeometry({ offsetMs: 0, durationMs: 5 }, 0)).toEqual({ left: 0, width: 100 });
  });
});
