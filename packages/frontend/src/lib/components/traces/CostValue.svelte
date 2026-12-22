<script lang="ts">
  import type { Cost } from '$lib/api/traces';
  import { AI_PRICES_URL, costExplanation, costLabel } from './cost';

  interface Props {
    cost: Cost | null | undefined;
    /** Also write why the cost is partial or missing, with the link to set the price. */
    explain?: boolean;
  }

  let { cost, explain = false }: Props = $props();

  const reason = $derived(costExplanation(cost));
  const missing = $derived((cost?.missingModels.length ?? 0) > 0);
</script>

<span class="tabular-nums" title={reason || undefined} data-testid="cost">{costLabel(cost)}</span>
{#if explain && reason}
  <span class="block text-xs font-normal text-muted-foreground" data-testid="cost-reason">
    {reason}
    {#if missing}<a href={AI_PRICES_URL} class="text-primary-text hover:underline">Set price</a>{/if}
  </span>
{/if}
