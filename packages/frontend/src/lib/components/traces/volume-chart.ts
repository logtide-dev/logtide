import type { EChartsOption } from 'echarts';
import type { TraceVolumeBucket } from '$lib/api/traces';
import { displayPreferences } from '$lib/stores/display-preferences';
import { getEChartsTheme, getTooltipStyle, getAxisStyle } from '$lib/utils/echarts-theme';
import { formatTimestamp, type TimestampStyle } from '$lib/utils/format-time';
import { escapeHtml } from '$lib/utils/html';
import { dayLabel } from '$lib/utils/day-buckets';
import { levelTone } from '$lib/utils/severity';

function count(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Axis label style for a bucket width: clock for short buckets, dates for long ones. */
function labelStyle(bucketSeconds: number): TimestampStyle {
  if (bucketSeconds >= 86400) return 'monthDay';
  if (bucketSeconds >= 3600) return 'dateTime';
  return 'time';
}

/** Stacked bar option: total minus errors in the info token, errors in the destructive one. */
export function volumeOption(buckets: TraceVolumeBucket[], bucketSeconds: number): EChartsOption {
  const theme = getEChartsTheme();
  const axis = getAxisStyle();
  const prefs = displayPreferences.get();
  const style = labelStyle(bucketSeconds);
  const okColor = levelTone('info').chart;
  const errorColor = levelTone('error').chart;
  // Daily buckets are named in the zone they were cut in.
  const dayZone = buckets[0]?.dayZone;
  const errors = buckets.map((b) => Math.min(count(b.errors), count(b.total)));
  const ok = buckets.map((b, i) => count(b.total) - errors[i]);
  return {
    backgroundColor: theme.backgroundColor,
    toolbox: { show: false },
    grid: { left: 8, right: 8, top: 8, bottom: 4, containLabel: true },
    tooltip: {
      ...getTooltipStyle(),
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: any) => {
        const list = Array.isArray(params) ? params : [params];
        const idx = list[0]?.dataIndex ?? 0;
        const bucket = buckets[idx];
        if (!bucket) return '';
        const total = count(bucket.total);
        const errs = Math.min(count(bucket.errors), total);
        return (
          `${escapeHtml(dayZone ? dayLabel(bucket.time, dayZone, bucket.partial) : formatTimestamp(bucket.time, 'dateTime', prefs))}<br/>` +
          `<b>${escapeHtml(total.toLocaleString('en-US'))}</b> traces, ` +
          `<b>${escapeHtml(errs.toLocaleString('en-US'))}</b> with errors`
        );
      },
    },
    brush: {
      toolbox: [],
      xAxisIndex: 0,
      brushType: 'lineX',
      brushMode: 'single',
      throttleType: 'debounce',
      throttleDelay: 200,
      brushStyle: { color: `${okColor}33`, borderColor: okColor },
    },
    xAxis: {
      type: 'category',
      data: buckets.map((b) => (dayZone ? dayLabel(b.time, dayZone, b.partial) : formatTimestamp(b.time, style, prefs))),
      ...axis,
      axisTick: { show: false },
      axisLabel: { ...axis.axisLabel, fontSize: 10, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      splitNumber: 2,
      axisLabel: { ...axis.axisLabel, formatter: (value: number) => value.toLocaleString('en-US') },
      splitLine: axis.splitLine,
    },
    series: [
      { name: 'OK', type: 'bar', stack: 'traces', data: ok, itemStyle: { color: okColor }, barCategoryGap: '20%' },
      { name: 'Errors', type: 'bar', stack: 'traces', data: errors, itemStyle: { color: errorColor } },
    ],
  };
}

/**
 * Map a brushed bucket span to a time range: start of the first bucket to the
 * end of the last. Reversed indexes are swapped, a span that overlaps the data
 * is clamped, one entirely outside it (or no data) gives `null`.
 */
export function brushToTimeRange(
  startIndex: number,
  endIndex: number,
  buckets: TraceVolumeBucket[],
  bucketSeconds: number,
): { from: Date; to: Date } | null {
  if (buckets.length === 0 || !Number.isFinite(startIndex) || !Number.isFinite(endIndex)) return null;
  const lo = Math.round(Math.min(startIndex, endIndex));
  const hi = Math.round(Math.max(startIndex, endIndex));
  if (hi < 0 || lo > buckets.length - 1) return null;
  const first = buckets[Math.max(lo, 0)];
  const last = buckets[Math.min(hi, buckets.length - 1)];
  const from = new Date(first.time);
  // Up to the next bucket: a day can be 23 or 25 hours long.
  const next = buckets[Math.min(hi, buckets.length - 1) + 1];
  const to = new Date(next ? new Date(next.time).getTime() : new Date(last.time).getTime() + bucketSeconds * 1000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return null;
  return { from, to };
}
