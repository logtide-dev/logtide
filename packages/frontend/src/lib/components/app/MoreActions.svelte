<!-- The "..." menu of a page, a panel or a row: everything that is not the one main action. Nothing when it is empty. -->
<script lang="ts">
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import { Button } from '$lib/components/ui/button';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import type { MoreAction } from './more-actions';

  interface Props {
    actions: MoreAction[];
    label?: string;
    /** At the end of a row: no border, less tall. The label names the row ("Actions for Payments"). */
    row?: boolean;
    disabled?: boolean;
  }

  let { actions, label = 'More actions', row = false, disabled = false }: Props = $props();

  const groups = $derived([actions.filter((a) => !a.destructive), actions.filter((a) => a.destructive)].filter((g) => g.length > 0));
</script>

{#if actions.length > 0}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger>
      {#snippet child({ props })}
        <Button
          {...props}
          variant={row ? 'ghost' : 'outline'}
          size="icon"
          class="{row ? 'size-8' : 'size-9'} shrink-0 max-md:size-11"
          aria-label={label}
          {disabled}
        >
          <Ellipsis aria-hidden="true" />
        </Button>
      {/snippet}
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="end" class="min-w-52 max-w-[calc(100vw-1rem)]">
      {#each groups as group, i (i)}
        {#if i > 0}<DropdownMenu.Separator />{/if}
        {#each group as action (action.label)}
          {@const Icon = action.icon}
          <DropdownMenu.Item
            class="max-md:min-h-11 {action.destructive ? 'text-destructive-text' : ''} {action.reason ? 'text-muted-foreground' : ''}"

            disabled={action.disabled}
            onclick={() => action.onSelect?.()}
          >
            {#snippet child({ props })}
              {#if action.href}
                <a {...props} href={action.href}>
                  {#if Icon}<Icon aria-hidden="true" />{/if}
                  {action.label}
                </a>
              {:else}
                <div {...props}>
                  {#if Icon}<Icon aria-hidden="true" />{/if}
                  <span class="min-w-0">
                    {action.label}
                    {#if action.reason}<span class="block text-xs">{action.reason}</span>{/if}
                  </span>
                </div>
              {/if}
            {/snippet}
          </DropdownMenu.Item>
        {/each}
      {/each}
    </DropdownMenu.Content>
  </DropdownMenu.Root>
{/if}
