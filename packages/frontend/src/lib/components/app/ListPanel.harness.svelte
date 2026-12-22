<script lang="ts">
  // Test harness: a ListPanel with a DataTable whose rows open a page.
  import { createRawSnippet } from 'svelte';
  import ListPanel from './ListPanel.svelte';
  import DataTable from './DataTable.svelte';
  import type { DataTableColumn } from './data-table';

  type Row = { id: string; name: string };

  interface Props {
    rows: Row[];
    total?: number | null;
    loading?: boolean;
    links?: boolean;
    onRowOpen?: (row: Row) => void;
    withMobileRow?: boolean;
  }

  let { rows, total = rows.length, loading = false, links = true, onRowOpen, withMobileRow = false }: Props = $props();

  const cell = (html: (r: Row) => string) => createRawSnippet<[Row]>((row) => ({ render: () => html(row()) }));

  const columns: DataTableColumn<Row>[] = [
    { key: 'name', header: 'Name', cell: cell((r) => `<a href="/items/${r.id}">${r.name}</a>`) },
    { key: 'note', header: 'Note', cell: cell((r) => `<span>note ${r.id}</span>`) },
    { key: 'actions', header: 'Actions', cell: cell((r) => `<span><button type="button">Delete ${r.name}</button></span>`) },
  ];
</script>

<ListPanel count={total} noun={['item', 'items']} {loading} note="Last 24 hours">
  {#snippet controls()}<button type="button">Columns</button>{/snippet}
  <DataTable
    {columns}
    {rows}
    {loading}
    selectable
    rowKey={(r: Row) => r.id}
    rowHref={links ? (r: Row) => (r.id === 'gone' ? undefined : `/items/${r.id}`) : undefined}
    {onRowOpen}
    mobileRow={withMobileRow ? cell((r) => `<a href="/items/${r.id}">${r.name}</a>`) : undefined}
  />
  {#snippet footer()}<p>Page 1</p>{/snippet}
</ListPanel>
