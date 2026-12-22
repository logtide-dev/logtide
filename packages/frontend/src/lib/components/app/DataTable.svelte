<script lang="ts" generics="T">
  import ListKeys from './ListKeys.svelte';
  import type { Snippet } from 'svelte';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down';
  import * as Table from '$lib/components/ui/table';
  import { SelectField } from '$lib/components/ui/select';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import { goto } from '$app/navigation';
  import { isMobile } from '$lib/stores/media-query';
  import type { DataTableColumn, DataTableSort } from './data-table';
  import { inListPanel } from './list-panel';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';

  interface Props {
    columns: DataTableColumn<T>[];
    rows: T[];
    rowKey: (row: T) => string;
    loading?: boolean;
    selectable?: boolean;
    selected?: string[];
    sort?: DataTableSort;
    empty?: Snippet;
    /** Phone layout: one card per row instead of the table. */
    mobileRow?: Snippet<[T]>;
    /** Height of a loading card in the phone layout: about that of a real one, so nothing jumps. */
    mobileSkeletonClass?: string;
    /** Accessible name of a row's checkbox in the phone layout. */
    rowLabel?: (row: T) => string;
    /**
     * Makes the whole row a link to this URL (links and controls inside keep their own click).
     * A row without one does not open. Keep a link in one of the first two cells: it is the one for the keyboard and screen readers.
     */
    rowHref?: (row: T) => string | undefined;
    /** Called before a row opens its rowHref (e.g. to remember list state). */
    onRowOpen?: (row: T) => void;
    /** Whole-row click action for rows that do not navigate (ignored when rowHref is set). */
    onRowClick?: (row: T) => void;
    /** Highlights a row as the active one. */
    rowActive?: (row: T) => boolean;
    /** Tight rows and headers (36px or less per row) for dense lists. On by default inside a ListPanel. */
    dense?: boolean;
    /** Rounded border and a tinted header, for a table inside a results card (as the logs table). On by default inside a ListPanel. */
    framed?: boolean;
  }

  // Read here: the context is only there while the component starts.
  const inPanel = inListPanel();

  let {
    columns,
    rows,
    rowKey,
    loading = false,
    selectable = false,
    selected = $bindable([]),
    sort = $bindable(undefined),
    empty,
    mobileRow,
    mobileSkeletonClass = 'h-20',
    rowLabel,
    rowHref,
    onRowOpen,
    onRowClick,
    rowActive,
    dense = inPanel,
    framed = inPanel,
  }: Props = $props();

  let listEl = $state<HTMLElement | null>(null);

  /** Some rows open something: the table keeps a place for the chevron. */
  const rowClickable = $derived(!!rowHref || !!onRowClick);
  const opens = (row: T) => (rowHref ? !!rowHref(row) : !!onRowClick);

  // `data-row-controls`: a cell of small controls, where a click that misses one must not open the row.
  const INTERACTIVE =
    'a, button, input, select, textarea, label, summary, [role="checkbox"], [role="button"], [role="menuitem"], [data-row-controls]';

  // The content lies over the link of the row and lets the pointer through, except where it has a use of its own.
  const OVER_LINK =
    'pointer-events-none relative [&_:is(a,button,input,select,textarea,label,summary,[title],[role=checkbox],[role=switch])]:pointer-events-auto';
  const cellPadding = $derived(`${dense ? 'px-3 py-1' : ''} ${dense && framed ? 'h-9' : ''}`);

  function openRow(event: MouseEvent, row: T) {
    if (!rowHref && !onRowClick) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(INTERACTIVE)) return;
    if (window.getSelection()?.toString()) return;
    if (!rowHref) {
      if (event.type === 'click') onRowClick?.(row);
      return;
    }
    const href = rowHref(row);
    if (!href) return;
    onRowOpen?.(row);
    if (event.ctrlKey || event.metaKey || event.button === 1) {
      window.open(href, '_blank', 'noopener');
    } else {
      void goto(href);
    }
  }

  const SKELETON_ROWS = 5;

  // Shared by every list: when the table is wider than its box (settings menu beside it, a tablet),
  // the actions column stays in view at the right edge instead of being scrolled away.
  const PINNED = '[[data-overflowing]_&]:sticky [[data-overflowing]_&]:right-0 [[data-overflowing]_&]:bg-card';
  const columnClass = (col: DataTableColumn<T>) => (col.key === 'actions' ? `${PINNED} ${col.class ?? ''}` : (col.class ?? ''));

  const colCount = $derived(columns.length + (selectable ? 1 : 0) + (rowClickable ? 1 : 0));
  const renderedKeys = $derived(rows.map((r) => rowKey(r)));
  const selectedSet = $derived(new Set(selected));
  const selectedVisible = $derived(renderedKeys.filter((k) => selectedSet.has(k)).length);
  const allSelected = $derived(renderedKeys.length > 0 && selectedVisible === renderedKeys.length);
  const someSelected = $derived(selectedVisible > 0 && !allSelected);

  function ariaSort(col: DataTableColumn<T>): 'ascending' | 'descending' | 'none' | undefined {
    if (!col.sortable) return undefined;
    if (sort?.key !== col.key) return 'none';
    return sort.dir === 'asc' ? 'ascending' : 'descending';
  }

  // none -> asc -> desc -> asc
  function cycleSort(col: DataTableColumn<T>) {
    if (sort?.key === col.key && sort.dir === 'asc') {
      sort = { key: col.key, dir: 'desc' };
    } else {
      sort = { key: col.key, dir: 'asc' };
    }
  }

  function toggleAll(checked: boolean) {
    const visible = new Set(renderedKeys);
    if (checked) {
      const next = [...selected];
      for (const k of renderedKeys) if (!selectedSet.has(k)) next.push(k);
      selected = next;
    } else {
      selected = selected.filter((k) => !visible.has(k));
    }
  }

  // Phones have no column headers, so sorting moves to a select.
  const sortOptions = $derived(
    columns
      .filter((c) => c.sortable)
      .flatMap((c) => [
        { value: `${c.key}:asc`, label: `${c.header}, ascending` },
        { value: `${c.key}:desc`, label: `${c.header}, descending` },
      ])
  );

  function chooseSort(value: string) {
    if (!value) return;
    const [key, dir] = value.split(':');
    sort = { key, dir: dir === 'desc' ? 'desc' : 'asc' };
  }

  function toggleRow(key: string, checked: boolean) {
    if (checked) {
      if (!selectedSet.has(key)) selected = [...selected, key];
    } else {
      selected = selected.filter((k) => k !== key);
    }
  }
