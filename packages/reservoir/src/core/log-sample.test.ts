import { describe, expect, it } from 'vitest';
import { runLogSample, sampleWindows, type LogSampleSource, type SampleWindow } from './log-sample.js';
import { QueryTimeoutError } from './errors.js';
import type { LogSampleParams, SampledLog } from './types.js';

const DAY = 86_400_000;
const covered = (windows: SampleWindow[]) => windows.reduce((sum, w) => sum + (w.to - w.from), 0);

describe('sampleWindows', () => {
  it('covers about the fraction, inside the range, in order and without overlaps', () => {
    const windows = sampleWindows(1000, 1000 + DAY - 1, 0.01, 7);
    expect(covered(windows) / DAY).toBeCloseTo(0.01, 4);
    let last = 1000;
    for (const w of windows) {
      expect(w.from).toBeGreaterThanOrEqual(last);
      expect(w.to).toBeGreaterThan(w.from);
      last = w.to;
    }
    expect(last).toBeLessThanOrEqual(1000 + DAY);
    // Spread: every tenth of the range holds some.
    const tenths = new Set(windows.map((w) => Math.floor((w.from - 1000) / (DAY / 10))));
    expect(tenths.size).toBe(10);
  });

  it('is the same for the same seed and differs for another', () => {
    expect(sampleWindows(0, DAY, 0.02, 1)).toEqual(sampleWindows(0, DAY, 0.02, 1));
    expect(sampleWindows(0, DAY, 0.02, 1)).not.toEqual(sampleWindows(0, DAY, 0.02, 2));
  });

  it('gives every instant the same chance, the ends included', () => {
    let first = 0;
    let middle = 0;
    for (let seed = 0; seed < 4000; seed++) {
      const windows = sampleWindows(0, 9999, 0.1, seed);
      if (windows.some((w) => w.from <= 0 && w.to > 0)) first++;
      if (windows.some((w) => w.from <= 5025 && w.to > 5025)) middle++;
    }
    expect(first / 4000).toBeCloseTo(0.1, 1);
    expect(middle / 4000).toBeCloseTo(0.1, 1);
  });

  it('still returns windows of a range of a few milliseconds', () => {
    expect(covered(sampleWindows(0, 3, 0.001, 1))).toBeGreaterThan(0);
  });
});

/** A source holding `n` logs evenly over one day; `rate` of them match the filters. */
function source(n: number, rate = 1, opts: { exactVolume?: boolean; timeoutAbove?: number } = {}) {
  const calls: (number | undefined)[] = [];
  const share = (windows?: SampleWindow[]) => (windows ? covered(windows) / DAY : 1);
  const src: LogSampleSource = {
    volume: async () => ({ rows: n, exact: opts.exactVolume ?? true }),
    count: async (windows) => {
      calls.push(windows ? share(windows) : undefined);
      if (opts.timeoutAbove !== undefined && n * share(windows) > opts.timeoutAbove) throw new QueryTimeoutError(1);
      return Math.round(n * rate * share(windows));
    },
    rows: async (windows, size) => {
      if (opts.timeoutAbove !== undefined && n * share(windows) > opts.timeoutAbove) throw new QueryTimeoutError(1);
      const matched = Math.round(n * rate * share(windows));
      return Array.from({ length: Math.min(size, matched) }, (_, i) => ({ id: String(i) }) as SampledLog);
    },
  };
  return { src, calls };
}

const params = (extra: Partial<LogSampleParams> = {}): LogSampleParams => ({
  projectId: 'p',
  from: new Date(0),
  to: new Date(DAY - 1),
  size: 20_000,
  seed: 1,
  ...extra,
});

