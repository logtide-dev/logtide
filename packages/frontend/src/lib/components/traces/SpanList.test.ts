import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/svelte';
import SpanList from './SpanList.svelte';
import type { SpanListItem } from '$lib/api/traces';

function span(id: string, over: Partial<SpanListItem> = {}): SpanListItem {
  return {
    span_id: id,
    trace_id: `trace-${id}`,
    parent_span_id: null,
    service_name: 'api',
    operation_name: `GET /${id}`,
    start_time: '2026-10-22T10:00:00.000Z',
    end_time: '2026-10-22T10:00:01.000Z',
    duration_ms: 1000,
    kind: 'SERVER',
    status_code: 'OK',
    status_message: null,
    attributes: null,
    resource_attributes: null,
    scope_name: null,
    scope_version: null,
    ...over,
  };
}

function props(over: Record<string, unknown> = {}) {
  return {
    spans: [span('a', { duration_ms: 1234 }), span('b', { status_code: 'ERROR', duration_ms: 617 })],
    total: 2,
    page: 1,
    pageSize: 50,
    loading: false,
    error: null,
    serviceOrder: ['api', 'db'],
    focusedId: null,
    projectId: 'p1',
    onPageChange: vi.fn(),
    onOpen: vi.fn(),
    onRetry: vi.fn(),
    ...over,
  } as any;
}

const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-span-row]'));
const bars = () => Array.from(document.querySelectorAll<HTMLElement>('[data-duration-bar]'));

async function click(el: HTMLElement, init: MouseEventInit = {}): Promise<boolean> {
  let prevented = false;
  const spy = (e: Event) => {
    prevented = e.defaultPrevented;
    e.preventDefault();
  };
  document.addEventListener('click', spy);
  await fireEvent.click(el, init);
  document.removeEventListener('click', spy);
  return prevented;
}

