<script lang="ts">
  import * as echarts from 'echarts';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import type { SpanAggregateGroup } from '$lib/api/traces';
  import { themeStore } from '$lib/stores/theme';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import AnalyzeError from './AnalyzeError.svelte';
  import EstimatedHint from './EstimatedHint.svelte';
  import DayZoneNote from '$lib/components/app/DayZoneNote.svelte';
  import { storedTotal } from './estimated';
  import { formatMeasure, groupKey, groupName, measureValue, type GroupDim, type MeasureId } from './analyze-model';
  import { seriesColors, seriesOption } from './series-option';

  interface Props {
    groups: SpanAggregateGroup[];
    measure: MeasureId;
    bucketSeconds: number;
    dims: GroupDim[];
    serviceOrder: string[];
    loading: boolean;
    error?: string | null;
    /** The error is a query timeout. */
    timedOut?: boolean;
    /** Key of the isolated group (`groupKey`), or null. */
    isolated: string | null;
    /** The response is estimated (some group is); the groups say which ones. */
    estimated?: boolean;
    /** The selected range: the axis spans it. */
    from?: Date;
    to?: Date;
    onIsolate: (key: string | null) => void;
    onRetry?: () => void;
  }

  let {
    groups,
    measure,
    bucketSeconds,
    dims,
    serviceOrder,
    loading,
    error = null,
    timedOut = false,
    isolated,
    estimated = false,
    from,
    to,
    onIsolate,
    onRetry,
  }: Props = $props();

  let container = $state<HTMLDivElement | null>(null);
  let chart = $state.raw<echarts.ECharts | null>(null);

  const firstDimIsService = $derived(dims.length > 0 && 'field' in dims[0] && dims[0].field === 'service');
  const hasPoints = $derived(groups.some((g) => (g.series?.length ?? 0) > 0));
  const showEstimated = $derived(estimated || groups.some((g) => g.estimated === true));
  const colors = $derived(seriesColors(groups, firstDimIsService, serviceOrder));

  $effect(() => {
    const el = container;
    if (!el) return;
    const instance = echarts.init(el);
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

  // Redraw on data, measure, isolation, theme and display preference changes.
  $effect(() => {
    void $themeStore;
    void $displayPreferences;
    const instance = chart;
    if (!instance || !hasPoints) return;
    // The theme store has switched the root class by now, so the tokens resolve to the new theme.
    instance.setOption(seriesOption({ groups, measure, bucketSeconds, colors, isolated, from, to }), true);
  });

  function toggle(key: string) {
    onIsolate(isolated === key ? null : key);
  }
</script>

{#if error}
  <AnalyzeError message={error} {timedOut} {onRetry} />
{:else if loading && groups.length === 0}
  <Skeleton height="260px" width="100%" />
{:else if groups.length === 0 || !hasPoints}
  <div class="flex h-[260px] items-center justify-center rounded-lg border border-dashed text-sm text-muted-foreground">
    No spans match
  </div>
{:else}
  <div class="space-y-2 {loading ? 'opacity-60' : ''}" aria-busy={loading}>
    <div bind:this={container} class="h-56 w-full sm:h-64" data-testid="analyze-series-chart"></div>
    <!-- Daily points carry percentiles, which hours do not add up to: they are UTC days. -->
    <DayZoneNote zone={bucketSeconds >= 86400 ? 'UTC' : null} />
    <ul class="grid gap-x-4 gap-y-0.5 sm:grid-cols-2 xl:grid-cols-3" aria-label="Series">
      {#each groups as group, i (groupKey(group.values))}
        {@const key = groupKey(group.values)}
        {@const dimmed = isolated !== null && isolated !== key}
        <li class="min-w-0">
          <button
            type="button"
            class="flex h-7 w-full items-center gap-2 rounded px-1.5 text-left text-xs hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring {isolated === key ? 'bg-muted' : ''} {dimmed ? 'opacity-50' : ''}"
            aria-pressed={isolated === key}
            title={groupName(group.values)}
            onclick={() => toggle(key)}
          >
            <span class="size-2.5 shrink-0 rounded-full" style="background-color: {colors[i]}" aria-hidden="true"></span>
            <span class="min-w-0 flex-1 truncate">{groupName(group.values)}</span>
            <span class="shrink-0 tabular-nums text-muted-foreground">{formatMeasure(measureValue(group, measure), measure, { estimated: group.estimated })}</span>
          </button>
        </li>
      {/each}
    </ul>
    {#if showEstimated}
      <EstimatedHint stored={storedTotal(groups)} />
    {/if}
  </div>
{/if}
