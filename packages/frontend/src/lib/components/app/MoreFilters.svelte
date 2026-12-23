<!--
  The end of a ListFilters bar. On a wide screen: the filters used most, then a "More filters" button
  with the rare ones in a popover. On a phone: one "Filters" button with all of them in a sheet.
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import * as Popover from '$lib/components/ui/popover';
  import * as Sheet from '$lib/components/ui/sheet';
  import { Button } from '$lib/components/ui/button';
  import { isMobile } from '$lib/stores/media-query';
  import ListFilter from '@lucide/svelte/icons/list-filter';

  interface Props {
    /** Filters that stay in the bar. */
    main: Snippet;
    /** How many of them are active: on a phone they are behind the button too. */
    mainCount: number;
    /** The rare filters. */
    children: Snippet;
    /** How many of the rare ones are active. */
    count: number;
  }

  let { main, mainCount, children, count }: Props = $props();

  let open = $state(false);
  const shown = $derived($isMobile ? mainCount + count : count);
  const name = $derived($isMobile ? 'Filters' : 'More filters');

  // Turning the phone must not leave a popover open where a sheet was.
  $effect(() => {
    void $isMobile;
    open = false;
  });
</script>

{#snippet trigger(props: Record<string, unknown>)}
  <Button {...props} variant="outline" size="sm" class="max-md:h-11 max-md:flex-1" aria-label={shown > 0 ? `${name}, ${shown} active` : name}>
    <ListFilter aria-hidden="true" />
    {name}
    {#if shown > 0}
      <span data-testid="filters-count" class="rounded-full bg-primary px-1.5 text-xs tabular-nums text-primary-foreground">{shown}</span>
    {/if}
  </Button>
{/snippet}

{#if $isMobile}
  {@render trigger({ onclick: () => (open = true), 'aria-haspopup': 'dialog', 'aria-expanded': open })}
  <Sheet.Root bind:open>
    <Sheet.Content side="bottom" class="gap-4 rounded-t-lg p-4">
      <Sheet.Title class="text-lg font-semibold">Filters</Sheet.Title>
      <Sheet.Description class="sr-only">The list changes as you choose.</Sheet.Description>
      <div class="space-y-2">{@render main()}</div>
      <div class="space-y-4">{@render children()}</div>
      <Button class="sticky bottom-0 h-11 w-full shrink-0" onclick={() => (open = false)}>Show results</Button>
    </Sheet.Content>
  </Sheet.Root>
{:else}
  {@render main()}
  <Popover.Root bind:open>
    <Popover.Trigger>
      {#snippet child({ props })}{@render trigger(props)}{/snippet}
    </Popover.Trigger>
    <Popover.Content align="end" class="w-80 space-y-4" aria-label="More filters">{@render children()}</Popover.Content>
  </Popover.Root>
{/if}
