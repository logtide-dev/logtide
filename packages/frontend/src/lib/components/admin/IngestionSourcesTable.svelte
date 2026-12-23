<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { IngestionSource } from '$lib/api/admin';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import { formatBytes, formatCompact, formatCount } from '$lib/utils/format-number';

  type Source = IngestionSource & { organizationName?: string | null };

  interface Props {
    kind: 'organization' | 'project';
    rows: Source[];
    loading: boolean;
    emptyText: string;
    /** Adds the time of the last data received. */
    showLast?: boolean;
  }

  let { kind, rows, loading, emptyText, showLast = false }: Props = $props();

  const asCell = (s: unknown) => s as Snippet<[Source]>;
  const many = $derived(kind === 'project' ? 'Projects' : 'Organizations');
  const number = 'whitespace-nowrap text-right tabular-nums';
  const columns = $derived<DataTableColumn<Source>[]>([
    { key: 'name', header: kind === 'project' ? 'Project' : 'Organization', main: true, cell: asCell(nameCell) },
    { key: 'bytes', header: 'Data', priority: 1, class: number, cell: asCell(bytesCell) },
    { key: 'logs', header: 'Logs', priority: 2, class: number, cell: asCell(logsCell) },
    { key: 'spans', header: 'Spans', priority: 3, class: number, cell: asCell(spansCell) },
    { key: 'metrics', header: 'Metrics', priority: 4, class: number, cell: asCell(metricsCell) },
    ...(showLast ? [{ key: 'last', header: 'Last data', priority: 5, class: 'whitespace-nowrap text-right', cell: asCell(lastCell) }] : []),
  ]);
</script>

{#snippet nameCell(r: Source)}
  {#if r.name === null}
    <span class="text-muted-foreground">Deleted {kind}</span>
  {:else}
    <a href="/dashboard/admin/{kind}s/{r.id}" class="block truncate font-medium underline-offset-4 hover:text-primary-text hover:underline">{r.name}</a>
  {/if}
  {#if r.organizationName}<span class="block truncate text-xs text-muted-foreground">{r.organizationName}</span>{/if}
{/snippet}
{#snippet bytesCell(r: Source)}{formatBytes(r.bytes)}{/snippet}
{#snippet logsCell(r: Source)}<span title={formatCount(r.logs)}>{formatCompact(r.logs)}</span>{/snippet}
{#snippet spansCell(r: Source)}<span title={formatCount(r.spans)}>{formatCompact(r.spans)}</span>{/snippet}
{#snippet metricsCell(r: Source)}<span title={formatCount(r.metrics)}>{formatCompact(r.metrics)}</span>{/snippet}
{#snippet lastCell(r: Source)}{#if r.lastReceivedAt}<Timestamp value={r.lastReceivedAt} />{:else}-{/if}{/snippet}

{#snippet mobile(r: Source)}
  <div class="space-y-0.5">
    <div class="flex items-start justify-between gap-2">
      <div class="min-w-0">{@render nameCell(r)}</div>
      <span class="tabular-nums">{formatBytes(r.bytes)}</span>
    </div>
    <p class="text-xs text-muted-foreground">
      {formatCompact(r.logs)} logs, {formatCompact(r.spans)} spans, {formatCompact(r.metrics)} datapoints
    </p>
  </div>
{/snippet}

<ListPanel label={many} count={rows.length} noun={[kind, many.toLowerCase()]} {loading}>
  <DataTable
    {columns}
    {rows}
    {loading}
    rowKey={(r) => r.id}
    rowHref={(r) => (r.name === null ? undefined : `/dashboard/admin/${kind}s/${r.id}`)}
    mobileRow={asCell(mobile)}
  >
    {#snippet empty()}{emptyText}{/snippet}
  </DataTable>
</ListPanel>
