<script lang="ts">
  import * as echarts from 'echarts';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import type { LatencyHistogram as LatencyHistogramData } from '$lib/api/traces';
  import { themeStore } from '$lib/stores/theme';
  import { getEChartsTheme, getTooltipStyle, getAxisStyle } from '$lib/utils/echarts-theme';
  import { levelTone } from '$lib/utils/severity';
  import { escapeHtml } from '$lib/utils/html';
  import EstimatedHint from './EstimatedHint.svelte';
  import { formatMeasure } from './analyze-model';
  import { armBrush } from './chart-brush';
  import { bucketAxisLabel, bucketInSelection, bucketLabel, brushToRange } from './histogram';

  interface Props {
    data: LatencyHistogramData | null;
    loading: boolean;
    selection: { minMs: number | null; maxMs: number | null };
    onBrush: (range: { minMs: number; maxMs: number | null } | null) => void;
    /** Strip variant, as tall as the log volume histogram. */
    compact?: boolean;
  }

  let { data, loading, selection, onBrush, compact = false }: Props = $props();

  let container = $state<HTMLDivElement | null>(null);
  let chart = $state.raw<echarts.ECharts | null>(null);

  const total = $derived(
    data ? data.counts.reduce((sum, c) => sum + (Number.isFinite(c) ? c : 0), 0) : 0,
  );
  const hasSelection = $derived(selection.minMs !== null || selection.maxMs !== null);

  let lastEmitted = '';

  function buildOption() {
    if (!data) return {};
    const theme = getEChartsTheme();
    const axis = getAxisStyle();
    const color = levelTone('info').chart;
    const bounds = data.bounds;
    const items = data.counts.map((count, i) => ({
      value: Number.isFinite(count) ? count : 0,
      itemStyle: {
        color,
        opacity: !hasSelection || bucketInSelection(bounds, i, selection) ? 1 : 0.3,
      },
    }));
    return {
      backgroundColor: theme.backgroundColor,
      toolbox: { show: false },
      grid: compact
        ? { left: 8, right: 8, top: 8, bottom: 4, containLabel: true }
        : { left: 44, right: 16, top: 16, bottom: 40 },
      tooltip: {
        ...getTooltipStyle(),
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        formatter: (params: any) => {
          const p = Array.isArray(params) ? params[0] : params;
          const idx = p?.dataIndex ?? 0;
          const estimated = data?.estimated === true;
          const count = formatMeasure(Number(p?.value ?? 0), 'count', { estimated });
          return `${escapeHtml(bucketLabel(bounds, idx))}<br/><b>${escapeHtml(count)}</b> requests${estimated ? '<br/>estimated' : ''}`;
        },
      },
      brush: {
        toolbox: [],
        xAxisIndex: 0,
        brushType: 'lineX',
        brushMode: 'single',
        throttleType: 'debounce',
        throttleDelay: 200,
        brushStyle: { color: `${color}33`, borderColor: color },
      },
      xAxis: {
        type: 'category',
        data: data.counts.map((_, i) => bucketAxisLabel(bounds, i)),
        ...axis,
        axisLabel: compact
          ? { ...axis.axisLabel, interval: 'auto', rotate: 0, fontSize: 10, hideOverlap: true }
          : { ...axis.axisLabel, interval: 0, rotate: 0, fontSize: 10 },
        ...(compact ? { axisTick: { show: false } } : {}),
      },
      yAxis: compact
        ? {
            type: 'value',
            minInterval: 1,
            splitNumber: 2,
            axisLabel: { ...axis.axisLabel, formatter: (value: number) => value.toLocaleString('en-US') },
            splitLine: axis.splitLine,
          }
        : { type: 'value', minInterval: 1, ...axis },
      series: [{ type: 'bar', data: items, barCategoryGap: '15%' }],
    };
  }

  // Create the chart whenever the container is mounted, dispose when it goes.
  $effect(() => {
    const el = container;
    if (!el) return;
    const instance = echarts.init(el);
    instance.on('brushSelected', (params: any) => {
      const area = params?.batch?.[0]?.areas?.[0];
      const range = area?.coordRange;
      if (!data || !Array.isArray(range) || range.length < 2) return;
      const mapped = brushToRange(data.bounds, range[0], range[1]);
      const key = `${mapped.minMs}:${mapped.maxMs}`;
      if (key === lastEmitted) return;
      lastEmitted = key;
      onBrush(mapped);
    });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => instance.resize());
      observer.observe(el);
    }
    chart = instance;
    return () => {
      observer?.disconnect();
      instance.dispose();
      chart = null;
    };
  });

  // Redraw on data, selection and theme changes.
  $effect(() => {
    void $themeStore;
    const instance = chart;
    if (!instance || !data) return;
    instance.setOption(buildOption());
    armBrush(instance, 'lineX');
  });

  // When the selection is removed from outside (duration chip, clear all, URL change),
  // forget the dedup key and wipe the drawn brush area so the same range can be re-brushed.
  let hadSelection = false;
  $effect(() => {
    const has = hasSelection;
    const instance = chart;
    if (hadSelection && !has) {
      lastEmitted = '';
      instance?.dispatchAction({ type: 'brush', areas: [] });
    }
    hadSelection = has;
  });

  function clearSelection() {
    lastEmitted = '';
    chart?.dispatchAction({ type: 'brush', areas: [] });
    onBrush(null);
  }
</script>

<div class={compact ? '' : 'space-y-2'}>
  <div class="flex items-center justify-between gap-2 {compact ? 'h-5' : ''}">
    <h3 class="text-sm font-medium">Latency distribution</h3>
    {#if hasSelection}
      <Button variant="ghost" size="sm" class={compact ? 'h-5 px-1.5 text-xs' : ''} onclick={clearSelection}>Clear selection</Button>
    {:else if total > 0}
      <span class="text-xs text-muted-foreground">{compact ? 'Drag to filter by duration' : 'Drag across the bars to filter by duration'}</span>
    {/if}
  </div>
  {#if loading && !data}
    <div class="{compact ? 'h-20 md:h-24' : 'h-48'} py-2"><Skeleton class="h-full w-full" /></div>
  {:else if !data || total === 0}
    {#if compact}
      <div class="flex h-20 items-center justify-center text-sm text-muted-foreground md:h-24">No requests in this range</div>
    {:else}
      <EmptyState variant="no-data" title="No requests in this range" />
    {/if}
  {:else}
    <div
      bind:this={container}
      class="{compact ? 'h-20 cursor-crosshair md:h-24' : 'h-48'} w-full"
      data-testid="latency-histogram"
    ></div>
    {#if data.estimated && !compact}
      <EstimatedHint />
    {/if}
  {/if}
</div>
