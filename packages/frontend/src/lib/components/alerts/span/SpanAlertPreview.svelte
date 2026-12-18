<!--
  Preview of a span alert rule: the measure over the last 24 hours (6 hours for
  1 minute windows) with the threshold line and how many times the rule would
  have fired. The box has one fixed height, so loading, an answer, an error or
  an empty window never move what is below it.
-->
<script lang="ts">
  import * as echarts from 'echarts';
  import type { MetricAlertCondition } from '@logtide/shared';
  import type { SpanAlertPreview } from '$lib/api/alerts';
  import { themeStore } from '$lib/stores/theme';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { cssColor } from '$lib/utils/echarts-theme';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import { spanPreviewOption } from './span-preview-option';

  interface Props {
    preview: SpanAlertPreview | null;
    loading: boolean;
    error: string | null;
    unit: string;
    condition?: MetricAlertCondition;
  }

  let { preview, loading, error, unit, condition = 'above' }: Props = $props();

  const TOKENS = 8;
  /** Used only when a token is empty (jsdom, SSR). */
  const FALLBACK = 'hsl(217 85% 50%)';

  let container = $state<HTMLDivElement | null>(null);
  let chart = $state.raw<echarts.ECharts | null>(null);

  const hasData = $derived(!!preview && preview.groups.some((g) => g.points.some((p) => p.value !== null)));
  const hours = $derived(
    preview ? Math.max(1, Math.round((Date.parse(preview.to) - Date.parse(preview.from)) / 3_600_000)) : 24
  );
  const times = $derived(preview ? preview.wouldFire : 0);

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

  // Redraw on data, condition, theme and display preference changes.
  $effect(() => {
    void $themeStore;
    void $displayPreferences;
    const instance = chart;
    if (!instance) return;
    if (!preview || !hasData) {
      instance.clear();
      return;
    }
    // The theme store has switched the root class by now, so the tokens resolve to the new theme.
    const colors = Array.from({ length: TOKENS }, (_, i) => cssColor(`--trace-${i + 1}`, FALLBACK));
    instance.setOption(spanPreviewOption(preview, colors, unit, condition), true);
  });
</script>

<div class="space-y-1.5" data-testid="span-alert-preview">
  <p class="flex min-h-5 flex-wrap items-center gap-x-2 text-sm" data-testid="span-preview-summary">
    {#if preview}
      <span class={loading ? 'opacity-60' : ''}>
        Would have fired {times.toLocaleString('en-US')} {times === 1 ? 'time' : 'times'} in the last {hours.toLocaleString('en-US')} hours
      </span>
      {#if preview.estimated}
        <span class="rounded border bg-secondary px-1.5 text-xs text-secondary-foreground">estimated</span>
      {/if}
    {:else if loading}
      <span class="text-muted-foreground">Calculating the preview</span>
    {:else}
      <span class="text-muted-foreground">Preview</span>
    {/if}
  </p>
  <div class="relative h-56 w-full overflow-hidden rounded-md border" data-testid="span-preview-box" aria-busy={loading}>
    <div
      bind:this={container}
      class="absolute inset-0 transition-opacity {loading ? 'opacity-60' : ''}"
      data-testid="span-preview-chart"
    ></div>
    {#if error}
      <div class="absolute inset-0 flex items-center justify-center bg-background/90 px-4 text-center text-sm text-muted-foreground" role="status">
        <span class="min-w-0 break-words">{error}</span>
      </div>
    {:else if !preview && loading}
      <div class="absolute inset-0 bg-background/90 p-3">
        <Skeleton height="100%" width="100%" />
      </div>
    {:else if !preview}
      <div class="absolute inset-0 flex items-center justify-center bg-background px-4 text-center text-sm text-muted-foreground">
        The preview appears once the rule is complete
      </div>
    {:else if !hasData}
      <div class="absolute inset-0 flex items-center justify-center bg-background px-4 text-center text-sm text-muted-foreground">
        No spans in this window
      </div>
    {/if}
  </div>
  {#if preview?.groupsCapped}
    <p class="text-xs text-muted-foreground">Showing the top 5 of many groups</p>
  {/if}
</div>
