<script lang="ts" generics="T">
  import ListKeys from './ListKeys.svelte';
  import { flushSync, tick, type Snippet } from 'svelte';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down';
  import * as Table from '$lib/components/ui/table';
  import { SelectField } from '$lib/components/ui/select';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import { goto } from '$app/navigation';
  import { isMobile } from '$lib/stores/media-query';
  import {
    createColumnFit,
    isControls,
    leaveOrder,
    mainColumn,
    type DataTableColumn,
    type DataTableSort,
  } from './data-table';
  import { endsSelection, keepSelection, pressRow, titleWhenCut } from './row-press';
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
    /** Phone layout: the card of a row. Without one the card lists the columns. */
    mobileRow?: Snippet<[T]>;
    /** Height of a loading card in the phone layout: about that of a real one, so nothing jumps. */
    mobileSkeletonClass?: string;
    /** Accessible name of a row's checkbox in the phone layout. */
    rowLabel?: (row: T) => string;
    /**
     * A click on the row opens this URL, a middle or Ctrl click in a new tab (links and controls inside
     * keep their own click, and dragging selects text). A row without one does not open.
     * Keep a link in one of the first two cells: it is the one for the keyboard and screen readers.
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
    /** Accessible name of the table. */
    label?: string;
    /** More about a row, under it, while `expanded` says so. Open it with `onRowClick` and a button in the main cell. */
    detail?: Snippet<[T]>;
    expanded?: (row: T) => boolean;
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
    label,
    detail,
    expanded,
  }: Props = $props();

  let listEl = $state<HTMLElement | null>(null);

  /** Some rows open something: the table keeps a place for the chevron. */
  const rowClickable = $derived(!!rowHref || !!onRowClick);
  const opens = (row: T) => (rowHref ? !!rowHref(row) : !!onRowClick);
  const isExpanded = (row: T) => !!detail && !!expanded?.(row);

  // `data-row-controls`: a cell of small controls, where a click that misses one must not open the row.
  const INTERACTIVE =
    'a, button, input, select, textarea, label, summary, [role="checkbox"], [role="button"], [role="menuitem"], [data-row-controls]';

  const cellPadding = $derived(`${dense ? 'px-3 py-1' : ''} ${dense && framed ? 'h-9' : ''}`);

  function openRow(event: MouseEvent, row: T) {
    if (!rowHref && !onRowClick) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(INTERACTIVE)) return;
    if (event.type === 'auxclick' && event.button !== 1) return;
    if (endsSelection(event)) return;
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

  function pressOn(event: MouseEvent, row: T) {
    pressRow(event);
    // The middle button would start scrolling the page instead of opening the row.
    if (event.button === 1 && rowHref?.(row) && !(event.target as HTMLElement).closest(INTERACTIVE)) event.preventDefault();
  }

  const SKELETON_ROWS = 5;

  // The table is never wider than its card: columns leave by priority until it fits (see data-table.ts).
  const main = $derived(mainColumn(columns));
  const order = $derived(leaveOrder(columns));
  let taken = $state(0);
  const gone = $derived(new Set(order.slice(0, taken)));
  const shown = $derived(columns.filter((c) => !gone.has(c.key)));
  const folded = $derived(columns.filter((c) => gone.has(c.key) && c.fold !== false));
  /** Nothing is left to take away: the main column gives up its least width too. */
  const squeezed = $derived(taken > order.length);

  let tableEl = $state<HTMLTableElement | null>(null);
  const columnFit = createColumnFit();

  function fit() {
    const box = tableEl?.parentElement;
    if (!box || box.clientWidth === 0) return;
    columnFit.run(
      box.clientWidth,
      order.length + 1,
      (n) => {
        if (n === taken) return;
        taken = n;
        flushSync();
      },
      () => box.scrollWidth
    );
  }

  // Both run before the browser paints: no frame shows a table that is too wide.
  $effect(() => {
    void rows;
    void columns;
    void loading;
    if (!tableEl) return;
    void tick().then(() => {
      columnFit.forget();
      fit();
    });
  });
  $effect(() => {
    const box = tableEl?.parentElement;
    if (!tableEl || !box || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    observer.observe(tableEl);
    return () => observer.disconnect();
  });

  function columnClass(col: DataTableColumn<T>): string {
    if (col === main) return `min-w-56 ${col.class ?? ''} w-full max-w-0 ${squeezed ? 'min-w-0' : ''}`;
    return `whitespace-nowrap ${col.key === 'actions' ? 'w-px text-right' : ''} ${col.class ?? ''}`;
  }

  /** What the second line says of a column that left; null when there is nothing to say. */
  const foldText = (col: DataTableColumn<T>, row: T) => (typeof col.fold === 'function' ? col.fold(row) || null : null);

  const colCount = $derived(shown.length + (selectable ? 1 : 0) + (rowClickable ? 1 : 0));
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

{#snippet secondLine(row: T)}
  {#if folded.length > 0}
    <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 whitespace-normal pt-0.5 text-xs text-muted-foreground" data-testid="folded">
      {#each folded as col (col.key)}
        {#if typeof col.fold === 'function'}
          {@const text = foldText(col, row)}
          {#if text}<span class="min-w-0 truncate" data-fold={col.key}>{text}</span>{/if}
        {:else}
          <span class="inline-flex min-w-0 max-w-full items-center gap-1" data-fold={col.key}>
            {#if col.header && col.fold !== 'plain'}<span class="shrink-0">{col.header}:</span>{/if}
            <span class="-mx-0.5 min-w-0 overflow-x-clip text-ellipsis whitespace-nowrap px-0.5" data-cut>{@render col.cell(row)}</span>
          </span>
        {/if}
      {/each}
    </div>
  {/if}
{/snippet}

<!-- The card of a table that has none of its own. -->
{#snippet plainCard(row: T)}
  {@const actions = columns.find((c) => c.key === 'actions')}
  <div class="flex items-start gap-2">
    <div class="min-w-0 flex-1 break-words text-sm">{#if main}{@render main.cell(row)}{/if}</div>
    {#if actions}<div class="shrink-0" data-row-controls>{@render actions.cell(row)}</div>{/if}
  </div>
  <dl class="mt-2 space-y-1 text-xs">
    {#each columns.filter((c) => c !== main && c !== actions) as col (col.key)}
      <div class="flex items-start gap-2" data-row-controls={isControls(col) ? '' : undefined}>
        <dt class="shrink-0 text-muted-foreground">{col.header}</dt>
        <dd class="min-w-0 break-words">{@render col.cell(row)}</dd>
      </div>
    {/each}
  </dl>
{/snippet}

{#if $isMobile}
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
      <ul data-testid="data-table-list" aria-label={label} class="overflow-hidden rounded-lg border bg-card">
        {#each rows as row (rowKey(row))}
          {@const key = rowKey(row)}
          <!-- The row click is a mouse shortcut; keyboard users reach the same page through the link inside the row. -->
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
          <li
            class="flex flex-wrap items-start gap-3 border-b px-3 py-3 last:border-b-0 {selectedSet.has(key) ? 'bg-muted/50' : ''} {opens(row) ? 'cursor-pointer active:bg-muted/50' : ''}"
            onmousedown={(e) => pressOn(e, row)}
            onclickcapture={keepSelection}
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
            <div class="min-w-0 flex-1">
              {#if mobileRow}{@render mobileRow(row)}{:else}{@render plainCard(row)}{/if}
            </div>
            {#if opens(row)}
              <ChevronRight
                class="mt-0.5 size-4 shrink-0 text-muted-foreground {isExpanded(row) ? 'rotate-90' : ''}"
                aria-hidden="true"
              />
            {/if}
            {#if isExpanded(row)}
              <div class="min-w-0 basis-full cursor-auto [overflow-wrap:anywhere]" data-row-controls>{@render detail!(row)}</div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{:else}
<ListKeys list={listEl} {loading} />
<div bind:this={listEl} class={framed ? 'overflow-hidden rounded-md border' : 'contents'}>
<Table.Root bind:ref={tableEl} aria-label={label}>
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
      {#each shown as col (col.key)}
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
          {:else if col.key === 'actions'}
            <span class="sr-only">{col.header || 'Actions'}</span>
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
          onmousedown={(e: MouseEvent) => pressOn(e, row)}
          onclickcapture={keepSelection}
          onpointerover={titleWhenCut}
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
          {#each shown as col (col.key)}
            <Table.Cell class="{cellPadding} {columnClass(col)}" data-row-controls={isControls(col) ? '' : undefined}>
              {#if col === main}
                <div class="min-w-0 [overflow-wrap:anywhere]">{@render col.cell(row)}</div>
                {@render secondLine(row)}
              {:else if isControls(col)}
                {@render col.cell(row)}
              {:else}
                <!-- The padding leaves room for the focus ring of a link inside. -->
                <div class="-mx-1 max-w-64 overflow-x-clip text-ellipsis px-1" data-cut>{@render col.cell(row)}</div>
              {/if}
            </Table.Cell>
          {/each}
          {#if rowClickable}
            <Table.Cell class="w-8 px-2 {dense ? 'py-1' : ''}" aria-hidden="true">
              {#if opens(row)}
                <ChevronRight
                  class="size-4 text-muted-foreground transition-transform group-hover/row:translate-x-0.5 group-hover/row:text-foreground {isExpanded(
                    row
                  )
                    ? 'rotate-90'
                    : ''}"
                />
              {/if}
            </Table.Cell>
          {/if}
        </Table.Row>
        {#if isExpanded(row)}
          <Table.Row class="hover:bg-transparent">
            <Table.Cell colspan={colCount} class="whitespace-normal p-0 [overflow-wrap:anywhere]">{@render detail!(row)}</Table.Cell>
          </Table.Row>
        {/if}
      {/each}
    {/if}
  </Table.Body>
</Table.Root>
</div>
{/if}
