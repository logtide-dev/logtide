<script lang="ts">
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import { SelectField } from '$lib/components/ui/select';
  import type { Snippet } from 'svelte';
  import type { DataTableColumn, DataTableSort } from '$lib/components/app/data-table';
  import { traceStats, type StatsGroupBy, type StatsRow } from '$lib/utils/trace-analysis';
  import { levelTone } from '$lib/utils/severity';
  import { formatDuration } from './format';
  import type { TraceViewState } from './trace-view-state.svelte';

  interface Props {
    state: TraceViewState;
  }

  let { state: tv }: Props = $props();

  let groupBy = $state<StatsGroupBy>('service');
  let sort = $state<DataTableSort | undefined>({ key: 'selfMs', dir: 'desc' });

  const GROUP_OPTIONS: { value: StatsGroupBy; label: string }[] = [
    { value: 'service', label: 'Service' },
    { value: 'operation', label: 'Operation' },
    { value: 'kind', label: 'Kind' },
    { value: 'status', label: 'Status' },
  ];

  // Search does not match kind or status, so only these two groupings can open the waterfall on a key.
  const clickable = $derived(groupBy === 'service' || groupBy === 'operation');

  const stats = $derived(traceStats(tv.roots, tv.timings, tv.critical, groupBy));

  const sortValue: Record<string, (r: StatsRow) => number | string> = {
    key: (r) => r.key,
    count: (r) => r.count,
    errors: (r) => r.errors,
    totalMs: (r) => r.totalMs,
    selfMs: (r) => r.selfMs,
    criticalMs: (r) => r.criticalMs,
  };

  const sorted = $derived.by(() => {
    const s = sort ?? { key: 'selfMs', dir: 'desc' as const };
    const get = sortValue[s.key] ?? sortValue.selfMs;
    const factor = s.dir === 'asc' ? 1 : -1;
    return [...stats].sort((a, b) => {
      const av = get(a);
      const bv = get(b);
      const cmp =
        typeof av === 'string' || typeof bv === 'string'
          ? String(av).localeCompare(String(bv))
          : av - bv;
      return cmp * factor;
    });
  });

  function open(row: StatsRow) {
    if (groupBy === 'service') tv.serviceFilter = row.key;
    else if (groupBy === 'operation') tv.setQuery(row.key);
    else return;
    tv.view = 'waterfall';
  }

  // svelte-check sees two Snippet types here; the runtime values are identical.
  const cell = (s: unknown) => s as DataTableColumn<StatsRow>['cell'];
  const emptySnippet = emptyRows as unknown as Snippet;

  const columns: DataTableColumn<StatsRow>[] = [
    { key: 'key', header: 'Name', sortable: true, main: true, cell: cell(nameCell) },
    { key: 'count', header: 'Count', sortable: true, priority: 3, class: 'text-right', cell: cell(countCell) },
    { key: 'errors', header: 'Errors', sortable: true, priority: 2, class: 'text-right', cell: cell(errorsCell) },
    { key: 'totalMs', header: 'Total', sortable: true, priority: 1, class: 'text-right', cell: cell(totalCell) },
    { key: 'selfMs', header: 'Self time', sortable: true, priority: 4, class: 'text-right', cell: cell(selfCell) },
    { key: 'criticalMs', header: 'Critical path', sortable: true, priority: 5, class: 'text-right', cell: cell(criticalCell) },
  ];
</script>

{#snippet nameCell(r: StatsRow)}
  {#if clickable}
    <button
      type="button"
      class="max-w-full truncate rounded px-1 text-left font-mono text-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      title={r.key}
      onclick={() => open(r)}
    >
      {r.key}
    </button>
  {:else}
    <span class="block truncate font-mono text-sm">{r.key}</span>
  {/if}
{/snippet}

{#snippet countCell(r: StatsRow)}
  <span class="tabular-nums">{r.count.toLocaleString('en-US')}</span>
{/snippet}

{#snippet errorsCell(r: StatsRow)}
  <span class="tabular-nums {r.errors > 0 ? levelTone('error').text : ''}">{r.errors.toLocaleString('en-US')}</span>
{/snippet}

{#snippet totalCell(r: StatsRow)}
  <span class="tabular-nums">{formatDuration(r.totalMs)}</span>
{/snippet}

{#snippet selfCell(r: StatsRow)}
  <span class="tabular-nums">{formatDuration(r.selfMs)}</span>
{/snippet}

{#snippet criticalCell(r: StatsRow)}
  <span class="tabular-nums">{formatDuration(r.criticalMs)}</span>
{/snippet}

{#snippet emptyRows()}
  <EmptyState variant="no-results" title="No spans to summarize" />
{/snippet}

<ListPanel label="Statistics" count={sorted.length} noun={['group', 'groups']}>
  {#snippet controls()}
    <div class="flex items-center gap-2">
      <span class="text-xs font-medium text-muted-foreground" aria-hidden="true">Group by</span>
      <SelectField
        aria-label="Group by"
        size="sm"
        class="w-40"
        value={groupBy}
        onValueChange={(v) => (groupBy = (v || 'service') as StatsGroupBy)}
        options={GROUP_OPTIONS}
      />
    </div>
  {/snippet}
  <DataTable
    {columns}
    rows={sorted}
    rowKey={(r: StatsRow) => r.key}
    onRowClick={clickable ? open : undefined}
    bind:sort
    empty={emptySnippet}
  />
</ListPanel>
