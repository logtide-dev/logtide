<script lang="ts">
  import { tick, untrack } from 'svelte';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { computeWindow, revealScrollTop } from '$lib/components/search/virtual-window';
  import type { SpanListItem } from '$lib/api/traces';
  import { stateTone } from '$lib/utils/severity';
  import { traceDetailUrl } from '$lib/utils/trace-links';
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import { isMobile } from '$lib/stores/media-query';
  import { Button } from '$lib/components/ui/button';
  import AnalyzeError from './AnalyzeError.svelte';
  import { formatDuration } from './format';
  import { TRACE_ROW_HEIGHT, durationBarPercent } from './trace-row';

  /** The span search stops at offset 10,000 (50 per page, so page 200). */
  const MAX_SPANS = 10_000;
  const SKELETON_ROWS = 12;
  const COLUMNS = 'grid-cols-[9.25rem_10rem_minmax(0,1fr)_10.5rem_5rem]';

  interface Props {
    spans: SpanListItem[];
    total: number;
    page: number;
    pageSize?: number;
    loading: boolean;
    error?: string | null;
    /** The failure was a query timeout: the heading says so. */
    timedOut?: boolean;
    serviceOrder: string[];
    /** The span id that holds the one tab stop; the first row when it is not on the page. */
    focusedId?: string | null;
    /** Fallback project of the spans, for a row without its own project_id. */
    projectId?: string;
    /** The sort of the list; with `onSort` the Start and Duration headers become sort buttons. */
    sortBy?: 'start_time' | 'duration';
    sortOrder?: 'asc' | 'desc';
    onSort?: (sortBy: 'start_time' | 'duration', sortOrder: 'asc' | 'desc') => void;
    onPageChange: (page: number) => void;
    /** A plain click or Enter on a row: the page opens the trace peek on that span. */
    onOpen: (span: SpanListItem) => void;
    onFocus?: (spanId: string) => void;
    onRetry?: () => void;
  }

  let {
    spans,
    total,
    page,
    pageSize = 50,
    loading,
    error = null,
    timedOut = false,
    serviceOrder,
    focusedId = null,
    projectId,
    sortBy = 'start_time',
    sortOrder = 'desc',
    onSort,
    onPageChange,
    onOpen,
    onFocus,
    onRetry,
  }: Props = $props();

  const capped = $derived(total > MAX_SPANS);
  const pagedTotal = $derived(Math.min(total, MAX_SPANS));

  const maxDuration = $derived(spans.reduce((max, s) => Math.max(max, s.duration_ms), 0));

  // ---- windowing ----
  const windowedMode = $derived(spans.length > 100);
  let scroller = $state<HTMLDivElement | null>(null);
  let header = $state<HTMLDivElement | null>(null);
  let scrollTop = $state(0);
  let viewportHeight = $state(0);

  const win = $derived(
    windowedMode
      ? computeWindow({ scrollTop, viewportHeight, rowHeight: TRACE_ROW_HEIGHT, count: spans.length })
      : { start: 0, end: spans.length, padTop: 0, padBottom: 0 },
  );
  const visible = $derived(spans.slice(win.start, win.end));

  // The row that holds the tab stop: follows the prop and the keyboard.
  let focus = $state<string | null>(untrack(() => focusedId));
  $effect(() => {
    focus = focusedId;
  });
  const tabStopId = $derived(
    visible.some((s) => s.span_id === focus) ? focus : (visible[0]?.span_id ?? null),
  );

  function measure() {
    if (!scroller) return;
    viewportHeight = Math.max(0, scroller.clientHeight - (header?.offsetHeight ?? 0));
  }

  function onScroll() {
    if (scroller) scrollTop = scroller.scrollTop;
  }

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

  // A new page starts at the top.
  $effect(() => {
    void spans;
    untrack(() => {
      if (scroller) scroller.scrollTop = 0;
      scrollTop = 0;
    });
  });

  // ---- interaction ----
  const plain = (e: MouseEvent) => e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;

  function onRowClick(e: MouseEvent, span: SpanListItem) {
    if (!plain(e)) return;
    // Links and buttons of the row have their own handlers.
    if (e.target instanceof Element && e.target.closest('a, button')) return;
    focus = span.span_id;
    onFocus?.(span.span_id);
    onOpen(span);
  }

  function onLinkClick(e: MouseEvent, span: SpanListItem) {
    // Ctrl, Cmd, Shift and middle click keep the browser's own navigation to the full page.
    if (!plain(e)) return;
    e.preventDefault();
    focus = span.span_id;
    onFocus?.(span.span_id);
    onOpen(span);
  }

  async function moveFocus(index: number) {
    const target = spans[index];
    if (!target) return;
    focus = target.span_id;
    if (windowedMode && scroller) {
      const next = revealScrollTop(index, TRACE_ROW_HEIGHT, viewportHeight > 0 ? viewportHeight : 600, scrollTop);
      if (next !== scrollTop) {
        scroller.scrollTop = next;
        scrollTop = next;
      }
    }
    await tick();
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-span-row]')).find(
      (el) => el.dataset.spanId === target.span_id,
    );
    row?.focus();
  }

  function onRowKeydown(e: KeyboardEvent, span: SpanListItem, index: number) {
    // Enter and Space on the link or any control inside the row stay native.
    if (e.target !== e.currentTarget) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onOpen(span);
    } else if (e.key === 'ArrowDown' || e.key === 'j') {
      e.preventDefault();
      void moveFocus(Math.min(spans.length - 1, index + 1));
    } else if (e.key === 'ArrowUp' || e.key === 'k') {
      e.preventDefault();
      void moveFocus(Math.max(0, index - 1));
    }
  }

  function statusLabel(span: SpanListItem): string {
    return span.status_code === 'ERROR' ? 'Error' : span.status_code === 'OK' ? 'OK' : 'Unset';
  }
  function statusTone(span: SpanListItem) {
    return stateTone(span.status_code === 'ERROR' ? 'failed' : span.status_code === 'OK' ? 'ok' : 'pending');
  }

  const spanHref = (s: SpanListItem) => traceDetailUrl(s.trace_id, s.project_id ?? projectId, s.span_id);
