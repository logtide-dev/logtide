<script lang="ts">
  import * as echarts from 'echarts';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import type { TraceVolumeBucket } from '$lib/api/traces';
  import { themeStore } from '$lib/stores/theme';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { volumeOption, brushToTimeRange } from './volume-chart';

  interface Props {
    buckets: TraceVolumeBucket[];
    loading: boolean;
    bucketSeconds: number;
    onBrush: (range: { from: Date; to: Date } | null) => void;
  }

  let { buckets, loading, bucketSeconds, onBrush }: Props = $props();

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
    instance.dispatchAction({
      type: 'takeGlobalCursor',
      key: 'brush',
      brushOption: { brushType: 'lineX', brushMode: 'single' },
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
  });

  // New data means the old brushed area no longer maps to anything.
  $effect(() => {
    void buckets;
    lastEmitted = '';
  });
</script>

<div class="space-y-0.5">
  <h3 class="text-xs font-medium text-muted-foreground">Traces over time</h3>
  {#if loading && buckets.length === 0}
    <Skeleton height="48px" width="100%" />
  {:else if !hasData}
    <div class="flex h-[48px] items-center justify-center text-xs text-muted-foreground">
      No traces in this range
    </div>
  {:else}
    <div bind:this={container} class="h-[48px] w-full" data-testid="trace-volume-chart"></div>
  {/if}
</div>
