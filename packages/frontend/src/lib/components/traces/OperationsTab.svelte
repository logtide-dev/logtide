<script lang="ts">
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import { Button } from '$lib/components/ui/button';
  import type { Snippet } from 'svelte';
  import type { DataTableColumn, DataTableSort } from '$lib/components/app/data-table';
  import type { OperationRow } from '$lib/api/traces';
  import { levelTone } from '$lib/utils/severity';
  import BellPlus from '@lucide/svelte/icons/bell-plus';
  import { spanAlertFromOperation, type CreateAlertSeed } from '$lib/components/alerts/span/span-alert-model';
  import { serviceColorVar } from '$lib/utils/trace-tree';
  import { formatDuration } from './format';
  import { methodBadgeFor, parseHttpMethod } from './trace-row';
  import SpanBadge from './SpanBadge.svelte';
  import EstimatedHint from './EstimatedHint.svelte';
  import { markEstimated } from './estimated';
  import { formatMeasure } from './analyze-model';

  interface Props {
    rows: OperationRow[];
    loading: boolean;
    error?: string | null;
    serviceOrder: string[];
    onOpen: (row: OperationRow) => void;
    onRetry?: () => void;
    /** Opens the span alert dialog for an operation; without it the rows carry no alert action. */
    onCreateAlert?: (seed: CreateAlertSeed) => void;
    /** The one project an alert would watch; null disables the actions. */
    alertProjectId?: string | null;
  }

  let { rows, loading, error = null, serviceOrder, onOpen, onRetry, onCreateAlert, alertProjectId = null }: Props = $props();

  const ALERT_REASON = 'Alerts watch one project at a time';

  function createAlert(event: Event, row: OperationRow) {
    // The row opens the operation on click; this button must not.
    event.stopPropagation();
    if (!alertProjectId || !onCreateAlert) return;
    onCreateAlert({
      ...spanAlertFromOperation(row, alertProjectId),
      current: Number.isFinite(row.p95Ms) ? row.p95Ms : null,
    });
  }

  let sort = $state<DataTableSort | undefined>({ key: 'p95Ms', dir: 'desc' });

  const ERROR_RATE_WARN = 0.05;

  function num(v: number): number {
    return Number.isFinite(v) ? v : 0;
  }

  function pct(v: number, estimated?: boolean): string {
    return markEstimated(`${(num(v) * 100).toFixed(1)}%`, estimated, num(v));
  }

  function perMin(v: number, estimated?: boolean): string {
    const n = num(v);
    // A real but tiny rate must not read as zero.
    if (n > 0 && n < 0.05) return '<0.1/min';
    return markEstimated(`${(n >= 10 ? Math.round(n) : Math.round(n * 10) / 10).toLocaleString('en-US')}/min`, estimated, n);
  }

  const requests = (r: OperationRow) => formatMeasure(num(r.count), 'count', { estimated: r.estimated });
  const anyEstimated = $derived(rows.some((r) => r.estimated === true));

  const sortValue: Record<string, (r: OperationRow) => number | string> = {
    service: (r) => r.service,
    operation: (r) => r.operation,
    count: (r) => num(r.count),
    throughputPerMin: (r) => num(r.throughputPerMin),
    errorRate: (r) => num(r.errorRate),
    p50Ms: (r) => num(r.p50Ms),
    p95Ms: (r) => num(r.p95Ms),
    p99Ms: (r) => num(r.p99Ms),
  };

  const sorted = $derived.by(() => {
    const s = sort ?? { key: 'p95Ms', dir: 'desc' as const };
    const get = sortValue[s.key] ?? sortValue.p95Ms;
    const factor = s.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = get(a);
      const bv = get(b);
      const cmp =
        typeof av === 'string' || typeof bv === 'string'
          ? String(av).localeCompare(String(bv))
          : av - bv;
      return cmp * factor;
    });
  });

  // Enter opens the row; preventDefault stops the browser from also firing a click.
  function onKey(event: KeyboardEvent, row: OperationRow) {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    onOpen(row);
  }

  // svelte-check sees two Snippet types here; the runtime values are identical.
  const cell = (s: unknown) => s as DataTableColumn<OperationRow>['cell'];
  const emptySnippet = emptyRows as unknown as Snippet;
  const mobileSnippet = mobileRow as unknown as Snippet<[OperationRow]>;

  // The trailing action cell has a fixed width and is always there, so a hover moves nothing.
  const alertColumn: DataTableColumn<OperationRow> = {
    key: 'alert',
    header: '',
    controls: true,
    class: 'w-10 min-w-10 max-w-10 px-0 text-center',
    cell: cell(alertCell),
  };
  const baseColumns: DataTableColumn<OperationRow>[] = [
    { key: 'service', header: 'Service', sortable: true, cell: cell(serviceCell) },
    { key: 'operation', header: 'Operation', sortable: true, cell: cell(operationCell) },
    { key: 'count', header: 'Requests', sortable: true, class: 'text-right', cell: cell(countCell) },
    { key: 'throughputPerMin', header: 'Throughput', sortable: true, class: 'text-right', cell: cell(throughputCell) },
    { key: 'errorRate', header: 'Error rate', sortable: true, class: 'text-right', cell: cell(errorCell) },
    { key: 'p50Ms', header: 'p50', sortable: true, class: 'text-right', cell: cell(p50Cell) },
    { key: 'p95Ms', header: 'p95', sortable: true, class: 'text-right', cell: cell(p95Cell) },
    { key: 'p99Ms', header: 'p99', sortable: true, class: 'text-right', cell: cell(p99Cell) },
  ];
  const columns = $derived(onCreateAlert ? [...baseColumns, alertColumn] : baseColumns);
