<script lang="ts">
  import IconTip from './IconTip.svelte';
  import { totalExplanation } from '$lib/utils/total-prefix';
  import type { TotalAccuracy } from '$lib/api/logs';

  interface Props {
    text: string;
    /** Set when the figure is not exact: a tooltip then says why. */
    accuracy?: TotalAccuracy | null;
  }

  let { text, accuracy = null }: Props = $props();
</script>

{#if accuracy}
  <IconTip label={totalExplanation(accuracy)}>
    {#snippet trigger({ props })}
      <button {...props} type="button" class="cursor-help text-left">{text}</button>
    {/snippet}
  </IconTip>
{:else}
  {text}
{/if}
