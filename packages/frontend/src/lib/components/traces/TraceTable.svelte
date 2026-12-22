<script lang="ts">
  import { untrack } from 'svelte';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import Copy from '@lucide/svelte/icons/copy';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import { SelectField } from '$lib/components/ui/select';
  import Checkbox from '$lib/components/ui/checkbox/checkbox.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import { keyed } from '$lib/utils/keyed';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { computeWindow, revealScrollTop } from '$lib/components/search/virtual-window';
  import type { TraceRecord } from '$lib/api/traces';
  import { PAGE_SIZES, type PageSize } from '$lib/utils/trace-filters';
  import { traceDetailUrl } from '$lib/utils/trace-links';
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import { isMobile } from '$lib/stores/media-query';
  import { formatRelative, getDisplayZoneLabel } from '$lib/utils/datetime';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { formatDuration } from './format';
  import SpanBadge from './SpanBadge.svelte';
  import {
    TRACE_ROW_HEIGHT,
    parseHttpMethod,
    methodBadgeFor,
    durationBarPercent,
    startLabel,
  } from './trace-row';

  interface Props {
    traces: TraceRecord[];
    /** Fallback for a row without its own project_id (only when one project is in scope). */
    projectId?: string;
    serviceOrder: string[];
    loading: boolean;
    error?: string | null;
    total: number;
    page: number;
    pageSize: PageSize;
    sortBy: 'start_time' | 'duration';
    sortOrder: 'asc' | 'desc';
    focusedId: string | null;
    peekId: string | null;
    freshIds?: Set<string>;
    /** Rows picked for a comparison, in the order they were picked. */
    selectedIds?: Set<string>;
    filtersActive: boolean;
    onSort: (sortBy: 'start_time' | 'duration', sortOrder: 'asc' | 'desc') => void;
    onPageChange: (page: number) => void;
    onPageSizeChange: (size: PageSize) => void;
    onFocus: (id: string) => void;
    onPeek: (id: string) => void;
    onOpen: (id: string) => void;
    onCopyId: (id: string) => void;
    /** Shows the selection column (desktop only); without it the table has none. */
    onToggleSelect?: (id: string) => void;
    onClearFilters: () => void;
    onRetry?: () => void;
  }

  let {
    traces,
    projectId,
    serviceOrder,
    loading,
    error = null,
    total,
    page,
    pageSize,
    sortBy,
    sortOrder,
    focusedId,
    peekId,
    freshIds,
    selectedIds,
    filtersActive,
    onSort,
    onPageChange,
    onPageSizeChange,
    onFocus,
    onPeek,
    onOpen,
    onCopyId,
    onToggleSelect,
    onClearFilters,
    onRetry,
  }: Props = $props();

  // The selection column is always there once the page can select, so a checkbox appearing moves nothing.
  const selectable = $derived(!!onToggleSelect);
  const anySelected = $derived((selectedIds?.size ?? 0) > 0);
  const COLUMNS = $derived(
    selectable
      ? 'grid-cols-[1rem_9.25rem_9.25rem_minmax(0,1fr)_7rem_4.5rem_4.75rem]'
      : 'grid-cols-[9.25rem_9.25rem_minmax(0,1fr)_7rem_4.5rem_4.75rem]',
  );
  const SKELETON_ROWS = 12;
  const zoneLabel = $derived(getDisplayZoneLabel(new Date(), $displayPreferences));

  const SORT_OPTIONS = [
    { value: 'start_time:desc', label: 'Newest first' },
    { value: 'start_time:asc', label: 'Oldest first' },
    { value: 'duration:desc', label: 'Slowest first' },
    { value: 'duration:asc', label: 'Fastest first' },
  ];
  const PAGE_SIZE_OPTIONS = PAGE_SIZES.map((n) => ({ value: String(n), label: String(n) }));

  // A new column starts descending (newest and slowest first); the active column toggles.
  function onSortColumn(column: 'start_time' | 'duration') {
    onSort(column, column === sortBy ? (sortOrder === 'desc' ? 'asc' : 'desc') : 'desc');
  }

  function ariaSort(column: 'start_time' | 'duration'): 'ascending' | 'descending' | 'none' {
    if (column !== sortBy) return 'none';
    return sortOrder === 'asc' ? 'ascending' : 'descending';
  }

  function onSortSelect(value: string) {
    const [by, dir] = value.split(':') as ['start_time' | 'duration', 'asc' | 'desc'];
    onSort(by, dir);
  }

  // ---- bars ----
  const maxDuration = $derived(traces.reduce((max, t) => Math.max(max, t.duration_ms), 0));
  const rootService = (t: TraceRecord) => t.root_service_name ?? t.service_name;

  // ---- windowing ----
  const windowedMode = $derived(pageSize > 100);
  let scroller = $state<HTMLDivElement | null>(null);
  let header = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewportHeight = $state(0);

  const win = $derived(
    windowedMode
      ? computeWindow({ scrollTop, viewportHeight, rowHeight: TRACE_ROW_HEIGHT, count: traces.length })
      : { start: 0, end: traces.length, padTop: 0, padBottom: 0 }
  );
  const visible = $derived(traces.slice(win.start, win.end));
  // Roving tabindex: the focused row is the one tab stop of the table, the first rendered row when none is.
  const tabStopId = $derived(
    visible.some((t) => t.trace_id === focusedId) ? focusedId : (visible[0]?.trace_id ?? null),
  );

  function measure() {
    if (!scroller) return;
    viewportHeight = Math.max(0, scroller.clientHeight - (header?.offsetHeight ?? 0));
  }

  function onScroll() {
    if (scroller) scrollTop = scroller.scrollTop;
  }

  // The scroller only exists on desktop; a phone that grows to desktop mounts it later.
  $effect(() => {
    const el = scroller;
    if (!el) return;
    measure();
    window.addEventListener('resize', measure);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      observer.observe(el);
    }
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  });

  // Keyboard stepping brings the focused row into the rendered window.
  $effect(() => {
    const id = focusedId;
    if (!id || !windowedMode || !scroller) return;
    untrack(() => {
      const index = traces.findIndex((t) => t.trace_id === id);
      if (index < 0 || !scroller) return;
      const next = revealScrollTop(index, TRACE_ROW_HEIGHT, viewportHeight > 0 ? viewportHeight : 600, scrollTop);
      if (next !== scrollTop) {
        scroller.scrollTop = next;
        scrollTop = next;
      }
    });
  });

  // ---- row interaction ----
  // A plain click on the row, outside its links and buttons, focuses it and opens the peek.
  function onRowClick(e: MouseEvent, id: string) {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (e.target instanceof Element && e.target.closest('a, button, input')) return;
    onFocus(id);
    onPeek(id);
  }

  function onRootClick(e: MouseEvent, id: string) {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onPeek(id);
  }