</script>

{#snippet serviceCell(r: OperationRow)}
  <span class="inline-flex items-center gap-2 text-sm">
    <span
      class="size-2 shrink-0 rounded-full"
      style="background-color: {serviceColorVar(r.service, serviceOrder)}"
      aria-hidden="true"
    ></span>
    {r.service}
  </span>
{/snippet}

{#snippet operationName(r: OperationRow)}
  {@const http = parseHttpMethod(r.operation)}
  {#if http}
    <SpanBadge badge={methodBadgeFor(http.method)} />
    <span class="truncate">{http.path}</span>
  {:else}
    <span class="truncate">{r.operation}</span>
  {/if}
{/snippet}

{#snippet operationCell(r: OperationRow)}
  <button
    type="button"
    class="inline-flex max-w-[32rem] items-center gap-1.5 rounded px-1 text-left font-mono text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    title={r.operation}
    onclick={() => onOpen(r)}
    onkeydown={(e) => onKey(e, r)}
  >
    {@render operationName(r)}
  </button>
{/snippet}

{#snippet countCell(r: OperationRow)}
  <span class="tabular-nums">{requests(r)}</span>
{/snippet}

{#snippet throughputCell(r: OperationRow)}
  <span class="tabular-nums">{perMin(r.throughputPerMin, r.estimated)}</span>
{/snippet}

{#snippet errorCell(r: OperationRow)}
  <span class="tabular-nums {num(r.errorRate) > ERROR_RATE_WARN ? levelTone('error').text : ''}">{pct(r.errorRate, r.estimated)}</span>
{/snippet}

{#snippet p50Cell(r: OperationRow)}
  <span class="tabular-nums">{formatDuration(num(r.p50Ms))}</span>
{/snippet}

{#snippet p95Cell(r: OperationRow)}
  <span class="tabular-nums">{formatDuration(num(r.p95Ms))}</span>
{/snippet}

{#snippet p99Cell(r: OperationRow)}
  <span class="tabular-nums">{formatDuration(num(r.p99Ms))}</span>
{/snippet}

{#snippet alertCell(r: OperationRow)}
  <button
    type="button"
    class="inline-flex size-6 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed [tr:focus-within_&]:opacity-100 [tr:hover_&]:opacity-100"
    aria-label="Create alert for {r.operation}"
    title={alertProjectId ? 'Create alert' : ALERT_REASON}
    disabled={!alertProjectId}
    onclick={(e) => createAlert(e, r)}
  >
    <BellPlus class="size-3.5" aria-hidden="true" />
  </button>
{/snippet}

{#snippet mobileRow(r: OperationRow)}
  <span class="flex min-w-0 items-center gap-1.5 font-mono text-sm">{@render operationName(r)}</span>
  <span class="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">
    <span class="size-2 shrink-0 rounded-full" style="background-color: {serviceColorVar(r.service, serviceOrder)}" aria-hidden="true"></span>
    {r.service}
  </span>
  <span class="mt-1.5 grid grid-cols-3 gap-x-2 gap-y-1 text-xs">
    <span><span class="block text-muted-foreground">Requests</span><span class="tabular-nums">{requests(r)}</span></span>
    <span><span class="block text-muted-foreground">Error rate</span><span class="tabular-nums {num(r.errorRate) > ERROR_RATE_WARN ? levelTone('error').text : ''}">{pct(r.errorRate, r.estimated)}</span></span>
    <span><span class="block text-muted-foreground">Throughput</span><span class="tabular-nums">{perMin(r.throughputPerMin, r.estimated)}</span></span>
    <span><span class="block text-muted-foreground">p50</span><span class="tabular-nums">{formatDuration(num(r.p50Ms))}</span></span>
    <span><span class="block text-muted-foreground">p95</span><span class="tabular-nums">{formatDuration(num(r.p95Ms))}</span></span>
    <span><span class="block text-muted-foreground">p99</span><span class="tabular-nums">{formatDuration(num(r.p99Ms))}</span></span>
  </span>
  {#if onCreateAlert}
    <button
      type="button"
      class="mt-1.5 inline-flex h-9 items-center gap-1 rounded text-xs text-primary-text underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:text-muted-foreground disabled:no-underline max-md:h-11"
      title={alertProjectId ? undefined : ALERT_REASON}
      disabled={!alertProjectId}
      onclick={(e) => createAlert(e, r)}
    >
      <BellPlus class="size-3.5" aria-hidden="true" />
      Create alert
    </button>
  {/if}
{/snippet}

{#snippet emptyRows()}
  <EmptyState variant="no-results" title="No operations in this range" />
{/snippet}

{#if error}
  <EmptyState variant="error" title="Could not load operations" description={error}>
    {#snippet actions()}
      {#if onRetry}
        <Button variant="outline" size="sm" onclick={onRetry}>Retry</Button>
      {/if}
    {/snippet}
  </EmptyState>
{:else}
  <ListPanel label="Operations" count={sorted.length} noun={['operation', 'operations']} {loading}>
  <DataTable
    {columns}
    rows={sorted}
    rowKey={(r: OperationRow) => `${r.service}::${r.operation}`}
    onRowClick={onOpen}
    mobileRow={mobileSnippet}
    {loading}
    bind:sort
    empty={emptySnippet}
  />
  {#snippet footer()}
    {#if anyEstimated && !loading}
      <EstimatedHint />
    {/if}
  {/snippet}
  </ListPanel>
{/if}
