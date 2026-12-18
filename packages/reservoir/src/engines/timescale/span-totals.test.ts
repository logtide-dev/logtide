import { describe, expect, it } from 'vitest';
import { newestRun, planSpanTotals, SPAN_TOTALS_MAX_RUNS, spanTotalsScope } from './span-totals.js';

const HOUR = 3_600_000;
const BASE = Date.UTC(2026, 0, 6);
const at = (hours: number) => new Date(BASE + hours * HOUR);

describe('spanTotalsScope', () => {
  const range = { projectId: 'p', from: at(0), to: at(24) };

  it('takes long ranges of known projects', () => {
    expect(spanTotalsScope(range)).toEqual({ projects: ['p'], from: at(0), to: at(24), fromExclusive: undefined });
    expect(spanTotalsScope({ ...range, projectId: ['p', 'q'], bucketSeconds: 7200, attributeFilters: [], groupBy: [{ field: 'service' }] })?.projects).toEqual(['p', 'q']);
    expect(spanTotalsScope({ projectId: 'p' })).not.toBeNull();
    expect(spanTotalsScope({ ...range, to: at(6) })).toBeNull();
    expect(spanTotalsScope({ ...range, to: new Date(at(6).getTime() + 1) })).not.toBeNull();
    expect(spanTotalsScope({ ...range, projectId: [] })).toBeNull();
    expect(spanTotalsScope({ from: at(0), to: at(24) })).toBeNull();
  });

  it.each([
    { traceId: 't' },
    { minDurationMs: 0 },
    { maxDurationMs: 10 },
    { bucketSeconds: 1800 },
    { attributeFilters: [{}] },
    { groupBy: [{ field: 'service' }, { attribute: 'region' }] },
  ])('leaves %j to the spans', (extra) => {
    expect(spanTotalsScope({ ...range, ...extra })).toBeNull();
  });
});

describe('planSpanTotals', () => {
  const scope = { projects: ['p'], from: new Date(at(0).getTime() + 1), to: at(30) };

  it('covers every instant once', () => {
    expect(planSpanTotals(scope, [])).toBeNull();
    expect(planSpanTotals(scope, [1, 2, 3, 7, 8].map(at))).toEqual({
      projects: ['p'],
      runs: [{ from: at(1), to: at(4) }, { from: at(7), to: at(9) }],
      raw: [{ from: scope.from, to: at(1) }, { from: at(4), to: at(7) }, { from: at(9) }],
    });
  });

  it('has no empty piece before a range that starts with a whole hour, and an open one without a start', () => {
    expect(planSpanTotals({ ...scope, from: at(1) }, [at(1)])?.raw).toEqual([{ from: at(2) }]);
    expect(planSpanTotals({ projects: ['p'] }, [at(1)])?.raw).toEqual([{ from: undefined, to: at(1) }, { from: at(2) }]);
  });

  it('keeps the longest runs when there are too many, and reads the others from the spans', () => {
    const single = Array.from({ length: SPAN_TOTALS_MAX_RUNS + 6 }, (_, i) => at(i * 2));
    const long = [at(100), at(101)];
    const plan = planSpanTotals({ projects: ['p'], from: at(0), to: at(200) }, [...single, ...long])!;
    expect(plan.runs).toHaveLength(SPAN_TOTALS_MAX_RUNS);
    expect(plan.runs).toContainEqual({ from: at(100), to: at(102) });
    const ends = [...plan.runs, ...plan.raw].sort((a, b) => a.from!.getTime() - b.from!.getTime());
    for (let i = 1; i < ends.length; i++) expect(ends[i].from).toEqual(ends[i - 1].to);
  });
});

describe('newestRun', () => {
  it('stops at a gap and at the maximum', () => {
    expect(newestRun([], 5)).toBeNull();
    expect(newestRun([at(5), at(4), at(2)], 5)).toEqual({ from: at(4), to: at(6) });
    expect(newestRun([at(5), at(4), at(3)], 2)).toEqual({ from: at(4), to: at(6) });
  });
});