</script>

{#snippet operation(t: TraceRecord)}
  {@const parsed = parseHttpMethod(t.root_operation_name)}
  {#if parsed}
    <SpanBadge badge={methodBadgeFor(parsed.method)} />
    <span class="truncate font-mono text-xs">{parsed.path}</span>
  {:else}
    <span class="truncate font-mono text-xs">{t.root_operation_name ?? t.trace_id}</span>
  {/if}
{/snippet}

{#snippet emptyRows()}
  {#if filtersActive}
    <EmptyState variant="no-results" title="No traces match these filters">
      {#snippet actions()}
        <Button variant="outline" size="sm" onclick={onClearFilters}>Clear filters</Button>
      {/snippet}
    </EmptyState>
  {:else}
    <EmptyState variant="no-data" title="No traces in this range" />
  {/if}
{/snippet}

{#snippet sortHeader(column: 'start_time' | 'duration', label: string, align: string)}
  <div role="columnheader" aria-sort={ariaSort(column)} class={align}>
    <button
      type="button"
      class="flex items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      onclick={() => onSortColumn(column)}
    >
      {label}
      {#if column === sortBy}
        {#if sortOrder === 'asc'}<ArrowUp class="size-3" aria-hidden="true" />{:else}<ArrowDown class="size-3" aria-hidden="true" />{/if}
      {/if}
    </button>
  </div>
{/snippet}

{#if error}
  <EmptyState variant="error" title="Could not load traces" description={error}>
    {#snippet actions()}
      {#if onRetry}
        <Button variant="outline" size="sm" onclick={onRetry}>Retry</Button>
      {/if}
    {/snippet}
  </EmptyState>
{:else}
  <div class="space-y-3">
    {#if $isMobile}
      <label class="grid gap-1 text-xs font-medium text-muted-foreground">
        Sort by
        <SelectField
          class="h-11 w-full font-normal"
          value={`${sortBy}:${sortOrder}`}
          onValueChange={onSortSelect}
          options={SORT_OPTIONS}
        />
      </label>
      {#if loading}
        <div class="space-y-2" aria-busy="true">
          {#each [0, 1, 2, 3, 4] as i (i)}
            <div class="h-20 animate-pulse rounded-lg border bg-muted/40"></div>
          {/each}
        </div>
      {:else if traces.length === 0}
        {@render emptyRows()}
      {:else}
        <ul data-testid="trace-list" class="overflow-hidden rounded-lg border bg-card">
          {#each keyed(traces, (t) => [t.trace_id, t.project_id]) as { key, item: t } (key)}
            <li class="border-b last:border-b-0">
              <a
                href={traceDetailUrl(t.trace_id, t.project_id ?? projectId)}
                data-trace-link
                class="block px-3 py-3 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onclick={() => onOpen(t.trace_id)}
              >
                <span class="flex items-center justify-between gap-2 text-xs">
                  <span class="min-w-0 font-mono text-muted-foreground" title={formatRelative(t.start_time)}>
                    <Timestamp value={t.start_time} precision="ms" />
                  </span>
                  <span class="shrink-0"><SeverityBadge kind="state" value={t.error ? 'failed' : 'ok'} /></span>
                </span>
                <span class="mt-1 line-clamp-2 break-words font-mono text-sm">
                  {t.root_operation_name ?? t.trace_id}
                </span>
                <span class="mt-1 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                  <span class="break-all">{rootService(t)}</span>
                  <span aria-hidden="true">&middot;</span>
                  <span class="tabular-nums">{formatDuration(t.duration_ms)}</span>
                  <span aria-hidden="true">&middot;</span>
                  <span class="tabular-nums">{t.span_count.toLocaleString('en-US')} spans</span>
                </span>
              </a>
            </li>
          {/each}
        </ul>
      {/if}
    {:else}
      <div
        bind:this={scroller}
        data-testid="trace-scroller"
        class="rounded-md border {windowedMode ? 'max-h-[70vh] overflow-y-auto' : 'overflow-x-auto'}"
        onscroll={onScroll}
      >
        <div role="table" aria-label="Traces" aria-busy={loading} class="min-w-[50rem]">
          <div
            bind:this={header}
            role="row"
            class="sticky top-0 z-10 grid h-9 {COLUMNS} items-center gap-2 border-b bg-muted px-3"
          >
            {#if selectable}<div role="columnheader"><span class="sr-only">Select</span></div>{/if}
            {@render sortHeader('start_time', `Time (${zoneLabel})`, '')}
            <div role="columnheader" class="text-xs font-medium text-muted-foreground">Service</div>
            <div role="columnheader" class="text-xs font-medium text-muted-foreground">Operation</div>
            {@render sortHeader('duration', 'Duration', '')}
            <div role="columnheader" class="text-right text-xs font-medium text-muted-foreground">Spans</div>
            <div role="columnheader" class="text-xs font-medium text-muted-foreground">Status</div>
          </div>
          <div role="rowgroup" class={loading && traces.length > 0 ? 'opacity-60 transition-opacity' : ''}>
            {#if loading && traces.length === 0}
              {#each Array.from({ length: SKELETON_ROWS }, (_, i) => i) as i (i)}
                <div data-skeleton-row class="grid h-9 {COLUMNS} items-center gap-2 border-b px-3 last:border-b-0">
                  {#if selectable}<div></div>{/if}
                  <div class="h-3 w-32 animate-pulse rounded bg-muted"></div>
                  <div class="h-3 w-24 animate-pulse rounded bg-muted"></div>
                  <div class="h-3 w-2/3 animate-pulse rounded bg-muted"></div>
                  <div class="h-3 w-24 animate-pulse rounded bg-muted"></div>
                  <div class="ml-auto h-3 w-8 animate-pulse rounded bg-muted"></div>
                  <div class="h-3 w-10 animate-pulse rounded bg-muted"></div>
                </div>
              {/each}
            {:else}
              {#if win.padTop > 0}<div aria-hidden="true" style="height: {win.padTop}px"></div>{/if}
              {#each keyed(visible, (t) => [t.trace_id, t.project_id]) as { key, item: t } (key)}
                {@const start = startLabel(t.start_time)}
                {@const color = t.error ? null : serviceColorVar(rootService(t), serviceOrder)}
                <!-- Keyboard stepping (J, K, arrows, Enter) is handled by the page scope; the row is the table's one tab stop. -->
                <!-- svelte-ignore a11y_click_events_have_key_events -->
                <div
                  role="row"
                  tabindex={tabStopId === t.trace_id ? 0 : -1}
                  data-trace-row
                  data-trace-id={t.trace_id}
                  data-focused={focusedId === t.trace_id ? '' : undefined}
                  data-peeked={peekId === t.trace_id ? '' : undefined}
                  class="group grid h-9 {COLUMNS} cursor-pointer items-center gap-2 border-b px-3 text-sm transition-colors last:border-b-0 hover:bg-muted/50 data-[focused]:bg-muted/60 data-[focused]:ring-1 data-[focused]:ring-inset data-[focused]:ring-ring data-[peeked]:bg-accent {freshIds?.has(t.trace_id)
                    ? 'animate-in slide-in-from-top-1 fade-in duration-300 motion-reduce:animate-none'
                    : ''}"
                  onclick={(e) => onRowClick(e, t.trace_id)}
                  onfocus={(e) => {
                    if (e.target === e.currentTarget) onFocus(t.trace_id);
                  }}
                >
                  {#if selectable}
                    {@const picked = selectedIds?.has(t.trace_id) ?? false}
                    <div
                      role="cell"
                      data-select-cell
                      class="flex items-center {anySelected || picked
                        ? 'opacity-100'
                        : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-data-[focused]:opacity-100'}"
                    >
                      <Checkbox
                        data-select-box
                        tabindex={-1}
                        checked={picked}
                        aria-label="Select trace {t.root_operation_name ?? t.trace_id}"
                        onCheckedChange={() => onToggleSelect?.(t.trace_id)}
                        onclick={(e: MouseEvent) => e.stopPropagation()}
                      />
                    </div>
                  {/if}
                  <div role="cell" class="truncate font-mono text-xs tabular-nums" title={start.title}>
                    {start.text}
                  </div>
                  <div role="cell" class="flex min-w-0 items-center gap-2" title={rootService(t)}>
                    <span
                      class="inline-block size-2 shrink-0 rounded-full"
                      style="background-color: {serviceColorVar(rootService(t), serviceOrder)}"
                      aria-hidden="true"
                    ></span>
                    <span class="truncate">{rootService(t)}</span>
                  </div>
                  <div role="cell" class="relative flex min-w-0 items-center gap-2">
                    <a
                      href={traceDetailUrl(t.trace_id, t.project_id ?? projectId)}
                      data-trace-link
                      title={t.root_operation_name ?? t.trace_id}
                      class="flex min-w-0 flex-1 items-center gap-2 rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onclick={(e) => onRootClick(e, t.trace_id)}
                    >
                      {@render operation(t)}
                    </a>
                    <span
                      class="pointer-events-none absolute right-0 top-1/2 flex -translate-y-1/2 items-center rounded bg-card opacity-0 shadow-sm transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
                    >
                      <Button
                        variant="ghost"
                        size="icon"
                        class="size-6"
                        aria-label="Open trace in full page"
                        title="Open in full page"
                        onclick={(e: MouseEvent) => {
                          e.stopPropagation();
                          onOpen(t.trace_id);
                        }}
                      >
                        <ExternalLink class="size-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        class="size-6"
                        aria-label="Copy trace id"
                        title="Copy trace id"
                        onclick={(e: MouseEvent) => {
                          e.stopPropagation();
                          onCopyId(t.trace_id);
                        }}
                      >
                        <Copy class="size-3.5" aria-hidden="true" />
                      </Button>
                    </span>
                  </div>
                  <div role="cell" class="flex items-center gap-2">
                    <span class="w-[3.25rem] shrink-0 text-right tabular-nums">{formatDuration(t.duration_ms)}</span>
                    <span class="h-1.5 flex-1 rounded-full bg-muted" aria-hidden="true">
                      <span
                        data-duration-bar
                        class="block h-full rounded-full {t.error ? 'bg-destructive' : ''}"
                        style="width: {durationBarPercent(t.duration_ms, maxDuration)}%{color ? `; background-color: ${color}` : ''}"
                      ></span>
                    </span>
                  </div>
                  <div role="cell" class="text-right tabular-nums text-muted-foreground">
                    {t.span_count.toLocaleString('en-US')}
                  </div>
                  <div role="cell"><SeverityBadge kind="state" value={t.error ? 'failed' : 'ok'} /></div>
                </div>
              {/each}
              {#if win.padBottom > 0}<div aria-hidden="true" style="height: {win.padBottom}px"></div>{/if}
            {/if}
          </div>
        </div>
        {#if !loading && traces.length === 0}
          {@render emptyRows()}
        {/if}
      </div>
    {/if}
    <div class="flex flex-wrap items-center justify-between gap-3">
      <Pagination {page} {pageSize} {total} {onPageChange} />
      <div class="flex items-center gap-2 text-sm text-muted-foreground">
        <span>Rows</span>
        <SelectField
          size="sm"
          class="w-20"
          aria-label="Rows per page"
          value={String(pageSize)}
          options={PAGE_SIZE_OPTIONS}
          onValueChange={(v) => onPageSizeChange(Number(v) as PageSize)}
        />
      </div>
    </div>
  </div>
{/if}
