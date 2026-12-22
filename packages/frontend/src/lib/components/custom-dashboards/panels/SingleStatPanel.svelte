<script lang="ts">
  import type { SingleStatConfig } from '@logtide/shared';
  import { stateTone } from '$lib/utils/severity';
  import TrendingUp from '@lucide/svelte/icons/trending-up';
  import TrendingDown from '@lucide/svelte/icons/trending-down';
  import Minus from '@lucide/svelte/icons/minus';
  import TotalText from '$lib/components/app/TotalText.svelte';
  import { totalPrefix } from '$lib/utils/total-prefix';
  import type { TotalAccuracy } from '$lib/api/logs';

  interface SingleStatPanelData {
    value: number;
    trend: number;
    unit: 'count' | 'percent' | 'rate';
    metric: SingleStatConfig['metric'];
    /** Absent when exact. */
    accuracy?: TotalAccuracy;
  }

  interface Props {
    config: SingleStatConfig;
    data: unknown;
    loading: boolean;
    error: string | null;
  }

  let { config, data }: Props = $props();
  const typed = $derived(data as SingleStatPanelData | null);

  /** `bound`: a lower bound is never rounded up. */
  function formatValue(value: number, unit: string, bound: boolean): string {
    const short = (n: number) => (bound ? Math.floor(n * 10) / 10 : n).toFixed(1);
    if (unit === 'percent') return `${value.toFixed(1)}%`;
    if (unit === 'rate') return value >= 1000 ? `${short(value / 1000)}K/s` : `${short(value)}/s`;
    if (value >= 1_000_000) return `${short(value / 1_000_000)}M`;
    if (value >= 1_000) return `${short(value / 1_000)}K`;
    return value.toString();
  }

  function valueText(stat: SingleStatPanelData): string {
    const bound = stat.accuracy === 'lowerBound';
    // A share of counts that stopped early could be anything.
    if (bound && stat.unit === 'percent') return 'not known';
    return totalPrefix(stat.accuracy ?? null) + formatValue(stat.value, stat.unit, bound);
  }

  // For error_rate the convention is "lower is better": positive trend is bad.
  function trendIsPositive(metric: string, trend: number): boolean {
    if (metric === 'error_rate') return trend <= 0;
    return trend >= 0;
  }
</script>

<div class="flex flex-col justify-center items-start gap-1 p-4 h-full">
  {#if typed}
    <div class="text-3xl font-bold tracking-tight">
      <TotalText text={valueText(typed)} accuracy={typed.accuracy} />
    </div>
    {#if config.compareWithPrevious && typed.accuracy !== 'lowerBound'}
      {@const positive = trendIsPositive(typed.metric, typed.trend)}
      <div
        class="flex items-center gap-1 text-xs {positive ? stateTone('ok').text : stateTone('down').text}"
      >
        {#if typed.trend === 0}
          <Minus class="w-3 h-3" />
        {:else if typed.trend > 0}
          <TrendingUp class="w-3 h-3" />
        {:else}
          <TrendingDown class="w-3 h-3" />
        {/if}
        <span>
          {typed.accuracy === 'estimate' ? 'about ' : ''}{typed.trend > 0 ? '+' : ''}{typed.trend.toFixed(1)}
          {typed.unit === 'percent' ? 'pp' : '%'} vs prev period
        </span>
      </div>
    {/if}
  {:else}
    <div class="text-3xl font-bold tracking-tight text-muted-foreground">-</div>
  {/if}
</div>
