import type { EChartsOption } from 'echarts';
import type { SpanAggregateGroup } from '$lib/api/traces';
import { displayPreferences } from '$lib/stores/display-preferences';
import { cssColor, getAxisStyle, getEChartsTheme, getTooltipStyle } from '$lib/utils/echarts-theme';
import { formatTimestamp, getDisplayZoneLabel } from '$lib/utils/datetime';
import { escapeHtml } from '$lib/utils/html';
import { serviceColorToken } from '$lib/utils/trace-tree';
import { formatMeasure, groupKey, groupName, measureValue, type MeasureId } from './analyze-model';

const CATEGORICAL_TOKENS = 8;
/** Used only when a token is empty (jsdom, SSR). */
const FALLBACK_COLOR = 'hsl(217 85% 50%)';
const DIMMED_OPACITY = 0.15;

/** Resolved CSS colors, one per group: service palette when the first dimension is the service, `--trace-1..8` by index otherwise. */
export function seriesColors(
  groups: SpanAggregateGroup[],
  firstDimIsService: boolean,
  serviceOrder: string[]
): string[] {
  return groups.map((group, index) => {
    const first = group.values[0];
    const token =
      firstDimIsService && typeof first === 'string'
        ? serviceColorToken(first, serviceOrder)
        : `--trace-${(index % CATEGORICAL_TOKENS) + 1}`;
    return cssColor(token, FALLBACK_COLOR);
  });
}

/**
 * Axis and tooltip label of a bucket. Day buckets keep the time of day (a UTC midnight bucket
 * in a western zone is the previous evening, so a date alone would be wrong). A wall clock that
 * repeats (the hour a DST change repeats) gets the zone offset so every bucket label is unique.
 */
export function bucketLabel(time: string, bucketSeconds: number): string {
  const prefs = displayPreferences.get();
  const at = new Date(time);
  const withDate = bucketSeconds >= 3600;
  const render = (d: Date, withZone = false) =>
    formatTimestamp(d, { precision: 'minute', withDate, withZone, prefs });
  const label = render(at);
  const hour = 3600_000;
  const repeats =
    render(new Date(at.getTime() - hour)) === label || render(new Date(at.getTime() + hour)) === label;
  if (!repeats) return label;
  return `${label} ${getDisplayZoneLabel(at, prefs)}`;
}

export function seriesOption(input: {
  groups: SpanAggregateGroup[];
  measure: MeasureId;
  bucketSeconds: number;
  colors: string[];
  isolated: string | null;
}): EChartsOption {
  const { groups, measure, bucketSeconds, colors, isolated } = input;
  const theme = getEChartsTheme();
  const axis = getAxisStyle();

  const times = [...new Set(groups.flatMap((g) => (g.series ?? []).map((p) => p.time)))].sort(
    (a, b) => Date.parse(a) - Date.parse(b)
  );
  const labels = times.map((t) => bucketLabel(t, bucketSeconds));
  // A bucket with no spans reads zero for a count and is a gap for rates and latencies.
  const gap = measure === 'count' ? 0 : null;

  const series = groups.map((group, i) => {
    const byTime = new Map((group.series ?? []).map((p) => [p.time, p]));
    const data = times.map((t) => {
      const point = byTime.get(t);
      return point ? measureValue(point, measure) : gap;
    });
    const dimmed = isolated !== null && groupKey(group.values) !== isolated;
    const color = colors[i] ?? FALLBACK_COLOR;
    return {
      type: 'line' as const,
      name: groupName(group.values),
      data,
      showSymbol: false,
      connectNulls: false,
      z: dimmed ? 1 : 2,
      lineStyle: { color, width: isolated !== null && !dimmed ? 2.5 : 1.75, opacity: dimmed ? DIMMED_OPACITY : 1 },
      itemStyle: { color, opacity: dimmed ? DIMMED_OPACITY : 1 },
      emphasis: { focus: 'series' as const },
    };
  });

  return {
    backgroundColor: theme.backgroundColor,
    toolbox: { show: false },
    legend: { show: false },
    grid: { left: 8, right: 12, top: 8, bottom: 8, containLabel: true },
    tooltip: {
      ...getTooltipStyle(),
      trigger: 'axis',
      confine: true,
      formatter: (params: any) => {
        const list = (Array.isArray(params) ? params : [params]).filter(
          (p: any) => p && p.value !== null && p.value !== undefined
        );
        if (list.length === 0) return '';
        const head = escapeHtml(labels[list[0].dataIndex] ?? '');
        const rows = list
          .map(
            (p: any) =>
              `<span style="color:${escapeHtml(p.color)}">&#9679;</span> ${escapeHtml(p.seriesName)}: ` +
              `<b>${escapeHtml(formatMeasure(Number(p.value), measure))}</b>`
          )
          .join('<br/>');
        return `${head}<br/>${rows}`;
      },
    },
    xAxis: {
      type: 'category',
      data: labels,
      boundaryGap: false,
      ...axis,
      axisLabel: { ...axis.axisLabel, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      min: 0,
      ...(measure === 'count' ? { minInterval: 1 } : {}),
      ...axis,
      axisLabel: { ...axis.axisLabel, formatter: (v: number) => formatMeasure(v, measure) },
    },
    series,
  };
}
