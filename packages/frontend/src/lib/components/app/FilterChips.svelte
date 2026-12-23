<!-- The active filters under a ListFilters bar, each one with its way out. Nothing when there are none. -->
<script lang="ts">
  import { Button } from '$lib/components/ui/button';
  import X from '@lucide/svelte/icons/x';
  import type { FilterChip } from './filter-chips';

  interface Props {
    chips: FilterChip[];
    onClear: () => void;
  }

  let { chips, onClear }: Props = $props();
</script>

{#if chips.length > 0}
  <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Active filters">
    {#each chips as chip (chip.label)}
      <button
        type="button"
        class="inline-flex h-7 max-w-full items-center gap-1 rounded-full border bg-background pl-2.5 pr-1.5 text-xs font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-9"
        aria-label="Remove filter {chip.label}"
        onclick={chip.onRemove}
      >
        <span class="truncate">{chip.label}</span>
        <X class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    {/each}
    <Button variant="ghost" size="sm" class="h-7 px-2 text-xs max-md:h-9" onclick={onClear}>Clear</Button>
  </div>
{/if}
