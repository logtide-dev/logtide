<!-- The quiet "..." menu at the end of a row. What deletes something is set apart at the end. -->
<script lang="ts">
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import type { MoreAction } from '$lib/components/app/more-actions';

  interface Props {
    /** What the row is about, for its accessible name: "Actions for <name>". */
    name: string;
    actions: MoreAction[];
  }

  let { name, actions }: Props = $props();

  const groups = $derived([actions.filter((a) => !a.destructive), actions.filter((a) => a.destructive)].filter((g) => g.length > 0));
</script>

{#if actions.length > 0}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger
      class="inline-flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:size-11"
      aria-label="Actions for {name}"
    >
      <Ellipsis class="size-4" aria-hidden="true" />
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="end" class="min-w-48 max-w-[calc(100vw-1rem)]">
      {#each groups as group, i (i)}
        {#if i > 0}<DropdownMenu.Separator />{/if}
        {#each group as action (action.label)}
          {#if action.href}
            <DropdownMenu.Item class="max-md:min-h-11">
              {#snippet child({ props })}<a {...props} href={action.href}>{action.label}</a>{/snippet}
            </DropdownMenu.Item>
          {:else}
            <DropdownMenu.Item
              class="max-md:min-h-11 {action.destructive ? 'text-destructive-text' : ''}"
              disabled={action.disabled}
              onclick={() => action.onSelect?.()}
            >
              {action.label}
            </DropdownMenu.Item>
          {/if}
        {/each}
      {/each}
    </DropdownMenu.Content>
  </DropdownMenu.Root>
{/if}
