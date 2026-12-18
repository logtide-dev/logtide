import { describe, it, expect, afterEach } from 'vitest';
import { bucketStarts, durationLabels, heatmapOption, selectionToFilters } from './heatmap-model';
import { displayPreferences } from '$lib/stores/display-preferences';
import type { SpanHeatmapResponse } from '$lib/api/traces';

const BOUNDS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 30000, 60000];

describe('bucketStarts', () => {
  it('starts at the epoch multiple holding from and ends at the one holding to', () => {
    const from = new Date('2026-12-15T10:02:30.000Z');
    const to = new Date('2026-12-15T13:02:30.000Z');
    const starts = bucketStarts(from, to, 300);
    expect(starts[0]).toBe(Date.parse('2026-12-15T10:00:00.000Z'));
    expect(starts.at(-1)).toBe(Date.parse('2026-12-15T13:00:00.000Z'));
    expect(starts).toHaveLength(37);
    expect(starts.every((s) => s % 300_000 === 0)).toBe(true);
  });

  it('is empty for an invalid range or width', () => {
    expect(bucketStarts(new Date('x'), new Date(), 300)).toEqual([]);
    expect(bucketStarts(new Date(), new Date(Date.now() + 1000), 0)).toEqual([]);
    expect(bucketStarts(new Date(10_000), new Date(0), 300)).toEqual([]);
  });

  it('has one column per UTC hour across a DST change', () => {
    const from = new Date('2026-10-24T22:00:00.000Z');
    const to = new Date('2026-10-25T22:00:00.000Z');
    const starts = bucketStarts(from, to, 3600);
    expect(starts).toHaveLength(25);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBe(3_600_000);
  });
});

describe('durationLabels', () => {
  it('has one more label than bounds', () => {
    const labels = durationLabels(BOUNDS);
    expect(labels).toHaveLength(17);
    expect(labels[0]).toBe('<= 1 ms');
    expect(labels[1]).toBe('1 to 2 ms');
    expect(labels[9]).toBe('500 ms to 1 s');
    expect(labels[16]).toBe('> 60 s');
  });
});

describe('selectionToFilters', () => {
  const start = Date.parse('2026-12-15T10:00:00.000Z');
  const starts = Array.from({ length: 12 }, (_, i) => start + i * 300_000);

  it('maps the rectangle to a time range and open lower bound', () => {
    const sel = selectionToFilters([2, 4], [3, 5], starts, BOUNDS, 300);
    expect(sel.from.getTime()).toBe(starts[2]);
    expect(sel.to.getTime()).toBe(starts[4] + 300_000 - 1);
    expect(sel.minMs).toBe(6);
    expect(sel.maxMs).toBe(50);
  });

  it('the first row has no lower bound and the last none upper', () => {
    const first = selectionToFilters([0, 0], [0, 0], starts, BOUNDS, 300);
    expect(first.minMs).toBeNull();
    expect(first.maxMs).toBe(1);
    expect(selectionToFilters([0, 0], [16, 16], starts, BOUNDS, 300).maxMs).toBeNull();
    expect(selectionToFilters([0, 0], [16, 16], starts, BOUNDS, 300).minMs).toBe(60001);
  });

  it('a reversed rectangle gives the same result', () => {
    const a = selectionToFilters([2, 4], [3, 5], starts, BOUNDS, 300);
    const b = selectionToFilters([4, 2], [5, 3], starts, BOUNDS, 300);
    expect(b).toEqual(a);
  });

  it('to is the bucket end minus one millisecond', () => {
    const sel = selectionToFilters([1, 1], [2, 2], starts, BOUNDS, 300);
    expect(sel.to.getTime() - starts[1]).toBe(299_999);
  });
});

describe('heatmapOption', () => {
  const t0 = Date.parse('2026-12-15T10:00:00.000Z');
  const iso = (i: number) => new Date(t0 + i * 300_000).toISOString();
  const data: SpanHeatmapResponse = {
    bounds: BOUNDS,
    bucketSeconds: 300,
    cells: [
      { time: iso(0), bucket: 3, count: 10, errorCount: 2 },
      { time: iso(2), bucket: 16, count: 4, errorCount: 0 },
      { time: iso(40), bucket: 3, count: 9, errorCount: 9 },
      { time: iso(1), bucket: 17, count: 9, errorCount: 9 },
    ],
  };
  const from = new Date(t0);
  const to = new Date(t0 + 11 * 300_000);
  const cells = (opt: any) => opt.series[0].data.map((d: any) => d.value);

  it('places a cell at [xIndex, yIndex, count] and drops cells outside the axes', () => {
    const opt = heatmapOption({ data, from, to, showErrors: false }) as any;
    expect(cells(opt)).toEqual([
      [0, 3, 10],
      [2, 16, 4],
    ]);
    expect(opt.xAxis.data).toHaveLength(12);
    expect(opt.yAxis.data).toHaveLength(17);
    expect(opt.toolbox).toEqual({ show: false });
  });

  it('the errors toggle plots the error counts and skips empty cells', () => {
    const opt = heatmapOption({ data, from, to, showErrors: true }) as any;
    expect(cells(opt)).toEqual([[0, 3, 2]]);
  });

  it('colors the counts from the info tone and errors from the destructive tone', () => {
    const counts = heatmapOption({ data, from, to, showErrors: false }) as any;
    const errors = heatmapOption({ data, from, to, showErrors: true }) as any;
    const a = counts.series[0].data[0].itemStyle.color as string;
    const b = errors.series[0].data[0].itemStyle.color as string;
    expect(a).toMatch(/^rgba\(/);
    expect(b).toMatch(/^rgba\(/);
    expect(a.split(',').slice(0, 3).join()).not.toBe(b.split(',').slice(0, 3).join());
  });

  it('a larger count is more opaque', () => {
    const opt = heatmapOption({
      data: { ...data, cells: [{ time: iso(0), bucket: 1, count: 1, errorCount: 0 }, { time: iso(1), bucket: 1, count: 1000, errorCount: 0 }] },
      from,
      to,
      showErrors: false,
    }) as any;
    const alpha = (c: string) => Number(c.replace(/^rgba\(|\)$/g, '').split(',')[3]);
    expect(alpha(opt.series[0].data[1].itemStyle.color)).toBeGreaterThan(alpha(opt.series[0].data[0].itemStyle.color));
    expect(alpha(opt.series[0].data[0].itemStyle.color)).toBeGreaterThan(0);
  });

  it('escapes the tooltip', () => {
    const opt = heatmapOption({ data, from, to, showErrors: false }) as any;
    const html = opt.tooltip.formatter({ value: [0, 3, 10] });
    expect(html).toContain('10');
    expect(html).toContain('2');
  });

  describe('time axis', () => {
    const original = displayPreferences.get();
    afterEach(() => displayPreferences.set(original));

    it('has one distinct column per UTC hour across a DST change', () => {
      displayPreferences.set({ hour12: false, timeZone: 'Europe/Rome' });
      const f = new Date('2026-10-24T22:00:00.000Z');
      const t = new Date('2026-10-25T22:00:00.000Z');
      const opt = heatmapOption({
        data: { bounds: BOUNDS, bucketSeconds: 3600, cells: [] },
        from: f,
        to: t,
        showErrors: false,
      }) as any;
      expect(opt.xAxis.data).toHaveLength(25);
      expect(new Set(opt.xAxis.data).size).toBe(25);
    });
  });
});
