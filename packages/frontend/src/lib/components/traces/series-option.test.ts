import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { seriesColors, seriesOption, bucketLabel } from './series-option';
import { displayPreferences } from '$lib/stores/display-preferences';
import type { SpanAggregateGroup } from '$lib/api/traces';

function group(values: Array<string | null>, points: Array<[string, number]> = [], extra: Partial<SpanAggregateGroup> = {}): SpanAggregateGroup {
  return {
    values,
    count: 10,
    errorCount: 1,
    errorRate: 0.1,
    avgMs: 5,
    p50Ms: 4,
    p95Ms: 9,
    p99Ms: 12,
    sumMs: 50,
    series: points.map(([time, count]) => ({
      time,
      count,
      errorCount: 0,
      errorRate: count === 0 ? 0 : 0.5,
      p50Ms: count,
      p95Ms: count * 2,
      p99Ms: count * 3,
    })),
    ...extra,
  };
}

const T0 = '2026-12-15T10:00:00.000Z';
const T1 = '2026-12-15T10:05:00.000Z';
const T2 = '2026-12-15T10:10:00.000Z';

describe('seriesColors', () => {
  const root = document.documentElement;
  beforeEach(() => {
    for (let i = 1; i <= 8; i++) root.style.setProperty(`--trace-${i}`, `${i * 10} 50% 50%`);
  });
  afterEach(() => {
    for (let i = 1; i <= 8; i++) root.style.removeProperty(`--trace-${i}`);
  });

  it('uses the service palette position when the first dimension is the service', () => {
    const colors = seriesColors([group(['b']), group(['a'])], true, ['a', 'b']);
    expect(colors).toEqual(['hsl(20 50% 50%)', 'hsl(10 50% 50%)']);
  });

  it('uses the categorical tokens by index otherwise and wraps after eight', () => {
    const groups = Array.from({ length: 9 }, (_, i) => group([`v${i}`]));
    const colors = seriesColors(groups, false, []);
    expect(colors[0]).toBe('hsl(10 50% 50%)');
    expect(colors[7]).toBe('hsl(80 50% 50%)');
    expect(colors[8]).toBe('hsl(10 50% 50%)');
  });

  it('a null first value falls back to the index token', () => {
    expect(seriesColors([group([null])], true, ['a'])[0]).toBe('hsl(10 50% 50%)');
  });

  it('never returns a raw hex colour when the variables are missing', () => {
    root.style.removeProperty('--trace-1');
    expect(seriesColors([group(['x'])], false, [])[0]).toMatch(/^hsl\(/);
  });
});

describe('seriesOption', () => {
  const groups = [
    group(['api', 'GET /a'], [[T0, 5], [T1, 7]]),
    group([null, 'x'], [[T1, 3], [T2, 4]]),
  ];
  const input = { groups, measure: 'count' as const, bucketSeconds: 300, colors: ['hsl(1 1% 1%)', 'hsl(2 2% 2%)'], isolated: null };

  it('has no toolbox and one line per group named by its values', () => {
    const opt = seriesOption(input) as any;
    expect(opt.toolbox).toEqual({ show: false });
    expect(opt.series).toHaveLength(2);
    expect(opt.series.every((s: any) => s.type === 'line')).toBe(true);
    expect(opt.series[0].name).toBe('api / GET /a');
    expect(opt.series[1].name).toBe('(not set) / x');
  });

  it('aligns points on the union of buckets, count gaps are zero', () => {
    const opt = seriesOption(input) as any;
    expect(opt.xAxis.data).toHaveLength(3);
    expect(opt.series[0].data).toEqual([5, 7, 0]);
    expect(opt.series[1].data).toEqual([0, 3, 4]);
  });

  it('latency gaps stay empty instead of drawing zero', () => {
    const opt = seriesOption({ ...input, measure: 'p95' }) as any;
    expect(opt.series[0].data).toEqual([10, 14, null]);
  });

  it('an isolated group keeps its line emphasised and dims the rest', () => {
    const key = JSON.stringify(['api', 'GET /a']);
    const opt = seriesOption({ ...input, isolated: key }) as any;
    expect(opt.series[0].lineStyle.opacity).toBe(1);
    expect(opt.series[1].lineStyle.opacity).toBeLessThan(0.3);
  });

  it('uses the series colors', () => {
    const opt = seriesOption(input) as any;
    expect(opt.series[0].lineStyle.color).toBe('hsl(1 1% 1%)');
    expect(opt.series[1].itemStyle.color).toBe('hsl(2 2% 2%)');
  });

  it('escapes names and values in the tooltip', () => {
    const evil = group(['<img src=x onerror=1>'], [[T0, 5]]);
    const opt = seriesOption({ ...input, groups: [evil], colors: ['hsl(1 1% 1%)'] }) as any;
    const html = opt.tooltip.formatter([
      { seriesName: '<img src=x onerror=1>', dataIndex: 0, value: 5, color: 'hsl(1 1% 1%)' },
    ]);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });
});

describe('bucketLabel', () => {
  const original = displayPreferences.get();
  afterEach(() => displayPreferences.set(original));

  it('day buckets carry the time, never the date alone', () => {
    displayPreferences.set({ hour12: false, timeZone: 'America/Los_Angeles' });
    const label = bucketLabel('2026-12-15T00:00:00.000Z', 86400);
    expect(label).toContain('Dec 14');
    expect(label).toContain('16:00');
  });

  it('short buckets show the clock only', () => {
    displayPreferences.set({ hour12: false, timeZone: 'UTC' });
    expect(bucketLabel(T0, 300)).toBe('10:00');
  });

  it('25 hourly buckets across the autumn DST change in Europe/Rome have 25 distinct labels', () => {
    displayPreferences.set({ hour12: false, timeZone: 'Europe/Rome' });
    const start = Date.parse('2026-10-24T22:00:00.000Z');
    const labels = Array.from({ length: 25 }, (_, i) => bucketLabel(new Date(start + i * 3600_000).toISOString(), 3600));
    expect(new Set(labels).size).toBe(25);
  });

  it('5 minute buckets across the change are distinct too', () => {
    displayPreferences.set({ hour12: false, timeZone: 'Europe/Rome' });
    const start = Date.parse('2026-10-24T23:30:00.000Z');
    const labels = Array.from({ length: 36 }, (_, i) => bucketLabel(new Date(start + i * 300_000).toISOString(), 300));
    expect(new Set(labels).size).toBe(36);
  });
});

describe('seriesColors collisions', () => {
  const root = document.documentElement;
  beforeEach(() => {
    for (let i = 1; i <= 8; i++) root.style.setProperty(`--trace-${i}`, `${i * 10} 50% 50%`);
  });
  afterEach(() => {
    for (let i = 1; i <= 8; i++) root.style.removeProperty(`--trace-${i}`);
  });

  it('keeps stable colours while they do not collide', () => {
    const order = ['a', 'b', 'c'];
    expect(seriesColors([group(['c']), group(['a'])], true, order)).toEqual(['hsl(30 50% 50%)', 'hsl(10 50% 50%)']);
  });

  it('gives a colliding series the first palette colour still free, so eight series are distinct', () => {
    // Services 0 and 8 share a palette slot (index modulo eight).
    const order = Array.from({ length: 12 }, (_, i) => `s${i}`);
    const names = ['s0', 's8', 's1', 's9', 's2', 's3', 's4', 's5'];
    const colors = seriesColors(names.map((n) => group([n])), true, order);
    expect(new Set(colors).size).toBe(8);
    expect(colors[0]).toBe('hsl(10 50% 50%)');
    // s8 collides with s0 and takes the first free palette colour.
    expect(colors[1]).toBe('hsl(20 50% 50%)');
    // s1 then wants slot 2, which s8 took: it moves on to the next free one.
    expect(colors[2]).toBe('hsl(30 50% 50%)');
  });
});

describe('seriesOption range', () => {
  const from = new Date('2026-12-15T10:00:00.000Z');
  const to = new Date('2026-12-15T14:59:59.000Z');
  const point: Array<[string, number]> = [['2026-12-15T12:00:00.000Z', 5]];
  const run = (measure: 'count' | 'p95') =>
    seriesOption({ groups: [group(['api'], point)], measure, bucketSeconds: 3600, colors: ['red'], isolated: null, from, to }) as any;

  it('spans the whole range, not the first bucket with data', () => {
    const opt = run('count');
    expect(opt.xAxis.data).toHaveLength(5);
    expect(opt.series[0].data).toEqual([0, 0, 5, 0, 0]);
  });

  it('leaves a gap, not a zero, for a latency measure', () => {
    expect(run('p95').series[0].data).toEqual([null, null, 10, null, null]);
  });

  it('keeps the last label inside the chart', () => {
    const opt = run('count');
    expect(opt.xAxis.axisLabel.alignMaxLabel).toBe('right');
    expect(opt.xAxis.axisLabel.alignMinLabel).toBe('left');
  });

  it('follows the data when no range is given', () => {
    const opt = seriesOption({ groups: [group(['api'], point)], measure: 'count', bucketSeconds: 3600, colors: ['red'], isolated: null }) as any;
    expect(opt.xAxis.data).toHaveLength(1);
  });
});
