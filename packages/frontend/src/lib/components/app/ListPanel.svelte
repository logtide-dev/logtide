<!--
  The one look of a list: a card, a bar with the count and the controls, the rows, the pages.
  A DataTable inside it takes the shaded header and the compact rows on its own; a hand written
  table goes into a ListFrame. Both place the key hints, so a page never does.
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { markListPanel } from './list-panel';

  interface Props {
    /** Accessible name of the card. */
    label?: string;
    /** How many there are in all. Left out, or while the first page loads, no number is shown. */
    count?: number | null;
    /** What is counted, one and many: `['error', 'errors']`. */
    noun?: [string, string];
    /** Text of the bar in place of the count. */
    title?: string;
    /** In place of the count, for a page whose lists need a heading element. */
    heading?: Snippet;
    /** Quiet text next to the count. */
    note?: string;
    loading?: boolean;
    /** Right side of the bar. */
    controls?: Snippet;
    /** Between the bar and the rows, full width: bulk actions, warnings. */
    notices?: Snippet;
    children: Snippet;
    /** Pages, or a button for more. */
    footer?: Snippet;
  }

  let {
    label = 'Results',
    count = null,
    noun = ['result', 'results'],
    title,
    heading,
    note,
    loading = false,
    controls,
    notices,
    children,
    footer,
  }: Props = $props();

  markListPanel();

  const many = $derived(noun[1].charAt(0).toUpperCase() + noun[1].slice(1));
  const text = $derived.by(() => {
    if (title) return title;
    if (loading && !count) return `Loading ${noun[1]}`;
    if (count === null) return many;
    return `${count.toLocaleString('en-US')} ${count === 1 ? noun[0] : noun[1]}`;
  });
</script>

<section aria-label={label} class="min-w-0 rounded-lg border bg-card text-card-foreground">
  <div class="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 border-b px-3 py-2 text-sm">
    {#if heading}
      {@render heading()}
    {:else}
      <span class="font-medium tabular-nums" data-testid="list-count">{text}</span>
    {/if}
    {#if note}<span class="text-muted-foreground">{note}</span>{/if}
    {#if controls}
      <div class="ml-auto flex flex-wrap items-center gap-2">{@render controls()}</div>
    {/if}
  </div>
  {#if notices}<div class="border-b px-3 py-2 empty:hidden">{@render notices()}</div>{/if}
  <div class="p-3">{@render children()}</div>
  {#if footer}<div class="border-t px-3 py-2 empty:hidden">{@render footer()}</div>{/if}
</section>