</script>

{#snippet pill(s: SpanListItem)}
  {@const tone = statusTone(s)}
  <span class="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium {tone.badge}">
    <span class="size-1.5 rounded-full {tone.dot}" aria-hidden="true"></span>
    {statusLabel(s)}
  </span>
{/snippet}

{#snippet sortable(column: 'start_time' | 'duration', label: string, align: string)}
  <div role="columnheader" aria-sort={onSort ? (column === sortBy ? (sortOrder === 'asc' ? 'ascending' : 'descending') : 'none') : undefined} class={align}>
    {#if onSort}
      <button
        type="button"
        class="flex items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onclick={() => onSort(column, column === sortBy ? (sortOrder === 'desc' ? 'asc' : 'desc') : 'desc')}
      >
        {label}
        {#if column === sortBy}
          {#if sortOrder === 'asc'}<ArrowUp class="size-3" aria-hidden="true" />{:else}<ArrowDown class="size-3" aria-hidden="true" />{/if}
        {/if}
      </button>
    {:else}
      {label}
    {/if}
  </div>
{/snippet}

{#if error}
  {#if timedOut}
    <AnalyzeError message={error} {timedOut} {onRetry} />
  {:else}
    <EmptyState variant="error" title="Could not load spans" description={error}>
      {#snippet actions()}
        {#if onRetry}
          <Button variant="outline" size="sm" onclick={onRetry}>Retry</Button>
        {/if}
      {/snippet}
    </EmptyState>
  {/if}
{:else}
  <div class="space-y-3">
    {#if $isMobile}
      {#if loading && spans.length === 0}
        <div class="space-y-2" aria-busy="true">
          {#each [0, 1, 2, 3, 4] as i (i)}
            <div data-skeleton-row class="h-20 animate-pulse rounded-lg border bg-muted/40"></div>
          {/each}
        </div>
      {:else if spans.length === 0}
        <EmptyState variant="no-results" title="No spans match these filters" />
      {:else}
        <ul data-testid="span-list" class="overflow-hidden rounded-lg border bg-card {loading ? 'opacity-60' : ''}">
          {#each spans as s (`${s.trace_id}:${s.span_id}`)}
            <li class="border-b last:border-b-0">
              <!-- A tap goes straight to the full page: no sheet on phones. -->
              <a
                href={spanHref(s)}
                class="block px-3 py-3 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span class="flex items-center justify-between gap-2 text-xs">
                  <span class="min-w-0 font-mono text-muted-foreground"><Timestamp value={s.start_time} precision="ms" /></span>
                  <span class="shrink-0">{@render pill(s)}</span>
                </span>
                <span class="mt-1 line-clamp-2 break-words font-mono text-sm">{s.operation_name}</span>
                <span class="mt-1 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                  <span class="break-all">{s.service_name}</span>
                  <span aria-hidden="true">&middot;</span>
                  <span class="tabular-nums">{formatDuration(s.duration_ms)}</span>
                </span>
              </a>
            </li>
          {/each}
        </ul>
      {/if}
    {:else}
      <div
        bind:this={scroller}
        data-testid="span-scroller"
        class="rounded-md border {windowedMode ? 'max-h-[70vh] overflow-y-auto' : 'overflow-x-auto'}"
        onscroll={onScroll}
      >
        <div role="table" aria-label="Spans" aria-busy={loading} class="min-w-[44rem]">
          <div
            bind:this={header}
            role="row"
            class="sticky top-0 z-10 grid h-9 {COLUMNS} items-center gap-3 border-b bg-muted px-3 text-xs font-medium text-muted-foreground"
          >
            {@render sortable('start_time', 'Start', '')}
            <div role="columnheader">Service</div>
            <div role="columnheader">Operation</div>
            {@render sortable('duration', 'Duration', 'text-right')}
            <div role="columnheader">Status</div>
          </div>
          <div role="rowgroup" class={loading && spans.length > 0 ? 'opacity-60 transition-opacity' : ''}>
            {#if loading && spans.length === 0}
              {#each Array.from({ length: SKELETON_ROWS }, (_, i) => i) as i (i)}
                <div data-skeleton-row class="grid h-9 {COLUMNS} items-center gap-3 border-b px-3 last:border-b-0">
                  <div class="h-3 w-24 animate-pulse rounded bg-muted"></div>
                  <div class="h-3 w-16 animate-pulse rounded bg-muted"></div>
                  <div class="h-3 w-2/3 animate-pulse rounded bg-muted"></div>
                  <div class="ml-auto h-3 w-24 animate-pulse rounded bg-muted"></div>
                  <div class="h-3 w-10 animate-pulse rounded bg-muted"></div>
                </div>
              {/each}
            {:else}
              {#if win.padTop > 0}<div aria-hidden="true" style="height: {win.padTop}px"></div>{/if}
              {#each visible as s, i (`${s.trace_id}:${s.span_id}`)}
                {@const error = s.status_code === 'ERROR'}
                {@const color = error ? null : serviceColorVar(s.service_name, serviceOrder)}
                <!-- The row is the list's one tab stop; arrows and J/K are handled here, Enter and Space only on the row itself. -->
                <!-- svelte-ignore a11y_click_events_have_key_events -->
                <div
                  role="row"
                  tabindex={tabStopId === s.span_id ? 0 : -1}
                  data-span-row
                  data-span-id={s.span_id}
                  class="grid h-9 {COLUMNS} cursor-pointer items-center gap-3 border-b px-3 text-sm last:border-b-0 hover:bg-muted/50 focus-visible:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                  onclick={(e) => onRowClick(e, s)}
                  onkeydown={(e) => onRowKeydown(e, s, win.start + i)}
                  onfocus={(e) => {
                    if (e.target !== e.currentTarget) return;
                    focus = s.span_id;
                    onFocus?.(s.span_id);
                  }}
                >
                  <div role="cell" class="truncate font-mono text-xs tabular-nums text-muted-foreground">
                    <Timestamp value={s.start_time} precision="ms" />
                  </div>
                  <div role="cell" class="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                    <span
                      class="inline-block size-2 shrink-0 rounded-full {error ? 'bg-destructive' : ''}"
                      style={color ? `background-color: ${color}` : undefined}
                      aria-hidden="true"
                    ></span>
                    <span class="truncate" title={s.service_name}>{s.service_name}</span>
                  </div>
                  <div role="cell" class="min-w-0">
                    <a
                      href={spanHref(s)}
                      title={s.operation_name}
                      class="block truncate rounded-sm font-mono text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onclick={(e) => onLinkClick(e, s)}>{s.operation_name}</a
                    >
                  </div>
                  <div role="cell" data-duration-cell class="flex items-center justify-end gap-2 tabular-nums">
                    <span class="h-1.5 w-12 shrink-0 rounded-full bg-muted" aria-hidden="true">
                      <span
                        data-duration-bar
                        class="block h-full rounded-full {error ? 'bg-destructive' : ''}"
                        style="width: {durationBarPercent(s.duration_ms, maxDuration)}%{color ? `; background-color: ${color}` : ''}"
                      ></span>
                    </span>
                    <span class="w-14 shrink-0 text-right">{formatDuration(s.duration_ms)}</span>
                  </div>
                  <div role="cell">{@render pill(s)}</div>
                </div>
              {/each}
              {#if win.padBottom > 0}<div aria-hidden="true" style="height: {win.padBottom}px"></div>{/if}
            {/if}
          </div>
        </div>
        {#if !loading && spans.length === 0}
          <EmptyState variant="no-results" title="No spans match these filters" />
        {/if}
      </div>
    {/if}
    <div class="space-y-1">
      <Pagination {page} {pageSize} total={pagedTotal} {onPageChange} />
      {#if capped}
        <p class="text-xs text-muted-foreground">Showing the first {MAX_SPANS.toLocaleString('en-US')} spans</p>
      {/if}
    </div>
  </div>
{/if}
