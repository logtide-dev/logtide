<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import * as echarts from 'echarts';
  import type { IngestionStats } from '$lib/api/admin';
  import { themeStore } from '$lib/stores/theme';
  import { formatTimestamp } from '$lib/utils/datetime';
  import { formatBytes, formatCompact, formatCount } from '$lib/utils/format-number';
  import { chartColors, getAxisStyle, getLegendStyle, getTooltipStyle } from '$lib/utils/echarts-theme';

  interface Props {
    stats: IngestionStats;
    unit: 'bytes' | 'events';
  }

  let { stats, unit }: Props = $props();

  let container: HTMLDivElement;
  let chart: echarts.ECharts | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let unsubTheme: (() => void) | null = null;

  // Same colors as the platform activity chart.
  const SERIES = [
    { key: 'logs', name: 'Logs', color: chartColors.series.blue },
    { key: 'spans', name: 'Spans', color: chartColors.series.purple },
    { key: 'metrics', name: 'Metrics', color: chartColors.series.green },
  ] as const;

  const label = $derived(
    `${unit === 'bytes' ? 'Bytes' : 'Events'} received per time bucket, stacked by logs, spans and metrics`,
  );

  function option(): echarts.EChartsCoreOption {
    const axis = getAxisStyle();
    const format = unit === 'bytes' ? formatBytes : formatCount;
    const withDate = stats.bucketSeconds >= 6 * 3600;
    return {
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        ...getTooltipStyle(),
        valueFormatter: (v: unknown) => format(Number(v)),
      },
      legend: { ...getLegendStyle(), bottom: 0, data: SERIES.map((s) => s.name) },
      grid: { left: 8, right: 8, top: 16, bottom: 36, containLabel: true },
      xAxis: {
        type: 'category',
        ...axis,
        data: stats.timeline.map((t) => formatTimestamp(t.bucket, { precision: 'minute', withDate })),
      },
      yAxis: {
        type: 'value',
        ...axis,
        axisLabel: { ...axis.axisLabel, formatter: (v: number) => (unit === 'bytes' ? formatBytes(v) : formatCompact(v)) },
      },
      series: SERIES.map((s) => ({
        name: s.name,
        type: 'bar',
        stack: 'received',
        barMaxWidth: 28,
        itemStyle: { color: s.color },
        data: stats.timeline.map((t) => t[s.key][unit]),
      })),
    };
  }

  onMount(() => {
    chart = echarts.init(container);
    resizeObserver = new ResizeObserver(() => chart?.resize());
    resizeObserver.observe(container);
    unsubTheme = themeStore.subscribe(() => chart?.setOption(option(), true));
  });

  onDestroy(() => {
    resizeObserver?.disconnect();
    unsubTheme?.();
    chart?.dispose();
  });

  $effect(() => {
    const next = option();
    chart?.setOption(next, true);
  });
</script>

<div bind:this={container} class="h-[300px] w-full" role="img" aria-label={label}></div>
