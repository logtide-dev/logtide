<script lang="ts">
  import { shortcutsStore } from '$lib/stores/shortcuts';

  interface Props {
    /** Keys that work in the list below, in the order they are used. */
    items: { keys: string[]; text: string }[];
  }

  let { items }: Props = $props();
</script>

<!-- Keeps its height while empty, so the list does not move when its rows arrive. -->
{#if $shortcutsStore.singleKeys}
  <p
    data-testid="list-keys"
    class="mb-1.5 hidden h-5 items-center justify-end gap-x-3 text-[11px] text-muted-foreground [@media(hover:hover)_and_(min-width:768px)]:flex"
  >
    {#each items as item (item.text)}
      <span class="inline-flex items-center gap-1">
        {#each item.keys as key (key)}
          <kbd class="rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px]">{key}</kbd>
        {/each}
        {item.text}
      </span>
    {/each}
  </p>
{/if}
