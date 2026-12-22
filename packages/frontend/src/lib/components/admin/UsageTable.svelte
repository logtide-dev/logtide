<script lang="ts" module>
  export interface UsageCell {
    text: string;
    /** Muted second line, e.g. the raw metric id. */
    sub?: string;
  }

  export interface UsageTableRow {
    key: string;
    cells: Array<string | UsageCell>;
  }

  export interface UsageTableHeader {
    label: string;
    align?: 'left' | 'right';
  }
</script>

<script lang="ts">
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import type { Snippet } from 'svelte';
  import { Skeleton } from '$lib/components/ui/skeleton';

  interface Props {
    headers: UsageTableHeader[];
    rows: UsageTableRow[];
    loading?: boolean;
    empty?: string;
    caption?: string;
    /** Accessible name, when the caption says nothing more. */
    label?: string;
  }

  let { headers, rows, loading = false, empty = 'No data for this period.', caption, label }: Props = $props();

  function cellOf(c: string | UsageCell): UsageCell {
    return typeof c === 'string' ? { text: c } : c;
  }

  // One snippet for each position: no usage table has more than four.
  const columns = $derived<DataTableColumn<UsageTableRow>[]>(
    headers.map((h, i) => ({
      key: h.label,
      header: h.label,
      main: i === 0,
      // Numbers are short: all of them stay, also on a narrow card.
      class: i === 0 ? 'min-w-24' : h.align === 'right' ? 'text-right tabular-nums' : '',
      cell: [cell0, cell1, cell2, cell3][i] as unknown as Snippet<[UsageTableRow]>,
    }))
  );
</script>

{#snippet cellAt(row: UsageTableRow, i: number)}
  {@const cell = cellOf(row.cells[i] ?? '')}
  {cell.text}
  {#if cell.sub}<span class="block font-mono text-xs text-muted-foreground">{cell.sub}</span>{/if}
{/snippet}
{#snippet cell0(row: UsageTableRow)}{@render cellAt(row, 0)}{/snippet}
{#snippet cell1(row: UsageTableRow)}{@render cellAt(row, 1)}{/snippet}
{#snippet cell2(row: UsageTableRow)}{@render cellAt(row, 2)}{/snippet}
{#snippet cell3(row: UsageTableRow)}{@render cellAt(row, 3)}{/snippet}

{#if loading}
  <div class="space-y-2 p-4" aria-busy="true">
    <Skeleton class="h-6 w-full" />
    <Skeleton class="h-6 w-full" />
    <Skeleton class="h-6 w-2/3" />
  </div>
{:else if rows.length === 0}
  <p class="px-4 py-8 text-center text-sm text-muted-foreground">{empty}</p>
{:else}
  <div class="p-3">
    <DataTable {columns} {rows} rowKey={(r: UsageTableRow) => r.key} label={label ?? caption} dense framed />
  </div>
{/if}