describe('runLogSample', () => {
  it('reads everything when there is little', async () => {
    const { src, calls } = source(50);
    const result = await runLogSample(params(), src);
    expect(result).toMatchObject({ total: 50, exact: true, totalEstimated: false });
    // The rows alone say how many there are.
    expect(calls).toEqual([]);
  });

  it('reads only about the scan limit of a large range and takes the volume as total', async () => {
    const { src, calls } = source(1_000_000_000);
    const result = await runLogSample(params(), src);
    expect(calls).toHaveLength(1);
    // The share of the range is a power of two, so engines that estimate the volume differently still agree.
    expect(calls[0]).toBeCloseTo(1 / 2048, 6);
    expect(result).toMatchObject({ total: 1_000_000_000, exact: false, totalEstimated: false });
    expect(result.logs).toHaveLength(20_000);
  });

  it('estimates the total when a text filter narrows the logs', async () => {
    const { src } = source(1_000_000_000, 0.5);
    const result = await runLogSample(params({ textQuery: { all: [{ kind: 'word', value: 'x' }], anyOf: [], none: [] } }), src);
    expect(result.totalEstimated).toBe(true);
    expect(result.total / 500_000_000).toBeCloseTo(1, 2);
  });

  it('reads more when too few logs match', async () => {
    const { src, calls } = source(100_000_000, 0.0001);
    const result = await runLogSample(params({ hostname: 'web-1' }), src);
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ total: 10_000, exact: true, totalEstimated: false });
  });

  it('keeps the smaller sample when reading more is too slow', async () => {
    const { src } = source(100_000_000, 0.001, { timeoutAbove: 2_000_000 });
    const result = await runLogSample(params({ hostname: 'web-1' }), src);
    expect(result.logs.length).toBeGreaterThan(0);
    expect(result).toMatchObject({ exact: false, totalEstimated: true });
  });

  it('reads less when even the first part is too slow', async () => {
    const { src, calls } = source(100_000_000, 1, { exactVolume: false, timeoutAbove: 100_000 });
    const result = await runLogSample(params(), src);
    expect(calls.length).toBe(2);
    expect(result.logs.length).toBeGreaterThan(0);
  });

  it('rejects when nothing can be read in time', async () => {
    const { src } = source(100_000_000, 1, { timeoutAbove: 1 });
    await expect(runLogSample(params(), src)).rejects.toBeInstanceOf(QueryTimeoutError);
  });

  it('assumes a large volume when even the volume is too slow to know', async () => {
    const { src, calls } = source(1_000_000_000);
    src.volume = async () => {
      throw new QueryTimeoutError(1);
    };
    await runLogSample(params(), src);
    expect(calls[0]).toBeLessThan(0.0001);
  });
});

describe('runLogSample: what the caller must know', () => {
  it('says it read time windows, how much of the range and how many logs were in them', async () => {
    const { src } = source(100_000_000);
    const result = await runLogSample(params(), src);
    expect(result.windows!.strata).toBe(200);
    expect(result.windows!.coverage).toBeCloseTo(1 / 256, 4);
    expect(result.windows!.matched).toBe(Math.round(100_000_000 * result.windows!.coverage));
    expect((await runLogSample(params(), source(50).src)).windows).toBeUndefined();
  });

  it('reports the time limit instead of no logs when the part read found none', async () => {
    const { src } = source(100_000_000, 0, { timeoutAbove: 2_000_000 });
    await expect(runLogSample(params({ hostname: 'web-1' }), src)).rejects.toBeInstanceOf(QueryTimeoutError);
  });

  it('has one time limit for all its statements', async () => {
    const limits: number[] = [];
    const src: LogSampleSource = {
      volume: async () => ({ rows: 100_000_000, exact: true }),
      count: async (windows, limitMs) => {
        limits.push(limitMs!);
        await new Promise((resolve) => setTimeout(resolve, 30));
        return windows ? 10 : 50;
      },
      rows: async (_windows, _size, _seed, limitMs) => {
        limits.push(limitMs!);
        return [{ id: 'a' } as SampledLog];
      },
    };
    await runLogSample(params({ hostname: 'web-1', timeoutMs: 1_000 }), src);
    expect(limits[0]).toBeLessThanOrEqual(1_000);
    expect(limits.at(-1)!).toBeLessThan(limits[0]);
  });

  it('gives up when the time is over', async () => {
    const src: LogSampleSource = {
      volume: async () => ({ rows: 100_000_000, exact: true }),
      count: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return 0;
      },
      rows: async () => [],
    };
    await expect(runLogSample(params({ hostname: 'web-1', timeoutMs: 20 }), src)).rejects.toBeInstanceOf(QueryTimeoutError);
  });
});
