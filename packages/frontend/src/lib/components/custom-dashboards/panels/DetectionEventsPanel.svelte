<script lang="ts">
  import { onMount } from 'svelte';
  import * as echarts from 'echarts';
  import { themeStore } from '$lib/stores/theme';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { formatTimestamp } from '$lib/utils/format-time';
  import DayZoneNote from '$lib/components/app/DayZoneNote.svelte';
  import { dayLabel } from '$lib/utils/day-buckets';
  import {
    chartColors,
    getAxisStyle,
    getTooltipStyle,
    getLegendStyle,
  } from '$lib/utils/echarts-theme';
  import type { DetectionEventsConfig } from '@logtide/shared';

  interface DetectionEventsData {
    series: Array<{ time: string; count: number; partial?: true }>;
    totalDetections: number;
    bySeverity: Array<{ severity: string; count: number }>;
    dayZone?: string;
  }

  interface Props {
    config: DetectionEventsConfig;
    data: unknown;
    loading: boolean;
    error: string | null;
  }

  let { data }: Props = $props();
  let chartContainer: HTMLDivElement;
  let chart: echarts.ECharts | null = null;
  const typed = $derived(data as DetectionEventsData | null);

  function buildOption(): echarts.EChartsOption {
    const axisStyle = getAxisStyle();
    const tooltipStyle = getTooltipStyle();
    const legendStyle = getLegendStyle();
    const prefs = displayPreferences.get();
    const series = typed?.series ?? [];
    return {
      tooltip: { trigger: 'axis', axisPointer: { type: 'cross' }, ...tooltipStyle },
      legend: { bottom: 0, ...legendStyle },
      grid: { left: '3%', right: '4%', top: 8, bottom: 32, containLabel: true },
      xAxis: {
        type: 'category',
        boundaryGap: true,
        data: series.map((d) =>
          typed?.dayZone ? dayLabel(d.time, typed.dayZone, d.partial) : formatTimestamp(d.time, 'dateTime', prefs),
        ),
        ...axisStyle,
      },
      yAxis: { type: 'value', minInterval: 1, ...axisStyle },
      series: [
        {
          name: 'Detections',
          type: 'bar',
          data: series.map((d) => d.count),
          itemStyle: { color: chartColors.series.purple },
        },
      ],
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
    if (chart && typed) {
      chart.setOption(buildOption(), true);
    }
  });
</script>

<div class="w-full h-full flex flex-col">
  <div class="px-3 pt-2 pb-1 flex items-center justify-between text-xs text-muted-foreground">
    <span>Total: <strong class="text-foreground">{typed?.totalDetections ?? 0}</strong></span>
    {#if typed?.bySeverity}
      <span class="flex gap-2">
        {#each typed.bySeverity as sev}
          <span class="capitalize">{sev.severity}: {sev.count}</span>
        {/each}
      </span>
    {/if}
  </div>
  <div class="flex-1 min-h-0 p-3 pt-0">
    <div bind:this={chartContainer} class="w-full h-full"></div>
  </div>
  <DayZoneNote zone={typed?.dayZone} partial={typed?.series.some((d) => d.partial)} class="shrink-0 px-3 pb-2" />
</div>
