<script lang="ts">
  // Test harness: a table with columns of every kind.
  import { createRawSnippet } from 'svelte';
  import DataTable from './DataTable.svelte';
  import type { DataTableColumn } from './data-table';

  type Row = { id: string; name: string };
  let { rows }: { rows: Row[] } = $props();

  const cell = (key: string) =>
    createRawSnippet<[Row]>((row) => ({ render: () => `<span>${key} of ${row().name}</span>` }));

  const columns: DataTableColumn<Row>[] = [
    { key: 'state', header: 'State', priority: 1, fold: 'plain', cell: cell('state') },
    { key: 'name', header: 'Name', main: true, cell: createRawSnippet<[Row]>((row) => ({ render: () => `<a href="/x">${row().name}</a>` })) },
    { key: 'owner', header: 'Owner', priority: 2, fold: (r) => (r.id === 'a' ? 'Ada' : null), cell: cell('owner') },
    { key: 'trend', header: 'Trend', priority: 9, fold: false, cell: cell('trend') },
    { key: 'seen', header: 'Seen', cell: cell('seen') },
    { key: 'on', header: 'On', controls: true, cell: createRawSnippet<[Row]>(() => ({ render: () => '<button>flip</button>' })) },
    { key: 'actions', header: '', cell: createRawSnippet<[Row]>(() => ({ render: () => '<button>menu</button>' })) },
  ];
</script>

<DataTable {columns} {rows} rowKey={(r: Row) => r.id} rowHref={(r: Row) => `/items/${r.id}`} selectable />
