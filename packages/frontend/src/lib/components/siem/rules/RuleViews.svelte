<script lang="ts">
  import { toastStore } from '$lib/stores/toast';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import * as Popover from '$lib/components/ui/popover';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Columns3 from '@lucide/svelte/icons/columns-3';
  import X from '@lucide/svelte/icons/x';
  import type { RuleFilterValue } from './rule-filters';
  import {
    MAX_SAVED_VIEWS,
    OPTIONAL_COLUMNS,
    READY_VIEWS,
    sameFilters,
    savedViews,
    storeViews,
    type RuleView,
  } from './rule-views';

  interface Props {
    organizationId: string;
    filters: RuleFilterValue;
    onChoose: (filters: RuleFilterValue) => void;
    hidden: string[];
    onColumns: (hidden: string[]) => void;
  }

  let { organizationId, filters, onChoose, hidden, onColumns }: Props = $props();

  let saved = $state<RuleView[]>([]);
  let open = $state(false);
  let name = $state('');

  $effect(() => {
    saved = savedViews(organizationId);
  });

  function choose(view: RuleView) {
    open = false;
    onChoose(view.filters);
  }

  const all = $derived([...READY_VIEWS, ...saved]);
  const current = $derived(all.find((v) => sameFilters(v.filters, filters)));

  function save() {
    const label = name.trim();
    if (!label) return;
    if (READY_VIEWS.some((v) => v.name.toLowerCase() === label.toLowerCase())) {
      toastStore.error('That name is taken by a ready made view');
      return;
    }
    const next = [...saved.filter((v) => v.name !== label), { name: label, filters: { ...filters } }];
    if (next.length > MAX_SAVED_VIEWS) {
      toastStore.error(`At most ${MAX_SAVED_VIEWS} views can be saved`);
      return;
    }
    if (!storeViews(organizationId, next)) {
      toastStore.error('This browser does not keep saved views');
      return;
    }
    saved = next;
    open = false;
    name = '';
  }

  function remove(view: RuleView) {
    const before = saved;
    saved = saved.filter((v) => v.name !== view.name);
    storeViews(organizationId, saved);
    toastStore.successWithAction(`View "${view.name}" removed`, {
      label: 'Undo',
      onClick: () => {
        saved = before;
        storeViews(organizationId, before);
      },
    });
  }

  function toggleColumn(key: string, shown: boolean) {
    onColumns(shown ? hidden.filter((k) => k !== key) : [...hidden, key]);
  }
</script>

{#snippet choice(view: RuleView, hint?: string)}
  <button
    type="button"
    class="flex min-w-0 flex-1 items-start gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
    aria-pressed={current?.name === view.name}
    onclick={() => choose(view)}
  >
    <Check class="mt-0.5 size-4 shrink-0 {current?.name === view.name ? '' : 'invisible'}" aria-hidden="true" />
    <span class="min-w-0">
      <span class="block break-words">{view.name}</span>
      {#if hint}<span class="block text-xs text-muted-foreground">{hint}</span>{/if}
    </span>
  </button>
{/snippet}

<div class="flex items-center gap-2">
  <Popover.Root bind:open>
    <Popover.Trigger>
      {#snippet child({ props })}
        <Button {...props} variant="outline" size="sm" class="max-md:h-11">
          <span class="text-muted-foreground">View:</span>
          <span class="max-w-40 truncate">{current?.name ?? 'Custom'}</span>
          <ChevronDown class="opacity-50" aria-hidden="true" />
        </Button>
      {/snippet}
    </Popover.Trigger>
    <Popover.Content align="end" class="w-80 p-1">
      <ul aria-label="Views">
        {#each READY_VIEWS as view (view.name)}
          <li class="flex">{@render choice(view, view.hint)}</li>
        {/each}
        {#each saved as view (view.name)}
          <li class="flex items-center">
            {@render choice(view)}
            <Button variant="ghost" size="icon" class="size-8 max-md:size-11" aria-label="Remove view {view.name}" onclick={() => remove(view)}>
              <X aria-hidden="true" />
            </Button>
          </li>
        {/each}
      </ul>
      {#if !current}
        <form
          class="space-y-2 border-t p-2"
          onsubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <p class="text-xs text-muted-foreground">Keep the filters of now as a view, in this browser only.</p>
          <div class="flex gap-2">
            <Input class="h-9 max-md:h-11" aria-label="Name of the view" placeholder="Name" maxlength={40} bind:value={name} />
            <Button type="submit" size="sm" class="max-md:h-11" disabled={!name.trim()}>Save</Button>
          </div>
        </form>
      {/if}
    </Popover.Content>
  </Popover.Root>

  <DropdownMenu.DropdownMenu>
    <DropdownMenu.DropdownMenuTrigger>
      {#snippet child({ props })}
        <Button {...props} variant="outline" size="sm" class="max-md:hidden">
          <Columns3 aria-hidden="true" />
          Columns
        </Button>
      {/snippet}
    </DropdownMenu.DropdownMenuTrigger>
    <DropdownMenu.DropdownMenuContent align="end" class="w-48">
      {#each OPTIONAL_COLUMNS as column (column.key)}
        <DropdownMenu.DropdownMenuCheckboxItem
          checked={!hidden.includes(column.key)}
          onCheckedChange={(v) => toggleColumn(column.key, v === true)}
          closeOnSelect={false}
        >
          {column.label}
        </DropdownMenu.DropdownMenuCheckboxItem>
      {/each}
    </DropdownMenu.DropdownMenuContent>
  </DropdownMenu.DropdownMenu>
</div>
