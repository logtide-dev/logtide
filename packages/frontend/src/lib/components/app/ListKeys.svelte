<script lang="ts">
  import { keyboardList, type ListAbilities } from '$lib/utils/page-shortcuts';
  import KeyLegend from './KeyLegend.svelte';

  interface Props {
    /** The element that holds the rows (`data-list-row`). */
    list: HTMLElement | null | undefined;
    /** The rows are on their way: the place of the keys is kept, so the list does not move. */
    loading?: boolean;
  }

  let { list, loading = false }: Props = $props();

  let can = $state.raw<ListAbilities>({ rows: false, used: false, move: false, open: false, select: false });

  $effect(() => {
    if (!list) return;
    const detach = keyboardList((next) => (can = next))(list);
    return () => detach?.();
  });

  // The keys follow the rows a moment later.
  const SETTLE_MS = 80;
  let settled = $state(false);
  $effect(() => {
    if (loading) {
      settled = false;
      return;
    }
    const timer = setTimeout(() => (settled = true), SETTLE_MS);
    return () => clearTimeout(timer);
  });

  // A line of their own above the list that has the keys when the page opens, no line on the others.
  // Once somebody uses a list the lines stay as they are: the row under the pointer must not move.
  let line = $state(true);
  $effect(() => {
    if (settled && !can.used) line = can.move;
  });

  const items = $derived([
    ...(can.move ? [{ keys: ['J', 'K'], text: 'move' }] : []),
    ...(can.open ? [{ keys: ['Enter'], text: 'open' }] : []),
    ...(can.select ? [{ keys: ['X'], text: 'select' }] : []),
  ]);
</script>

{#if !settled || (line && can.rows)}
  <KeyLegend {items} />
{:else if items.length > 0}
  <KeyLegend {items} over />
{/if}
