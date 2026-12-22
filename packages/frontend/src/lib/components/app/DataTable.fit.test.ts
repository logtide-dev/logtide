import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';

const { goto } = vi.hoisted(() => ({ goto: vi.fn() }));
vi.mock('$app/navigation', () => ({ goto }));

import Harness from './DataTable.fit.harness.svelte';
import { createColumnFit, leaveOrder, type DataTableColumn } from './data-table';
import { layoutTables, tablesFit, WIDTHS, roomAt } from '$lib/test-utils/table-width';

const rows = [
  { id: 'a', name: 'Alpha' },
  { id: 'b', name: 'Bravo' },
];

const headers = () => screen.getAllByRole('columnheader').map((h) => h.textContent?.trim()).filter(Boolean);
const folded = (key: string) => [...document.querySelectorAll(`[data-fold="${key}"]`)].map((e) => e.textContent?.replace(/\s+/g, ' ').trim());

let room = 1000;
let undo: () => void;
let observers: (() => void)[] = [];

beforeEach(() => {
  observers = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        observers.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  undo = layoutTables(() => room);
  goto.mockClear();
});
afterEach(() => {
  undo();
  vi.unstubAllGlobals();
});

const resize = (to: number) => {
  room = to;
  observers.forEach((cb) => cb());
};

describe('leaveOrder', () => {
  const col = (key: string, over: Partial<DataTableColumn<unknown>> = {}) => ({ key, header: key, cell: null as never, ...over });

  it('sends away columns without a number from the right, then the highest number', () => {
    expect(leaveOrder([col('name'), col('a', { priority: 1 }), col('b'), col('c', { priority: 5 }), col('d'), col('actions')])).toEqual([
      'd', 'b', 'c', 'a',
    ]);
  });

  it('never the main column, nor the controls', () => {
    expect(leaveOrder([col('a'), col('text', { main: true }), col('on', { controls: true })])).toEqual(['a']);
  });
});

describe('createColumnFit', () => {
  it('goes back to what fits without measuring again', () => {
    const fit = createColumnFit();
    let taken = 0;
    const width = vi.fn(() => 500 - taken * 100);
    const run = (r: number) => fit.run(r, 3, (n) => (taken = n), width);
    expect(run(320)).toBe(2);
    width.mockClear();
    expect(run(320)).toBe(2);
    expect(width).toHaveBeenCalledTimes(1);
    expect(run(450)).toBe(1);
    expect(run(500)).toBe(0);
  });
});

describe('a DataTable narrower than its columns', () => {
  it('is never wider than its card, whatever the window', async () => {
    room = 2000;
    render(Harness, { rows });
    await waitFor(() => expect(headers()).toHaveLength(7));
    for (const width of [...WIDTHS, ...[...WIDTHS].reverse()]) {
      resize(roomAt(width));
      expect(tablesFit(), `at ${width}`).toBe(true);
      expect(headers()).toContain('Name');
      expect(screen.getAllByRole('button', { name: 'menu' })).toHaveLength(2);
      expect(screen.getAllByRole('button', { name: 'flip' })).toHaveLength(2);
    }
  });

  it('drops the least important first and says it on the second line', async () => {
    room = 2000;
    render(Harness, { rows });
    await waitFor(() => expect(headers()).toContain('Seen'));
    expect(screen.queryByTestId('folded')).toBeNull();
    // Name, checkbox, chevron and menu, then four of the five others.
    resize(224 + 40 * 2 + 56 + 130 * 4);
    expect(headers()).toEqual(['State', 'Name', 'Owner', 'Trend', 'On', 'Actions']);
    expect(folded('seen')).toEqual(['Seen: seen of Alpha', 'Seen: seen of Bravo']);
    resize(224 + 40 * 2 + 56 + 130);
    expect(headers()).toEqual(['Name', 'On', 'Actions']);
    expect(folded('state')).toEqual(['state of Alpha', 'state of Bravo']);
    expect(folded('owner')).toEqual(['Ada']);
    expect(folded('trend')).toEqual([]);
    resize(2000);
    expect(headers()).toHaveLength(7);
  });

  it('measures again when the rows change', async () => {
    room = 700;
    const { rerender } = render(Harness, { rows });
    await waitFor(() => expect(headers()).not.toContain('Seen'));
    room = 2000;
    await rerender({ rows: [rows[0]] });
    await waitFor(() => expect(headers()).toContain('Seen'));
  });
});

describe('text in a row', () => {
  const select = (text: string) => vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => text } as Selection);
  afterEach(() => vi.restoreAllMocks());

  it('is selected by dragging, and the row stays closed', async () => {
    render(Harness, { rows });
    const cell = screen.getByText('seen of Alpha');
    select('seen of');
    await fireEvent.mouseDown(cell, { clientX: 10, clientY: 10 });
    await fireEvent.click(cell, { clientX: 60, clientY: 12, detail: 1 });
    expect(goto).not.toHaveBeenCalled();
    // A plain click opens it, even with something still selected elsewhere.
    await fireEvent.mouseDown(cell, { clientX: 10, clientY: 10 });
    await fireEvent.click(cell, { clientX: 11, clientY: 10, detail: 1 });
    expect(goto).toHaveBeenCalledWith('/items/a');
  });

  it('can be selected on a link too, without following it', async () => {
    render(Harness, { rows });
    const link = screen.getByRole('link', { name: 'Alpha' });
    select('Alp');
    await fireEvent.mouseDown(link, { clientX: 10, clientY: 10 });
    expect(link).toHaveAttribute('draggable', 'false');
    // fireEvent is false when the default action was prevented.
    expect(await fireEvent.click(link, { clientX: 40, clientY: 10, detail: 1 })).toBe(false);
  });

  it('middle and Ctrl click open a new tab, the right button nothing', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    render(Harness, { rows });
    const cell = screen.getByText('seen of Alpha');
    await fireEvent(cell, new MouseEvent('auxclick', { bubbles: true, button: 2 }));
    expect(open).not.toHaveBeenCalled();
    await fireEvent(cell, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    await fireEvent.click(cell, { ctrlKey: true });
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith('/items/a', '_blank', 'noopener');
    expect(goto).not.toHaveBeenCalled();
  });
});
