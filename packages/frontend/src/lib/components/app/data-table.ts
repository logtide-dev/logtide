import type { Snippet } from 'svelte';

export type DataTableColumn<T> = {
  key: string;
  header: string;
  sortable?: boolean;
  /** Text stays on one line and is cut at 16rem; `whitespace-normal` lets a column wrap. */
  class?: string;
  /** Holds switches or buttons: a click that misses one does not open the row. Always so for `actions`. */
  controls?: boolean;
  /**
   * The column with the text that names the row: it takes the room the others leave, and has the
   * quiet second line. The first column when none says so. Its cell truncates its own text.
   */
  main?: boolean;
  /**
   * Who leaves first when the card is too narrow for all: the highest number. Without one, the
   * columns leave from the right, before those with a number. The main column and the controls stay.
   */
  priority?: number;
  /**
   * What the second line says of a column that has left: its cell after its header (default),
   * the cell alone ('plain'), a text of its own (nothing when empty), or nothing (false).
   */
  fold?: false | 'plain' | ((row: T) => string | null | undefined);
  cell: Snippet<[T]>;
};

export type DataTableSort = { key: string; dir: 'asc' | 'desc' };

const NO_PRIORITY = 1000;

export const isControls = <T>(col: DataTableColumn<T>) => col.controls === true || col.key === 'actions';

export function mainColumn<T>(columns: DataTableColumn<T>[]): DataTableColumn<T> | undefined {
  return (
    columns.find((c) => c.main) ??
    columns.find((c) => /(^|\s)max-w-0(\s|$)/.test(c.class ?? '')) ??
    columns.find((c) => !isControls(c))
  );
}

/** Keys of the columns that may leave, the first to go first. */
export function leaveOrder<T>(columns: DataTableColumn<T>[]): string[] {
  const main = mainColumn(columns);
  return columns
    .map((col, i) => ({ col, rank: col.priority ?? NO_PRIORITY + i }))
    .filter(({ col }) => col !== main && (!isControls(col) || col.priority !== undefined))
    .sort((a, b) => b.rank - a.rank)
    .map(({ col }) => col.key);
}

/**
 * Finds how many columns must leave for the table to be as wide as its card. It measures instead of
 * counting, so long names and other fonts are right too, and remembers what it measured: making the
 * window wider brings the columns back.
 */
export function createColumnFit() {
  let wanted: number[] = [];
  return {
    /** Other rows or columns: what was measured no longer holds. */
    forget() {
      wanted = [];
    },
    /**
     * @param room width of the card
     * @param steps how many times something can leave
     * @param show draws the table with that many steps taken
     * @param width of the table as drawn
     */
    run(room: number, steps: number, show: (taken: number) => void, width: () => number): number {
      let taken = 0;
      while (taken < steps && wanted[taken] !== undefined && wanted[taken] > room) taken++;
      show(taken);
      while (taken < steps) {
        const now = width();
        if (now <= room) break;
        wanted[taken] = now;
        show(++taken);
      }
      return taken;
    },
  };
}
