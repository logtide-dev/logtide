import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';

const { goto } = vi.hoisted(() => ({ goto: vi.fn() }));
vi.mock('$app/navigation', () => ({ goto }));

import Harness from './ListPanel.harness.svelte';

const rows = [
  { id: 'a', name: 'Alpha' },
  { id: 'b', name: 'Bravo' },
];

const rowLinks = () => [...document.querySelectorAll<HTMLAnchorElement>('a[data-row-link]')];

beforeEach(() => goto.mockClear());

describe('ListPanel', () => {
  it('shows the count, the note, the controls and the footer in one named card', () => {
    render(Harness, { rows, total: 1234 });
    const card = within(screen.getByRole('region', { name: 'Results' }));
    expect(card.getByTestId('list-count')).toHaveTextContent('1,234 items');
    expect(card.getByText('Last 24 hours')).toBeInTheDocument();
    expect(card.getByRole('button', { name: 'Columns' })).toBeInTheDocument();
    expect(card.getByText('Page 1')).toBeInTheDocument();
  });

  it('counts one, and gives no number it does not have', async () => {
    const { rerender } = render(Harness, { rows, total: 1 });
    expect(screen.getByTestId('list-count')).toHaveTextContent('1 item');
    await rerender({ rows, total: null });
    expect(screen.getByTestId('list-count')).toHaveTextContent('Items');
    await rerender({ rows: [], total: 0, loading: true });
    expect(screen.getByTestId('list-count')).toHaveTextContent('Loading items');
  });

  it('keeps the skeleton and the key hints inside the padded body', () => {
    render(Harness, { rows: [], loading: true });
    const card = screen.getByRole('region', { name: 'Results' });
    expect(within(card).getAllByTestId('skeleton-row')).toHaveLength(5);
    expect(within(card).getByTestId('list-keys').parentElement).toHaveClass('p-3');
  });

  it('gives its table the shaded header without being asked', () => {
    render(Harness, { rows });
    expect(document.querySelector('thead')).toHaveClass('bg-muted');
  });
});

describe('rows that open a page', () => {
  it('are links all over, except in the cells with controls', () => {
    render(Harness, { rows: [rows[0]] });
    // Name, note and the chevron: not the checkbox, not the actions.
    expect(rowLinks().map((a) => a.getAttribute('href'))).toEqual(['/items/a', '/items/a', '/items/a']);
    const row = screen.getAllByRole('row')[1];
    expect(within(row).getByRole('button', { name: 'Delete Alpha' }).closest('td')!.querySelector('[data-row-link]')).toBeNull();
    expect(within(row).getByRole('checkbox').closest('td')!.querySelector('[data-row-link]')).toBeNull();
  });

  it('have one link for the keyboard and screen readers', () => {
    render(Harness, { rows: [rows[0]] });
    expect(screen.getAllByRole('link')).toHaveLength(1);
    for (const a of rowLinks()) {
      expect(a).toHaveAttribute('tabindex', '-1');
      expect(a).toHaveAttribute('aria-hidden', 'true');
    }
    expect(screen.getAllByRole('columnheader')).toHaveLength(4);
  });

  it('leave the click on the link to the browser, and tell the page', async () => {
    const onRowOpen = vi.fn();
    render(Harness, { rows, onRowOpen });
    const [link] = rowLinks();
    link.addEventListener('click', (e) => e.preventDefault());
    await fireEvent.click(link);
    expect(onRowOpen).toHaveBeenCalledTimes(1);
    expect(goto).not.toHaveBeenCalled();
  });

  it('open with Enter on the focused row, and not from a click beside a control', async () => {
    render(Harness, { rows });
    const row = screen.getAllByRole('row')[1];
    await fireEvent.click(within(row).getByRole('checkbox').closest('td')!);
    await fireEvent.click(within(row).getByRole('button').closest('td')!);
    expect(goto).not.toHaveBeenCalled();
    // What the keyboard list does on Enter.
    row.click();
    expect(goto).toHaveBeenCalledWith('/items/a');
  });

  it('stay closed one by one when they have no page', async () => {
    render(Harness, { rows: [{ id: 'gone', name: 'Deleted' }, rows[0]] });
    const [, gone, open] = screen.getAllByRole('row');
    expect(gone.querySelector('[data-row-link]')).toBeNull();
    expect(gone).not.toHaveAttribute('data-list-open');
    expect(open).toHaveAttribute('data-list-open');
    gone.click();
    expect(goto).not.toHaveBeenCalled();
  });

  it('have no link and no chevron when nothing opens', () => {
    render(Harness, { rows, links: false });
    expect(rowLinks()).toHaveLength(0);
    expect(document.querySelectorAll('thead th')).toHaveLength(4);
  });
});

describe('rows that open a page, on phones', () => {
  const real = window.matchMedia;
  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });
  afterEach(() => {
    window.matchMedia = real;
  });

  it('keep the cards, each one a link', () => {
    render(Harness, { rows, withMobileRow: true });
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(rowLinks()).toHaveLength(2);
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });
});
