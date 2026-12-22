<script lang="ts">
  import * as echarts from 'echarts';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import type { TraceVolumeBucket } from '$lib/api/traces';
  import { themeStore } from '$lib/stores/theme';
  import DayZoneNote from '$lib/components/app/DayZoneNote.svelte';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { armBrush } from './chart-brush';
  import { volumeOption, brushToTimeRange } from './volume-chart';

  interface Props {
    buckets: TraceVolumeBucket[];
    loading: boolean;
    bucketSeconds: number;
    /** Traces matching the filters, the title of the chart; null while unknown. */
    total?: number | null;
    onBrush: (range: { from: Date; to: Date } | null) => void;
  }

  let { buckets, loading, bucketSeconds, total = null, onBrush }: Props = $props();

  let container = $state<HTMLDivElement | null>(null);
  let chart = $state.raw<echarts.ECharts | null>(null);

  const hasData = $derived(buckets.some((b) => Number.isFinite(b.total) && b.total > 0));

  let lastEmitted = '';

  // Create the chart whenever the container is mounted, dispose when it goes.
  $effect(() => {
    const el = container;
    if (!el) return;
    const instance = echarts.init(el);
    instance.on('brushSelected', (params: any) => {
      const areas = params?.batch?.[0]?.areas;
      const range = areas?.[0]?.coordRange;
      if (!Array.isArray(areas) || areas.length === 0) {
        if (lastEmitted !== '') {
          lastEmitted = '';
          onBrush(null);
        }
        return;
      }
      if (!Array.isArray(range) || range.length < 2) return;
      const mapped = brushToTimeRange(range[0], range[1], buckets, bucketSeconds);
      if (!mapped) {
        lastEmitted = '';
        return;
      }
      const key = `${mapped.from.getTime()}:${mapped.to.getTime()}`;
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

  // Redraw on data, bucket width, theme and display preference changes.
  $effect(() => {
    void $themeStore;
    void $displayPreferences;
    const instance = chart;
    if (!instance || !hasData) return;
    instance.setOption(volumeOption(buckets, bucketSeconds), true);
    armBrush(instance, 'lineX');
  });

  // New data means the old brushed area no longer maps to anything.
  $effect(() => {
    void buckets;
    lastEmitted = '';
  });
</script>

<div>
  <div class="flex h-5 items-center justify-between gap-2">
    <h3 class="text-sm font-medium tabular-nums">{total === null ? 'Traces over time' : `${total.toLocaleString('en-US')} ${total === 1 ? 'trace' : 'traces'}`}</h3>
    <DayZoneNote zone={buckets[0]?.dayZone} partial={buckets[0]?.partial} class="ml-auto" />
    {#if hasData}<p class="text-xs text-muted-foreground">Drag to zoom</p>{/if}
  </div>
  {#if loading && buckets.length === 0}
    <div class="h-20 py-2 md:h-24"><Skeleton class="h-full w-full" /></div>
  {:else if !hasData}
    <div class="flex h-20 items-center justify-center text-sm text-muted-foreground md:h-24">No traces in this range</div>
  {:else}
    <div bind:this={container} class="h-20 w-full cursor-crosshair md:h-24" data-testid="trace-volume-chart"></div>
  {/if}
</div>