</script>

<!-- A real link under the content: middle click, Ctrl click and the link menu are the browser's own. -->
{#snippet rowLink(row: T)}
  {@const href = rowHref?.(row)}
  {#if href}
    <a
      {href}
      data-row-link
      class="absolute inset-0"
      tabindex="-1"
      aria-hidden="true"
      draggable="false"
      onclick={() => onRowOpen?.(row)}
    ></a>
  {/if}
{/snippet}

{#if mobileRow && $isMobile}
  <div class="space-y-3">
    {#if sortOptions.length > 0 || selectable}
      <div class="flex items-end gap-3">
        {#if sortOptions.length > 0}
          <label class="grid flex-1 gap-1 text-xs font-medium text-muted-foreground">
            Sort by
            <SelectField
              aria-label="Sort by"
              class="h-11 w-full px-3 text-sm font-normal text-foreground"
              value={sort ? `${sort.key}:${sort.dir}` : ''}
              options={sort ? sortOptions : [{ value: '', label: 'Default' }, ...sortOptions]}
              onValueChange={chooseSort}
            />
          </label>
        {/if}
        {#if selectable}
          <label class="ml-auto flex h-11 shrink-0 items-center gap-2 rounded-md border bg-background px-3 text-sm">
            <Checkbox
              aria-label="Select all rows"
              checked={allSelected}
              indeterminate={someSelected}
              disabled={loading || rows.length === 0}
              onCheckedChange={(v) => toggleAll(v === true)}
            />
            All
          </label>
        {/if}
      </div>
    {/if}
    {#if loading}
      <div class="space-y-2" aria-busy="true">
        {#each Array(SKELETON_ROWS) as _, i (i)}
          <div data-testid="skeleton-row" class="animate-pulse rounded-lg border bg-muted/40 {mobileSkeletonClass}"></div>
        {/each}
      </div>
    {:else if rows.length === 0}
      <div class="rounded-lg border px-4 py-8 text-center text-sm text-muted-foreground">
        {#if empty}
          {@render empty()}
        {:else}
          No results
        {/if}
      </div>
    {:else}
      <ul data-testid="data-table-list" class="overflow-hidden rounded-lg border bg-card">
        {#each rows as row (rowKey(row))}
          {@const key = rowKey(row)}
          <!-- The row click is a mouse shortcut; keyboard users reach the same page through the link inside the row. -->
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
          <li
            class="flex items-start gap-3 border-b px-3 py-3 last:border-b-0 {selectedSet.has(key) ? 'bg-muted/50' : ''} {opens(row) ? 'cursor-pointer active:bg-muted/50' : ''}"
            onclick={(e) => openRow(e, row)}
          >
            {#if selectable}
              <Checkbox
                class="mt-0.5"
                aria-label={rowLabel ? `Select ${rowLabel(row)}` : 'Select row'}
                checked={selectedSet.has(key)}
                onCheckedChange={(v) => toggleRow(key, v === true)}
              />
            {/if}
            <div class="relative min-w-0 flex-1">
              {@render rowLink(row)}
              <div class={rowHref ? OVER_LINK : undefined}>{@render mobileRow(row)}</div>
            </div>
            {#if opens(row)}
              <ChevronRight class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{:else}
<ListKeys list={listEl} />
<div bind:this={listEl} class={framed ? 'overflow-hidden rounded-md border' : 'contents'}>
<Table.Root>
  <Table.Header class={framed ? 'bg-muted' : undefined}>
    <Table.Row class="hover:bg-transparent">
      {#if selectable}
        <Table.Head class="w-10 {dense ? 'h-9 px-3' : ''}">
          <Checkbox
            aria-label="Select all rows"
            checked={allSelected}
            indeterminate={someSelected}
            disabled={loading || rows.length === 0}
            onCheckedChange={(v) => toggleAll(v === true)}
          />
        </Table.Head>
      {/if}
      {#each columns as col (col.key)}
        <Table.Head class="{dense ? 'h-9 px-3' : ''} {framed ? 'text-xs' : ''} {columnClass(col)}" aria-sort={ariaSort(col)}>
          {#if col.sortable}
            <button
              type="button"
              class="-mx-2 inline-flex items-center gap-1 rounded-md px-2 py-1 font-medium hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onclick={() => cycleSort(col)}
            >
              {col.header}
              {#if sort?.key === col.key}
                {#if sort.dir === 'asc'}
                  <ChevronUp class="size-3.5" aria-hidden="true" />
                {:else}
                  <ChevronDown class="size-3.5" aria-hidden="true" />
                {/if}
              {:else}
                <ChevronsUpDown class="size-3.5 opacity-50" aria-hidden="true" />
              {/if}
            </button>
          {:else}
            {col.header}
          {/if}
        </Table.Head>
      {/each}
      {#if rowClickable}
        <Table.Head class="w-8 {dense ? 'h-9 px-2' : 'px-2'}" aria-hidden="true"></Table.Head>
      {/if}
    </Table.Row>
  </Table.Header>
  <Table.Body>
    {#if loading}
      {#each Array(SKELETON_ROWS) as _, i (i)}
        <Table.Row data-testid="skeleton-row" class="hover:bg-transparent">
          <Table.Cell colspan={colCount} class={cellPadding}>
            <Skeleton height="1.25rem" width="100%" />
          </Table.Cell>
        </Table.Row>
      {/each}
    {:else if rows.length === 0}
      <Table.Row class="hover:bg-transparent">
        <Table.Cell colspan={colCount} class="h-24 text-center text-muted-foreground">
          {#if empty}
            {@render empty()}
          {:else}
            No results
          {/if}
        </Table.Cell>
      </Table.Row>
    {:else}
      {#each rows as row (rowKey(row))}
        {@const key = rowKey(row)}
        <Table.Row
          data-list-row
          data-list-open={opens(row) ? '' : undefined}
          data-state={selectedSet.has(key) || rowActive?.(row) ? 'selected' : undefined}
          class={opens(row) ? 'group/row cursor-pointer hover:bg-muted' : undefined}
          onclick={(e: MouseEvent) => openRow(e, row)}
          onauxclick={(e: MouseEvent) => openRow(e, row)}
        >
          {#if selectable}
            <Table.Cell class="w-10 {cellPadding}" data-row-controls>
              <Checkbox
                aria-label="Select row"
                checked={selectedSet.has(key)}
                onCheckedChange={(v) => toggleRow(key, v === true)}
              />
            </Table.Cell>
          {/if}
          {#each columns as col (col.key)}
            {@const controls = col.controls || col.key === 'actions'}
            {#if rowHref && !controls}
              <Table.Cell class="relative {cellPadding} {columnClass(col)}">
                {@render rowLink(row)}
                <div class={OVER_LINK}>{@render col.cell(row)}</div>
              </Table.Cell>
            {:else}
              <Table.Cell class="{cellPadding} {columnClass(col)}" data-row-controls={controls ? '' : undefined}>
                {@render col.cell(row)}
              </Table.Cell>
            {/if}
          {/each}
          {#if rowClickable}
            <Table.Cell class="relative w-8 px-2 {dense ? 'py-1' : ''}" aria-hidden="true">
              {@render rowLink(row)}
              {#if opens(row)}
                <ChevronRight
                  class="pointer-events-none relative size-4 text-muted-foreground transition-transform group-hover/row:translate-x-0.5 group-hover/row:text-foreground"
                />
              {/if}
            </Table.Cell>
          {/if}
        </Table.Row>
      {/each}
    {/if}
  </Table.Body>
</Table.Root>
</div>
{/if}
