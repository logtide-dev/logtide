<!--
  A card that is closed until somebody opens it, with the bar of a ListPanel. What is in it is
  drawn when it is first opened and then kept, so nothing typed in it is lost by closing it.
  With `inset` it is the last part of another card, under a line, and draws no card of its own.
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';

  interface Props {
    /** Address of the part, for scrollToPart. */
    id: string;
    title: string;
    /** Quiet text next to the title. */
    note?: string;
    level?: 2 | 3;
    open?: boolean;
    inset?: boolean;
    children: Snippet;
  }

  let { id, title, note, level = 2, open = $bindable(false), inset = false, children }: Props = $props();

  let drawn = $state(false);
  $effect.pre(() => {
    if (open) drawn = true;
  });
</script>

<section {id} tabindex="-1" aria-labelledby="{id}-title" class="min-w-0 scroll-mt-4 focus:outline-none {inset ? 'border-t' : 'rounded-lg border bg-card text-card-foreground'}">
  <svelte:element this={`h${level}`}>
    <button
      type="button"
      class="flex {inset ? 'min-h-10 max-md:min-h-11' : 'min-h-12'} w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      aria-labelledby="{id}-title"
      aria-describedby={note ? `${id}-note` : undefined}
      aria-expanded={open}
      aria-controls="{id}-content"
      onclick={() => (open = !open)}
    >
      <ChevronRight class="size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none {open ? 'rotate-90' : ''}" aria-hidden="true" />
      <span class="flex min-w-0 flex-wrap items-baseline gap-x-3">
        <span id="{id}-title" class="font-medium">{title}</span>
        {#if note}<span id="{id}-note" class="font-normal text-muted-foreground">{note}</span>{/if}
      </span>
    </button>
  </svelte:element>
  <div id="{id}-content" hidden={!open} class="border-t p-3">
    {#if drawn}{@render children()}{/if}
  </div>
</section>
