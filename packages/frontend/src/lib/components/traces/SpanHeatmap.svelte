<script lang="ts">
  import * as echarts from 'echarts';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import type { SpanHeatmapResponse } from '$lib/api/traces';
  import { themeStore } from '$lib/stores/theme';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import AnalyzeError from './AnalyzeError.svelte';
  import EstimatedHint from './EstimatedHint.svelte';
  import { armBrush } from './chart-brush';
  import { heatmapOption, heatmapStarts, selectionToFilters, type HeatmapSelection } from './heatmap-model';
  import DayZoneNote from '$lib/components/app/DayZoneNote.svelte';

  interface Props {
    data: SpanHeatmapResponse | null;
    loading: boolean;
    error?: string | null;
    /** The error is a query timeout. */
    timedOut?: boolean;
    from: Date;
    to: Date;
    /** Plot the error counts instead of the span counts. */
    showErrors: boolean;
    onSelect: (selection: HeatmapSelection) => void;
    onRetry?: () => void;
  }

  let { data, loading, error = null, timedOut = false, from, to, showErrors, onSelect, onRetry }: Props = $props();

  let container = $state<HTMLDivElement | null>(null);
  let chart = $state.raw<echarts.ECharts | null>(null);
  let lastEmitted = '';

  const total = $derived(data ? data.cells.reduce((sum, c) => sum + (c.count > 0 ? c.count : 0), 0) : 0);
  const errorTotal = $derived(data ? data.cells.reduce((sum, c) => sum + (c.errorCount > 0 ? c.errorCount : 0), 0) : 0);
  const hasData = $derived(total > 0 && (!showErrors || errorTotal > 0));

  const clamp = (n: number, max: number) => Math.min(Math.max(Math.round(n), 0), max);

  function onBrushSelected(params: any) {
    const area = params?.batch?.[0]?.areas?.[0];
    const range = area?.coordRange;
    if (!area) {
      lastEmitted = '';
      return;
    }
    if (!data || !Array.isArray(range) || !Array.isArray(range[0]) || !Array.isArray(range[1])) return;
    const starts = heatmapStarts(data, from, to);
    if (starts.length === 0) return;
    const [rx, ry] = range as [number[], number[]];
    const lastX = starts.length - 1;
    const lastY = data.bounds.length;
    const x: [number, number] = [clamp(Math.min(rx[0], rx[1]), lastX), clamp(Math.max(rx[0], rx[1]), lastX)];
    const y: [number, number] = [clamp(Math.min(ry[0], ry[1]), lastY), clamp(Math.max(ry[0], ry[1]), lastY)];
    const key = `${x}:${y}`;
    if (key === lastEmitted) return;
    lastEmitted = key;
    onSelect(selectionToFilters(x, y, starts, data.bounds, data.bucketSeconds));
  }

  // Create the chart whenever the container is mounted, dispose when it goes.
  $effect(() => {
    const el = container;
    if (!el) return;
    const instance = echarts.init(el);
    instance.on('brushSelected', onBrushSelected);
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

  // Redraw on data, range, errors toggle, theme and display preference changes.
  $effect(() => {
    void $themeStore;
    void $displayPreferences;
    const instance = chart;
    if (!instance || !data || !hasData) return;
    instance.setOption(heatmapOption({ data, from, to, showErrors }), true);
    armBrush(instance, 'rect');
  });

  // New data means the old rectangle no longer maps to anything.
  $effect(() => {
    void data;
    lastEmitted = '';
    chart?.dispatchAction({ type: 'brush', areas: [] });
  });
</script>

{#if error}
  <AnalyzeError message={error} {timedOut} {onRetry} />
{:else if loading && !data}
  <Skeleton height="288px" width="100%" />
{:else if !data || total === 0}
  <div class="flex h-[288px] items-center justify-center rounded-lg border border-dashed text-sm text-muted-foreground">
    No spans in this range
  </div>
{:else if showErrors && errorTotal === 0}
  <div class="flex h-[288px] items-center justify-center rounded-lg border border-dashed text-sm text-muted-foreground">
    No errors in this range
  </div>
{:else}
  <div class="space-y-1 {loading ? 'opacity-60' : ''}" aria-busy={loading}>
    <div
      bind:this={container}
      class="h-72 w-full"
      role="img"
      aria-label="Span duration over time heatmap"
      data-testid="span-heatmap"
    ></div>
    <p class="text-xs text-muted-foreground">Drag a rectangle to filter by time and duration</p>
    <DayZoneNote zone={data.dayZone} />
    {#if data.estimated}
      <EstimatedHint />
    {/if}
  </div>
{/if}
