<script lang="ts">
  import { toastStore } from '$lib/stores/toast';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import * as Popover from '$lib/components/ui/popover';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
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
  let naming = $state(false);
  let name = $state('');

  $effect(() => {
    saved = savedViews(organizationId);
  });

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
    naming = false;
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

  const chip =
    'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium max-md:h-9 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
</script>

<div class="flex flex-wrap items-center justify-between gap-2">
  <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Views">
    {#each READY_VIEWS as view (view.name)}
      <button
        type="button"
        title={view.hint}
        class="{chip} {current?.name === view.name ? 'border-primary bg-primary/10' : 'border-border text-muted-foreground hover:text-foreground'}"
        aria-pressed={current?.name === view.name}
        onclick={() => onChoose(view.filters)}
      >
        {view.name}
      </button>
    {/each}
    {#each saved as view (view.name)}
      <span class="inline-flex items-center gap-0.5">
        <button
          type="button"
          class="{chip} {current?.name === view.name ? 'border-primary bg-primary/10' : 'border-border text-muted-foreground hover:text-foreground'}"
          aria-pressed={current?.name === view.name}
          onclick={() => onChoose(view.filters)}
        >
          {view.name}
        </button>
        <button
          type="button"
          class="rounded-full p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="Remove view {view.name}"
          onclick={() => remove(view)}
        >
          <X class="size-3" aria-hidden="true" />
        </button>
      </span>
    {/each}
    {#if !current}
      <Popover.Root bind:open={naming}>
        <Popover.Trigger class="{chip} border-dashed border-border">Save this view</Popover.Trigger>
        <Popover.Content class="w-64" align="start">
          <form
            class="space-y-2"
            onsubmit={(e) => {
              e.preventDefault();
              save();
            }}
          >
            <Input aria-label="Name of the view" placeholder="Name" maxlength={40} bind:value={name} />
            <p class="text-xs text-muted-foreground">Saved in this browser only.</p>
            <Button type="submit" size="sm" disabled={!name.trim()}>Save</Button>
          </form>
        </Popover.Content>
      </Popover.Root>
    {/if}
  </div>

  <DropdownMenu.DropdownMenu>
    <DropdownMenu.DropdownMenuTrigger
      class="inline-flex h-8 items-center rounded-md border border-input bg-background px-3 text-xs font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:hidden"
    >
      Columns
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
