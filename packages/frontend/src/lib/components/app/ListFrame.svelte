<!-- Frame, shaded header, compact rows and key hints for a hand written table inside a ListPanel. -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import ListKeys from './ListKeys.svelte';

  interface Props {
    /** The rows carry `data-list-row`: the keys work on them and are shown above. */
    keys?: boolean;
    children: Snippet;
  }

  let { keys = false, children }: Props = $props();

  let list = $state<HTMLElement | null>(null);
</script>

{#if keys}<ListKeys {list} />{/if}
<!-- A cell that must keep a padding of its own marks it important. -->
<div
  bind:this={list}
  class="overflow-x-auto rounded-md border [&_:where(thead)]:bg-muted [&_:where(thead_th)]:h-9 [&_:where(thead_th)]:px-3 [&_:where(thead_th)]:py-0 [&_:where(thead_th)]:text-xs [&_:where(tbody_td)]:h-9 [&_:where(tbody_td)]:px-3 [&_:where(tbody_td)]:py-1"
>
  {@render children()}
</div>
