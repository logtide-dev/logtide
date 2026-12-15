import type { EChartsOption } from 'echarts';
import type { SpanHeatmapResponse } from '$lib/api/traces';
import { getAxisStyle, getEChartsTheme, getTooltipStyle } from '$lib/utils/echarts-theme';
import { escapeHtml } from '$lib/utils/html';
import { levelTone } from '$lib/utils/severity';
import { bucketLabel } from './series-option';

/** Guards the axis against a range and width that would produce an absurd column count. */
const MAX_COLUMNS = 20_000;
const ALPHA_STEPS = 5;

/** Epoch multiples of the bucket width, from the bucket holding `from` to the one holding `to`. */
export function bucketStarts(from: Date, to: Date, bucketSeconds: number): number[] {
  const width = bucketSeconds * 1000;
  const a = from.getTime();
  const b = to.getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b) || !(width > 0) || b < a) return [];
  const first = Math.floor(a / width) * width;
  const last = Math.floor(b / width) * width;
  const out: number[] = [];
  for (let t = first; t <= last && out.length < MAX_COLUMNS; t += width) out.push(t);
  return out;
}

type Unit = { value: number; unit: string };

function unitOf(ms: number): Unit {
  if (ms < 1000) return { value: ms, unit: 'ms' };
  if (ms < 120_000) return { value: Math.round((ms / 1000) * 100) / 100, unit: 's' };
  return { value: Math.round((ms / 60_000) * 10) / 10, unit: 'min' };
}

const text = (u: Unit) => `${u.value.toLocaleString('en-US')} ${u.unit}`;

/** One label per duration bucket: '<= 1 ms', '1 to 2 ms', ..., '> 60 s'. */
export function durationLabels(bounds: number[]): string[] {
  if (bounds.length === 0) return ['Any duration'];
  const labels = [`<= ${text(unitOf(bounds[0]))}`];
  for (let i = 1; i < bounds.length; i++) {
    const lo = unitOf(bounds[i - 1]);
    const hi = unitOf(bounds[i]);
    labels.push(lo.unit === hi.unit ? `${lo.value.toLocaleString('en-US')} to ${text(hi)}` : `${text(lo)} to ${text(hi)}`);
  }
  labels.push(`> ${text(unitOf(bounds[bounds.length - 1]))}`);
  return labels;
}

export interface HeatmapSelection {
  from: Date;
  to: Date;
  minMs: number | null;
  maxMs: number | null;
}

/**
 * x and y are inclusive category index ranges of the brushed rectangle. Buckets are half open and
 * durations are integers, so bucket `i` covers `(bounds[i - 1], bounds[i]]`.
 */
export function selectionToFilters(
  x: [number, number],
  y: [number, number],
  starts: number[],
  bounds: number[],
  bucketSeconds: number
): HeatmapSelection {
  const x0 = Math.min(x[0], x[1]);
  const x1 = Math.max(x[0], x[1]);
  const y0 = Math.min(y[0], y[1]);
  const y1 = Math.max(y[0], y[1]);
  return {
    from: new Date(starts[x0]),
    to: new Date(starts[x1] + bucketSeconds * 1000 - 1),
    minMs: y0 === 0 ? null : bounds[y0 - 1] + 1,
    maxMs: y1 >= bounds.length ? null : bounds[y1],
  };
}

function withAlpha(color: string, alpha: number): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (!m) return color;
  return `rgba(${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}, ${alpha})`;
}

/** Alpha in five steps, on a square root scale so a quiet cell stays visible next to a busy one. */
function alphaFor(count: number, max: number): number {
  const fraction = max > 0 ? Math.sqrt(count / max) : 0;
  const step = Math.min(ALPHA_STEPS, Math.max(1, Math.ceil(fraction * ALPHA_STEPS)));
  return step / ALPHA_STEPS;
}

export function heatmapOption(input: {
  data: SpanHeatmapResponse;
  from: Date;
  to: Date;
  showErrors: boolean;
}): EChartsOption {
  const { data, from, to, showErrors } = input;
  const theme = getEChartsTheme();
  const axis = getAxisStyle();
  const starts = bucketStarts(from, to, data.bucketSeconds);
  const labels = starts.map((s) => bucketLabel(new Date(s).toISOString(), data.bucketSeconds));
  const rows = durationLabels(data.bounds);
  const width = data.bucketSeconds * 1000;
  const xOf = new Map(starts.map((s, i) => [s, i]));
  const tone = levelTone(showErrors ? 'error' : 'info').chart;

  const lookup = new Map<string, { count: number; errorCount: number }>();
  const points: Array<[number, number, number]> = [];
  for (const cell of data.cells) {
    const t = Date.parse(cell.time);
    const x = Number.isFinite(t) ? xOf.get(Math.floor(t / width) * width) : undefined;
    if (x === undefined || !Number.isInteger(cell.bucket) || cell.bucket < 0 || cell.bucket >= rows.length) continue;
    const value = showErrors ? cell.errorCount : cell.count;
    if (!(value > 0)) continue;
    lookup.set(`${x}:${cell.bucket}`, { count: cell.count, errorCount: cell.errorCount });
    points.push([x, cell.bucket, value]);
  }
  const max = points.reduce((m, p) => Math.max(m, p[2]), 0);

  return {
    backgroundColor: theme.backgroundColor,
    toolbox: { show: false },
    grid: { left: 72, right: 8, top: 8, bottom: 28 },
    tooltip: {
      ...getTooltipStyle(),
      position: 'top',
      confine: true,
      formatter: (params: any) => {
        const [x, y] = (params?.value ?? params?.data ?? []) as number[];
        const cell = lookup.get(`${x}:${y}`);
        if (!cell) return '';
        return (
          `${escapeHtml(labels[x] ?? '')}<br/>${escapeHtml(rows[y] ?? '')}<br/>` +
          `<b>${escapeHtml(cell.count.toLocaleString('en-US'))}</b> spans, ` +
          `<b>${escapeHtml(cell.errorCount.toLocaleString('en-US'))}</b> with errors`
        );
      },
    },
    brush: {
      toolbox: [],
      xAxisIndex: 0,
      yAxisIndex: 0,
      brushType: 'rect',
      brushMode: 'single',
      throttleType: 'debounce',
      throttleDelay: 200,
      brushStyle: { color: withAlpha(tone, 0.2), borderColor: tone },
    },
    xAxis: {
      type: 'category',
      data: labels,
      ...axis,
      splitArea: { show: false },
      axisTick: { show: false },
      axisLabel: { ...axis.axisLabel, fontSize: 10, hideOverlap: true },
    },
    yAxis: {
      type: 'category',
      data: rows,
      ...axis,
      splitArea: { show: false },
      axisTick: { show: false },
      axisLabel: { ...axis.axisLabel, fontSize: 10, interval: 0 },
    },
    series: [
      {
        type: 'heatmap',
        data: points.map((p) => ({
          value: p,
          itemStyle: { color: withAlpha(tone, alphaFor(p[2], max)), borderColor: theme.backgroundColor, borderWidth: 1 },
        })),
        emphasis: { itemStyle: { borderColor: tone, borderWidth: 1.5 } },
      },
    ],
  };
}
