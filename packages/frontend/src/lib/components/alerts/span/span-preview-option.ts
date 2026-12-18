import type { EChartsOption } from 'echarts';
import type { MetricAlertCondition, SpanAlertMeasure } from '@logtide/shared';
import type { SpanAlertPreview } from '$lib/api/alerts';
import { getAxisStyle, getEChartsTheme, getTooltipStyle } from '$lib/utils/echarts-theme';
import { escapeHtml } from '$lib/utils/html';
import { levelTone } from '$lib/utils/severity';
import { bucketLabel } from '$lib/components/traces/series-option';
import { groupName } from '$lib/components/traces/analyze-model';
import { formatSpanAlertValue } from './span-alert-model';

/** Headroom above the highest of the data and the threshold, so the threshold line is never on the frame. */
const HEADROOM = 1.15;
const BREACH_SYMBOL_SIZE = 7;

function measureOfUnit(unit: string): SpanAlertMeasure {
  switch (unit) {
    case '%':
      return 'errorRate';
    case 'spans/min':
      return 'throughput';
    case 'spans':
      return 'count';
    default:
      return 'avgMs';
  }
}

/**
 * One line per group (a bucket without a value is a gap), the threshold as a dashed line with its
 * label, and the buckets that breach the condition as dots in the error tone. The value axis always
 * contains the threshold, whatever the data.
 */
export function spanPreviewOption(
  preview: SpanAlertPreview,
  colors: string[],
  unit: string,
  condition: MetricAlertCondition = 'above'
): EChartsOption {
  const theme = getEChartsTheme();
  const axis = getAxisStyle();
  const measure = measureOfUnit(unit);
  const format = (value: number) => formatSpanAlertValue(value, measure);
  const breachColor = levelTone('error').chart;
  const threshold = preview.threshold;

  const times = [...new Set(preview.groups.flatMap((g) => g.points.map((p) => Date.parse(p.time))))]
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);
  const labels = times.map((t) => bucketLabel(new Date(t).toISOString(), preview.bucketSeconds));

  const breaching = (value: unknown): boolean =>
    typeof value === 'number' && Number.isFinite(value) && (condition === 'above' ? value > threshold : value < threshold);

  let dataMax = 0;
  const markLine = {
    silent: true,
    symbol: 'none',
    animation: false,
    lineStyle: { type: 'dashed' as const, color: breachColor, width: 1.5 },
    label: {
      show: true,
      position: 'insideEndTop' as const,
      color: breachColor,
      formatter: () => `Threshold ${format(threshold)}`,
    },
    data: [{ yAxis: threshold }],
  };

  const series: NonNullable<EChartsOption['series']> = preview.groups.map((group, i) => {
    const bySlot = new Map(group.points.map((p) => [Date.parse(p.time), p.value]));
    const data = times.map((t) => {
      const v = bySlot.get(t);
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    });
    for (const v of data) if (v !== null && v > dataMax) dataMax = v;
    const color = colors[i % Math.max(colors.length, 1)] ?? breachColor;
    return {
      type: 'line' as const,
      name: groupName(group.values),
      data,
      connectNulls: false,
      symbol: 'circle',
      symbolSize: (_value: unknown, params: { dataIndex: number }) =>
        breaching(data[params.dataIndex]) ? BREACH_SYMBOL_SIZE : 0,
      lineStyle: { color, width: 1.75 },
      itemStyle: { color: (params: { dataIndex: number }) => (breaching(data[params.dataIndex]) ? breachColor : color) },
      emphasis: { focus: 'series' as const },
      ...(i === 0 ? { markLine } : {}),
    };
  });
  // Without a group the threshold still has a series to hang on.
  if (series.length === 0) series.push({ type: 'line' as const, data: [], markLine });

  const max = Math.max(dataMax, Number.isFinite(threshold) ? threshold : 0) * HEADROOM || 1;

  return {
    backgroundColor: theme.backgroundColor,
    toolbox: { show: false },
    legend: { show: false },
    grid: { left: 8, right: 24, top: 16, bottom: 8, containLabel: true },
    tooltip: {
      ...getTooltipStyle(),
      trigger: 'axis',
      confine: true,
      formatter: (params: any) => {
        const list = (Array.isArray(params) ? params : [params]).filter(
          (p: any) => p && typeof p.value === 'number' && Number.isFinite(p.value)
        );
        if (list.length === 0) return '';
        const head = escapeHtml(labels[list[0].dataIndex] ?? '');
        const rows = list
          .map(
            (p: any) =>
              `<span style="color:${escapeHtml(p.color)}">&#9679;</span> ${escapeHtml(p.seriesName)}: ` +
              `<b>${escapeHtml(format(Number(p.value)))}</b>`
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
      axisLabel: { ...axis.axisLabel, hideOverlap: true, alignMinLabel: 'left', alignMaxLabel: 'right' },
    },
    yAxis: {
      type: 'value',
      min: 0,
      max,
      ...(measure === 'count' ? { minInterval: 1 } : {}),
      ...axis,
      axisLabel: { ...axis.axisLabel, formatter: (v: number) => format(v) },
    },
    series,
  };
}
