import { describe, it, expect } from 'vitest';
import { volumeOption, brushToTimeRange } from './volume-chart';
import { displayPreferences } from '$lib/stores/display-preferences';
import { formatTimestamp } from '$lib/utils/format-time';
import { levelTone } from '$lib/utils/severity';
import type { TraceVolumeBucket } from '$lib/api/traces';

const BUCKET = 300;
const start = Date.parse('2026-12-15T10:00:00.000Z');
const buckets: TraceVolumeBucket[] = [0, 1, 2, 3, 4, 5].map((i) => ({
  time: new Date(start + i * BUCKET * 1000).toISOString(),
  total: i === 3 ? 1200 : 10 * i,
  errors: i === 3 ? 100 : i,
}));

describe('volumeOption', () => {
  it('has no toolbox', () => {
    expect((volumeOption(buckets, BUCKET) as any).toolbox).toEqual({ show: false });
  });

  it('stacks errors in the destructive token over total minus errors in the info token', () => {
    const opt = volumeOption(buckets, BUCKET) as any;
    expect(opt.series).toHaveLength(2);
    const [ok, err] = opt.series;
    expect(ok.stack).toBe(err.stack);
    expect(ok.itemStyle.color).toBe(levelTone('info').chart);
    expect(err.itemStyle.color).toBe(levelTone('error').chart);
    expect(ok.data).toEqual(buckets.map((b) => b.total - b.errors));
    expect(err.data).toEqual(buckets.map((b) => b.errors));
    expect(opt.xAxis.data).toHaveLength(buckets.length);
  });

  it('never goes negative when errors exceed the total', () => {
    const opt = volumeOption([{ time: buckets[0].time, total: 2, errors: 5 }], BUCKET) as any;
    expect(opt.series[0].data).toEqual([0]);
  });

  it('formats the tooltip with en-US numbers', () => {
    const opt = volumeOption(buckets, BUCKET) as any;
    const html = opt.tooltip.formatter([
      { dataIndex: 3, seriesName: 'OK', value: 1100 },
      { dataIndex: 3, seriesName: 'Errors', value: 100 },
    ]);
    const when = formatTimestamp(buckets[3].time, 'dateTime', displayPreferences.get());
    expect(html).toBe(`${when}<br/><b>1,200</b> traces, <b>100</b> with errors`);
  });
});

describe('brushToTimeRange', () => {
  it('maps bucket 2..4 to the start of 2 and the end of 4', () => {
    const r = brushToTimeRange(2, 4, buckets, BUCKET)!;
    expect(r.from.getTime()).toBe(start + 2 * BUCKET * 1000);
    expect(r.to.getTime()).toBe(start + 5 * BUCKET * 1000);
  });

  it('normalizes a reversed selection', () => {
    const r = brushToTimeRange(4, 2, buckets, BUCKET)!;
    expect(r.from.getTime()).toBe(start + 2 * BUCKET * 1000);
    expect(r.to.getTime()).toBe(start + 5 * BUCKET * 1000);
  });

  it('clamps a selection that overlaps the data', () => {
    const r = brushToTimeRange(-3, 1, buckets, BUCKET)!;
    expect(r.from.getTime()).toBe(start);
    expect(r.to.getTime()).toBe(start + 2 * BUCKET * 1000);
  });

  it('returns null outside the data, without data or with garbage', () => {
    expect(brushToTimeRange(10, 12, buckets, BUCKET)).toBeNull();
    expect(brushToTimeRange(-5, -2, buckets, BUCKET)).toBeNull();
    expect(brushToTimeRange(0, 1, [], BUCKET)).toBeNull();
    expect(brushToTimeRange(NaN, 1, buckets, BUCKET)).toBeNull();
  });
});
