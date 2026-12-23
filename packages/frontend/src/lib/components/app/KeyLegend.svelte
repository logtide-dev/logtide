<script lang="ts">
  import { shortcutsStore } from '$lib/stores/shortcuts';

  interface Props {
    /** Keys that work in the list below, in the order they are used. */
    items: { keys: string[]; text: string }[];
    /** On the top edge of the list, taking no room. */
    over?: boolean;
  }

  let { items, over = false }: Props = $props();
</script>

{#if $shortcutsStore.singleKeys}
  <p
    data-testid="list-keys"
    class="hidden items-center justify-end gap-x-3 text-[11px] text-muted-foreground [@media(hover:hover)_and_(min-width:768px)]:flex {over
      ? 'pointer-events-none relative z-10 !my-0 h-0 pr-2'
      : 'mb-1.5 h-5'}"
  >
    {#each items as item (item.text)}
      <span class="inline-flex items-center gap-1 {over ? 'rounded bg-card px-1' : ''}">
        {#each item.keys as key (key)}
          <kbd class="rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px]">{key}</kbd>
        {/each}
        {item.text}
      </span>
    {/each}
  </p>
{/if}
