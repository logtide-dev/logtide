<script lang="ts">
  import { onMount } from 'svelte';
  import * as echarts from 'echarts';
  import { themeStore } from '$lib/stores/theme';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { formatTimestamp, type TimestampStyle } from '$lib/utils/format-time';
  import DayZoneNote from '$lib/components/app/DayZoneNote.svelte';
  import { dayLabel } from '$lib/utils/day-buckets';
  import { panelTimeRangeToMs } from '@logtide/shared';
  import {
    chartColors,
    getAxisStyle,
    getTooltipStyle,
    getLegendStyle,
  } from '$lib/utils/echarts-theme';
  import type { TimeSeriesConfig } from '@logtide/shared';
  import { resolveSeriesLabel } from './series-labels';

  interface TimeSeriesPanelData {
    series: Array<{
      time: string;
      total: number;
      debug: number;
      info: number;
      warn: number;
      error: number;
      critical: number; partial?: true;
    }>;
    interval: string;
    // Absent on payloads cached before #305; hourly was the only bucket then.
    bucket?: string;
    /** Daily buckets only: the zone whose days they are. */
    dayZone?: string;
  }

  interface Props {
    config: TimeSeriesConfig;
    data: unknown;
    loading: boolean;
    error: string | null;
  }

  let { config, data }: Props = $props();
  let chartContainer: HTMLDivElement;
  let chart: echarts.ECharts | null = null;

  const typedData = $derived(data as TimeSeriesPanelData | null);

  function buildOption(): echarts.EChartsOption {
    const axisStyle = getAxisStyle();
    const tooltipStyle = getTooltipStyle();
    const legendStyle = getLegendStyle();
    const prefs = displayPreferences.get();
    const series = typedData?.series ?? [];
    // Axis label style follows the bucket (#305): day buckets show the date,
    // hourly buckets on a multi-day window need date + time to disambiguate
    // repeated clock times, everything else keeps time-of-day.
    const bucket = typedData?.bucket ?? '1h';
    const labelStyle: TimestampStyle =
      bucket === '1d'
        ? 'monthDay'
        : bucket === '1h' && panelTimeRangeToMs(config.interval) > 48 * 60 * 60 * 1000
          ? 'dateTime'
          : 'time';
    const showDebug = config.levels.includes('debug');
    const showInfo = config.levels.includes('info');
    const showWarn = config.levels.includes('warn');
    const showError = config.levels.includes('error');
    const showCritical = config.levels.includes('critical');

    const lineSeries: echarts.SeriesOption[] = [];
    if (showDebug) {
      lineSeries.push({
        name: resolveSeriesLabel('debug', config.seriesLabels),
        type: 'line',
        smooth: true,
        showSymbol: false,
        data: series.map((d) => d.debug),
        lineStyle: { color: chartColors.series.gray ?? '#9ca3af' },
        itemStyle: { color: chartColors.series.gray ?? '#9ca3af' },
      });
    }
    if (showInfo) {
      lineSeries.push({
        name: resolveSeriesLabel('info', config.seriesLabels),
        type: 'line',
        smooth: true,
        showSymbol: false,
        data: series.map((d) => d.info),
        lineStyle: { color: chartColors.series.green },
        itemStyle: { color: chartColors.series.green },
      });
    }
    if (showWarn) {
      lineSeries.push({
        name: resolveSeriesLabel('warn', config.seriesLabels),
        type: 'line',
        smooth: true,
        showSymbol: false,
        data: series.map((d) => d.warn),
        lineStyle: { color: chartColors.series.amber },
        itemStyle: { color: chartColors.series.amber },
      });
    }
    if (showError) {
      lineSeries.push({
        name: resolveSeriesLabel('error', config.seriesLabels),
        type: 'line',
        smooth: true,
        showSymbol: false,
        data: series.map((d) => d.error),
        lineStyle: { color: chartColors.series.red },
        itemStyle: { color: chartColors.series.red },
      });
    }
    if (showCritical) {
      lineSeries.push({
        name: resolveSeriesLabel('critical', config.seriesLabels),
        type: 'line',
        smooth: true,
        showSymbol: false,
        data: series.map((d) => d.critical),
        lineStyle: { color: chartColors.series.purple ?? '#a855f7' },
        itemStyle: { color: chartColors.series.purple ?? '#a855f7' },
      });
    }

    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'cross' }, ...tooltipStyle },
      legend: { bottom: 0, ...legendStyle },
      grid: { left: '3%', right: '4%', top: 8, bottom: 32, containLabel: true },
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
      series: lineSeries,
    };
  }

  onMount(() => {
    chart = echarts.init(chartContainer);
    chart.setOption(buildOption());

    const observer = new ResizeObserver(() => chart?.resize());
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
