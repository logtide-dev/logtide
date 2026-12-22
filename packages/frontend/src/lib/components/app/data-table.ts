import type { Snippet } from 'svelte';

export type DataTableColumn<T> = {
  key: string;
  header: string;
  sortable?: boolean;
  class?: string;
  /** Holds switches or buttons: a click that misses one does not open the row. Always so for `actions`. */
  controls?: boolean;
  cell: Snippet<[T]>;
};

export type DataTableSort = { key: string; dir: 'asc' | 'desc' };