describe('SpanList', () => {
  it('renders the fields of each span with en-US numbers', () => {
    render(SpanList, props({ spans: [span('a', { duration_ms: 1234, operation_name: 'POST /checkout' })], total: 9876 }));
    const row = rows()[0];
    expect(row.classList.contains('h-9')).toBe(true);
    expect(within(row).getByText('POST /checkout')).toBeInTheDocument();
    expect(within(row).getByText('api')).toBeInTheDocument();
    expect(within(row).getByText('1.23s')).toBeInTheDocument();
    expect(within(row).getByText('OK')).toBeInTheDocument();
    expect(row.querySelector('time')).not.toBeNull();
    expect(screen.getByText(/9,876/)).toBeInTheDocument();
  });

  it('right aligns and tabulates the duration column', () => {
    render(SpanList, props());
    const cell = rows()[0].querySelector('[data-duration-cell]') as HTMLElement;
    expect(cell.className).toContain('tabular-nums');
    expect(cell.className).toContain('justify-end');
  });

  it('scales bars to the page maximum and keeps small values visible', () => {
    render(
      SpanList,
      props({ spans: [span('a', { duration_ms: 1000 }), span('b', { duration_ms: 500 }), span('c', { duration_ms: 0.4 })], total: 3 }),
    );
    const widths = bars().map((b) => b.style.width);
    expect(widths[0]).toBe('100%');
    expect(widths[1]).toBe('50%');
    expect(parseFloat(widths[2])).toBeGreaterThanOrEqual(2);
    expect(rows()[2].textContent).toContain('0.4ms');
  });

  it('colours error spans with the destructive token', () => {
    render(SpanList, props());
    expect(bars()[0].className).not.toContain('bg-destructive');
    expect(bars()[1].className).toContain('bg-destructive');
    expect(within(rows()[1]).getByText('Error')).toBeInTheDocument();
  });

  it('a plain click on the row calls onOpen with the span', async () => {
    const p = props();
    render(SpanList, p);
    await click(rows()[0].querySelector('[data-duration-cell]') as HTMLElement);
    expect(p.onOpen).toHaveBeenCalledTimes(1);
    expect(p.onOpen).toHaveBeenCalledWith(p.spans[0]);
  });

  it('a plain click on the link opens the peek and prevents the navigation', async () => {
    const p = props();
    render(SpanList, p);
    const link = rows()[0].querySelector('a') as HTMLElement;
    expect(link.getAttribute('href')).toBe('/dashboard/traces/trace-a?project=p1&span=a');
    const prevented = await click(link);
    expect(prevented).toBe(true);
    expect(p.onOpen).toHaveBeenCalledTimes(1);
  });

  it.each([{ ctrlKey: true }, { metaKey: true }, { button: 1 }])('%o on the link leaves the full page navigation alone', async (init) => {
    const p = props();
    render(SpanList, p);
    const prevented = await click(rows()[0].querySelector('a') as HTMLElement, init);
    expect(prevented).toBe(false);
    expect(p.onOpen).not.toHaveBeenCalled();
  });

  it('Enter on the row calls onOpen, Enter on the link stays native', async () => {
    const p = props();
    render(SpanList, p);
    await fireEvent.keyDown(rows()[1], { key: 'Enter' });
    expect(p.onOpen).toHaveBeenCalledWith(p.spans[1]);
    p.onOpen.mockClear();
    await fireEvent.keyDown(rows()[1].querySelector('a') as HTMLElement, { key: 'Enter' });
    expect(p.onOpen).not.toHaveBeenCalled();
  });

  it('has one tab stop and moves it with arrows and j or k', async () => {
    render(SpanList, props({ spans: [span('a'), span('b'), span('c')], total: 3 }));
    const stops = () => rows().filter((r) => r.getAttribute('tabindex') === '0').map((r) => r.dataset.spanId);
    expect(stops()).toEqual(['a']);
    rows()[0].focus();
    await fireEvent.keyDown(rows()[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rows()[1]);
    expect(stops()).toEqual(['b']);
    await fireEvent.keyDown(rows()[1], { key: 'j' });
    expect(document.activeElement).toBe(rows()[2]);
    await fireEvent.keyDown(rows()[2], { key: 'j' });
    expect(document.activeElement).toBe(rows()[2]);
    await fireEvent.keyDown(rows()[2], { key: 'k' });
    expect(document.activeElement).toBe(rows()[1]);
    await fireEvent.keyDown(rows()[1], { key: 'ArrowUp' });
    expect(document.activeElement).toBe(rows()[0]);
  });

  it('puts the tab stop on focusedId and reports focus', () => {
    const onFocus = vi.fn();
    render(SpanList, props({ spans: [span('a'), span('b')], total: 2, focusedId: 'b', onFocus }));
    expect(rows().filter((r) => r.getAttribute('tabindex') === '0').map((r) => r.dataset.spanId)).toEqual(['b']);
    rows()[0].focus();
    expect(onFocus).toHaveBeenCalledWith('a');
  });

  it('keys j and k typed in a control of the row are not hijacked', async () => {
    render(SpanList, props({ spans: [span('a'), span('b')], total: 2 }));
    rows()[0].focus();
    await fireEvent.keyDown(rows()[0].querySelector('a') as HTMLElement, { key: 'j' });
    expect(document.activeElement).toBe(rows()[0]);
  });

  it('page change calls onPageChange', async () => {
    const p = props({ total: 500, page: 2 });
    render(SpanList, p);
    await fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(p.onPageChange).toHaveBeenCalledWith(3);
  });

  it('stops at page 200 and says so above 10,000 spans', async () => {
    const p = props({ total: 54321, page: 200 });
    render(SpanList, p);
    expect(screen.getByText('Showing the first 10,000 spans')).toBeInTheDocument();
    expect(screen.getByText(/Page 200 of 200/)).toBeInTheDocument();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows no note at or below 10,000 spans', () => {
    render(SpanList, props({ total: 10000, page: 1 }));
    expect(screen.queryByText('Showing the first 10,000 spans')).toBeNull();
  });

  it('shows the empty state', () => {
    render(SpanList, props({ spans: [], total: 0 }));
    expect(screen.getByText('No spans match these filters')).toBeInTheDocument();
    expect(rows()).toHaveLength(0);
  });

  it('shows a skeleton while loading with nothing to show', () => {
    render(SpanList, props({ spans: [], total: 0, loading: true }));
    expect(document.querySelectorAll('[data-skeleton-row]').length).toBeGreaterThan(0);
    expect(screen.queryByText('No spans match these filters')).toBeNull();
  });

  it('keeps the rows, dimmed, while a page reloads', () => {
    render(SpanList, props({ loading: true }));
    expect(rows()).toHaveLength(2);
    expect(document.querySelector('[role="rowgroup"]')?.className).toContain('opacity-60');
  });

  it('shows the error with a retry', async () => {
    const p = props({ spans: [], total: 0, error: 'Boom' });
    render(SpanList, p);
    expect(screen.getByText('Boom')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(p.onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows the timeout heading when the query timed out', () => {
    render(SpanList, props({ spans: [], total: 0, error: 'Narrow the range', timedOut: true }));
    expect(screen.getByText('The query timed out')).toBeInTheDocument();
  });

  it('renders HTML-looking operation names as text', () => {
    render(SpanList, props({ spans: [span('a', { operation_name: '<img src=x onerror=alert(1)>' })], total: 1 }));
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
  });

  it('windows a long list', () => {
    const many = Array.from({ length: 400 }, (_, i) => span(`s${i}`));
    render(SpanList, props({ spans: many, total: 400 }));
    expect(rows().length).toBeLessThan(100);
    expect(rows().length).toBeGreaterThan(0);
  });
});

describe('SpanList on phones', () => {
  const realMatchMedia = window.matchMedia;
  afterEach(() => {
    window.matchMedia = realMatchMedia;
  });
  function phone() {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  }

  it('renders cards that link to the full page and never open the sheet', async () => {
    phone();
    const p = props();
    render(SpanList, p);
    expect(rows()).toHaveLength(0);
    const list = screen.getByTestId('span-list');
    const card = within(list).getByRole('link', { name: /GET \/a/ });
    expect(card.getAttribute('href')).toBe('/dashboard/traces/trace-a?project=p1&span=a');
    const prevented = await click(card);
    expect(prevented).toBe(false);
    expect(p.onOpen).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('1.23s')).toBeInTheDocument());
  });
});

describe('SpanList sort (M11)', () => {
  it('turns Start and Duration into sort buttons that show the active sort', async () => {
    const p = props({ sortBy: 'duration', sortOrder: 'desc', onSort: vi.fn() });
    render(SpanList, p);
    expect(screen.getByRole('columnheader', { name: /Duration/ })).toHaveAttribute('aria-sort', 'descending');
    expect(screen.getByRole('columnheader', { name: /Start/ })).toHaveAttribute('aria-sort', 'none');
    await fireEvent.click(screen.getByRole('button', { name: /^Duration/ }));
    expect(p.onSort).toHaveBeenCalledWith('duration', 'asc');
    await fireEvent.click(screen.getByRole('button', { name: /^Start/ }));
    expect(p.onSort).toHaveBeenCalledWith('start_time', 'desc');
  });

  it('keeps plain headers without onSort', () => {
    render(SpanList, props());
    expect(screen.queryByRole('button', { name: /^Duration/ })).toBeNull();
  });
});

describe('SpanList links over several projects', () => {
  it('a span links under its own project', () => {
    render(SpanList, props({ spans: [span('a', { project_id: 'p2' })], total: 1, projectId: undefined }));
    expect(screen.getAllByRole('link')[0].getAttribute('href')).toBe('/dashboard/traces/trace-a?project=p2&span=a');
  });
});
