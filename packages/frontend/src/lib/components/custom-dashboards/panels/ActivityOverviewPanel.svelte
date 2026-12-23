<script lang="ts">
  import { onMount } from 'svelte';
  import * as echarts from 'echarts';
  import { themeStore } from '$lib/stores/theme';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { formatTimestamp } from '$lib/utils/format-time';
  import DayZoneNote from '$lib/components/app/DayZoneNote.svelte';
  import { dayLabel } from '$lib/utils/day-buckets';
  import { legendSpace } from '$lib/utils/legend-space';
  import {
    chartColors,
    getAxisStyle,
    getTooltipStyle,
    getLegendStyle,
  } from '$lib/utils/echarts-theme';
  import type {
    ActivityOverviewConfig,
    ActivityOverviewSeries,
  } from '@logtide/shared';

  interface ActivityOverviewPanelData {
    series: Array<{
      time: string;
      logs: number;
      log_errors: number;
      spans: number;
      span_errors: number;
      detections: number;
      alerts: number; partial?: true;
    }>;
    timeRange: string;
    bucket: 'hour' | 'day';
    dayZone?: string;
    enabled: ActivityOverviewSeries[];
  }

  interface Props {
    config: ActivityOverviewConfig;
    data: unknown;
    loading: boolean;
    error: string | null;
  }

  let { config, data }: Props = $props();
  let chartContainer: HTMLDivElement;
  let chart: echarts.ECharts | null = null;

  const typedData = $derived(data as ActivityOverviewPanelData | null);

  const SERIES_META: Record<
    ActivityOverviewSeries,
    { label: string; color: string; key: keyof ActivityOverviewPanelData['series'][number] }
  > = {
    logs: { label: 'Logs', color: chartColors.series.blue, key: 'logs' },
    log_errors: { label: 'Log errors', color: chartColors.series.red, key: 'log_errors' },
    spans: { label: 'Spans', color: chartColors.series.green, key: 'spans' },
    span_errors: { label: 'Span errors', color: chartColors.series.amber, key: 'span_errors' },
    detections: { label: 'Detections', color: chartColors.series.purple ?? '#a855f7', key: 'detections' },
    alerts: { label: 'Alerts', color: chartColors.series.gray ?? '#9ca3af', key: 'alerts' },
  };

  /** Room under the plot for the legend, which wraps when the panel is narrow. */
  function gridBottom(): number {
    return legendSpace(
      config.series.map((s) => SERIES_META[s].label),
      chart?.getWidth() ?? 0,
    );
  }

  function buildOption(): echarts.EChartsOption {
    const axisStyle = getAxisStyle();
    const tooltipStyle = getTooltipStyle();
    const legendStyle = getLegendStyle();
    const prefs = displayPreferences.get();
    const series = typedData?.series ?? [];
    const bucket = typedData?.bucket ?? 'hour';
    const labelStyle = bucket === 'day' ? 'monthDay' : 'time';
    const enabled = config.series;

    const chartSeries: echarts.SeriesOption[] = enabled.map((s) => {
      const meta = SERIES_META[s];
      return {
        name: meta.label,
        type: 'line',
        smooth: true,
        showSymbol: false,
        data: series.map((d) => Number(d[meta.key] ?? 0)),
        lineStyle: { color: meta.color },
        itemStyle: { color: meta.color },
      };
    });

    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'cross' }, ...tooltipStyle },
      legend: { bottom: 0, ...legendStyle },
      grid: { left: '3%', right: '4%', top: 8, bottom: gridBottom(), containLabel: true },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: series.map((d) =>
          typedData?.dayZone ? dayLabel(d.time, typedData.dayZone, d.partial) : formatTimestamp(d.time, labelStyle, prefs),
        ),
        ...axisStyle,
      },
      yAxis: {
        type: 'value',
        minInterval: 1,
        ...axisStyle,
      },
      series: chartSeries,
    };
  }

  onMount(() => {
    chart = echarts.init(chartContainer);
    chart.setOption(buildOption());

    const observer = new ResizeObserver(() => {
      chart?.resize();
      chart?.setOption({ grid: { bottom: gridBottom() } });
    });
    observer.observe(chartContainer);

    const unsub = themeStore.subscribe(() => {
      if (chart) chart.setOption(buildOption(), true);
    });
    // Axis labels are built inside buildOption(), not in markup, so the clock
    // preference has to trigger a redraw explicitly.
    const unsubPrefs = displayPreferences.subscribe(() => {
      if (chart) chart.setOption(buildOption(), true);
    });

    return () => {
      observer.disconnect();
      unsub();
      unsubPrefs();
      chart?.dispose();
    };
  });

  $effect(() => {
    if (chart && typedData) {
      chart.setOption(buildOption(), true);
    }
  });
</script>

<div class="flex h-full w-full flex-col p-3">
  <div bind:this={chartContainer} class="min-h-0 w-full flex-1"></div>
  <DayZoneNote zone={typedData?.dayZone} partial={typedData?.series.some((d) => d.partial)} class="shrink-0 pt-1" />
</div>
