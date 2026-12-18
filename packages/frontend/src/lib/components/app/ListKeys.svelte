<script lang="ts">
  import { keyboardList, type ListAbilities } from '$lib/utils/page-shortcuts';
  import KeyLegend from './KeyLegend.svelte';

  interface Props {
    /** The element that holds the rows (`data-list-row`). */
    list: HTMLElement | null | undefined;
  }

  let { list }: Props = $props();

  let can = $state.raw<ListAbilities>({ move: false, open: false, select: false });

  $effect(() => {
    if (!list) return;
    const detach = keyboardList((next) => (can = next))(list);
    return () => detach?.();
  });

  const items = $derived([
    ...(can.move ? [{ keys: ['J', 'K'], text: 'move' }] : []),
    ...(can.open ? [{ keys: ['Enter'], text: 'open' }] : []),
    ...(can.select ? [{ keys: ['X'], text: 'select' }] : []),
  ]);
</script>

<KeyLegend {items} />
