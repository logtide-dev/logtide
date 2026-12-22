import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { tick } from 'svelte';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import { chooseSelectOption } from '$lib/test-utils/select-field';
import TraceTable from './TraceTable.svelte';
import type { TraceRecord } from '$lib/api/traces';

function trace(id: string, over: Partial<TraceRecord> = {}): TraceRecord {
  return {
    trace_id: id,
    service_name: 'api',
    root_service_name: 'api',
    root_operation_name: `GET /${id}`,
    start_time: '2026-10-22T10:00:00.000Z',
    end_time: '2026-10-22T10:00:01.000Z',
    duration_ms: 1000,
    span_count: 1500,
    error: false,
    ...over,
  };
}

function many(n: number): TraceRecord[] {
  return Array.from({ length: n }, (_, i) => trace(`t${i}`, { duration_ms: 10 + i }));
}

function props(over: Record<string, unknown> = {}) {
  return {
    traces: [trace('t1'), trace('t2', { error: true, duration_ms: 500 })],
    projectId: 'p1',
    serviceOrder: ['api', 'db'],
    loading: false,
    total: 2,
    page: 1,
    pageSize: 50,
    sortBy: 'start_time',
    sortOrder: 'desc',
    focusedId: null,
    peekId: null,
    filtersActive: false,
    onSort: vi.fn(),
    onPageChange: vi.fn(),
    onPageSizeChange: vi.fn(),
    onFocus: vi.fn(),
    onPeek: vi.fn(),
    onOpen: vi.fn(),
    onCopyId: vi.fn(),
    onClearFilters: vi.fn(),
    ...over,
  } as any;
}

/** Clicks without letting jsdom attempt a navigation; resolves to whether the component prevented the default. */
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

const rows = () => document.querySelectorAll('[data-trace-row]');

describe('TraceTable', () => {
  it('renders 36px rows with method badge, operation, root service and counts', () => {
    render(TraceTable, props({ traces: [trace('t1', { root_operation_name: 'POST /api/checkout' })] }));
    const row = rows()[0] as HTMLElement;
    expect(row.className).toContain('h-9');
    expect(within(row).getByText('POST')).toBeInTheDocument();
    expect(within(row).getByText('/api/checkout')).toBeInTheDocument();
    expect(within(row).getByText('api')).toBeInTheDocument();
    expect(within(row).getByText('1,500')).toBeInTheDocument();
    expect(within(row).getByText('1s')).toBeInTheDocument();
  });

  it('renders an operation without a method as plain text', () => {
    render(TraceTable, props({ traces: [trace('t1', { root_operation_name: 'job run' })] }));
    expect(screen.getByText('job run')).toBeInTheDocument();
  });

  it('renders every row for 50 traces', () => {
    render(TraceTable, props({ traces: many(50), total: 50 }));
    expect(rows().length).toBe(50);
  });

  it('windows 200 rows and the window follows the scroll', async () => {
    render(TraceTable, props({ traces: many(200), total: 200, pageSize: 200 }));
    expect(rows().length).toBeLessThan(60);
    expect(rows().length).toBeGreaterThan(0);
    const first = rows()[0].getAttribute('data-trace-id');
    expect(first).toBe('t0');
    const scroller = screen.getByTestId('trace-scroller');
    scroller.scrollTop = 32 * 100;
    await fireEvent.scroll(scroller);
    expect(rows().length).toBeLessThan(60);
    expect(rows()[0].getAttribute('data-trace-id')).not.toBe('t0');
    expect(document.querySelector('[data-trace-id="t100"]')).not.toBeNull();
  });

  it('does not window at 100 rows per page', () => {
    render(TraceTable, props({ traces: many(100), total: 100, pageSize: 100 }));
    expect(rows().length).toBe(100);
  });

  it('scales duration bars to the longest trace and uses the destructive token for errors', () => {
    render(TraceTable, props());
    const [ok, err] = Array.from(document.querySelectorAll<HTMLElement>('[data-duration-bar]'));
    expect(ok.style.width).toBe('100%');
    expect(err.style.width).toBe('50%');
    expect(err.className).toContain('bg-destructive');
    expect(ok.className).not.toContain('bg-destructive');
  });

  it('sort buttons call onSort and a new column starts descending', async () => {
    const p = props({ sortBy: 'start_time', sortOrder: 'desc' });
    render(TraceTable, p);
    await fireEvent.click(screen.getByRole('button', { name: /Duration/ }));
    expect(p.onSort).toHaveBeenLastCalledWith('duration', 'desc');
    await fireEvent.click(screen.getByRole('button', { name: /^Time/ }));
    expect(p.onSort).toHaveBeenLastCalledWith('start_time', 'asc');
  });

  it('toggles the direction of the active column', async () => {
    const p = props({ sortBy: 'duration', sortOrder: 'desc' });
    render(TraceTable, p);
    await fireEvent.click(screen.getByRole('button', { name: /Duration/ }));
    expect(p.onSort).toHaveBeenLastCalledWith('duration', 'asc');
  });

  it('aria-sort follows the props', async () => {
    const { rerender } = render(TraceTable, props({ sortBy: 'duration', sortOrder: 'asc' }));
    expect(screen.getByRole('columnheader', { name: /Duration/ })).toHaveAttribute('aria-sort', 'ascending');
    expect(screen.getByRole('columnheader', { name: /^Time/ })).toHaveAttribute('aria-sort', 'none');
    await rerender(props({ sortBy: 'start_time', sortOrder: 'desc' }));
    expect(screen.getByRole('columnheader', { name: /^Time/ })).toHaveAttribute('aria-sort', 'descending');
  });

  it('marks the focused and the peeked row', () => {
    render(TraceTable, props({ focusedId: 't1', peekId: 't2' }));
    expect(document.querySelector('[data-trace-id="t1"]')).toHaveAttribute('data-focused');
    expect(document.querySelector('[data-trace-id="t1"]')).not.toHaveAttribute('data-peeked');
    expect(document.querySelector('[data-trace-id="t2"]')).toHaveAttribute('data-peeked');
  });

  it('root cell links to the detail page; a plain click peeks without navigating', async () => {
    const p = props();
    render(TraceTable, p);
    const link = screen.getByRole('link', { name: /GET \/t1/ });
    expect(link.getAttribute('href')).toBe('/dashboard/traces/t1?project=p1');
    expect(await click(link)).toBe(true);
    expect(p.onPeek).toHaveBeenCalledWith('t1');
    expect(p.onOpen).not.toHaveBeenCalled();
  });

  it('modified clicks keep the browser default', async () => {
    const p = props();
    render(TraceTable, p);
    const link = screen.getByRole('link', { name: /GET \/t1/ });
    expect(await click(link, { ctrlKey: true })).toBe(false);
    expect(await click(link, { metaKey: true })).toBe(false);
    expect(await click(link, { shiftKey: true })).toBe(false);
    expect(await click(link, { button: 1 })).toBe(false);
    expect(p.onPeek).not.toHaveBeenCalled();
  });

  it('clicking elsewhere on a row focuses it and opens the peek', async () => {
    const p = props();
    render(TraceTable, p);
    await fireEvent.click(screen.getAllByText('1,500')[0]);
    expect(p.onFocus).toHaveBeenCalledWith('t1');
    expect(p.onPeek).toHaveBeenCalledTimes(1);
    expect(p.onPeek).toHaveBeenCalledWith('t1');
  });

  it('a click on the root link peeks once, not twice, and a modified click on the row does not peek', async () => {
    const p = props();
    render(TraceTable, p);
    await click(screen.getByRole('link', { name: /GET \/t1/ }));
    expect(p.onPeek).toHaveBeenCalledTimes(1);
    await fireEvent.click(screen.getAllByText('1,500')[0], { ctrlKey: true });
    expect(p.onPeek).toHaveBeenCalledTimes(1);
  });

  it('the root operation takes the free space and the hover actions do not reserve any', () => {
    render(TraceTable, props());
    const link = screen.getByRole('link', { name: /GET \/t1/ });
    expect(link.className).toContain('flex-1');
    const actions = screen.getAllByRole('button', { name: 'Copy trace id' })[0].parentElement as HTMLElement;
    expect(actions.className).toContain('absolute');
    expect(actions.className).not.toContain('ml-auto');
  });

  it('open and copy buttons call their handlers', async () => {
    const p = props();
    render(TraceTable, p);
    await fireEvent.click(screen.getAllByRole('button', { name: 'Open trace in full page' })[0]);
    expect(p.onOpen).toHaveBeenCalledWith('t1');
    await fireEvent.click(screen.getAllByRole('button', { name: 'Copy trace id' })[1]);
    expect(p.onCopyId).toHaveBeenCalledWith('t2');
  });

  it('fresh ids get the slide-in class with a reduced motion opt-out', () => {
    render(TraceTable, props({ freshIds: new Set(['t2']) }));
    const fresh = document.querySelector('[data-trace-id="t2"]') as HTMLElement;
    expect(fresh.className).toContain('slide-in');
    expect(fresh.className).toContain('motion-reduce:animate-none');
    expect((document.querySelector('[data-trace-id="t1"]') as HTMLElement).className).not.toContain('slide-in');
  });

  it('shows skeleton rows while loading and no spinner', () => {
    render(TraceTable, props({ loading: true, traces: [] }));
    expect(document.querySelectorAll('[data-skeleton-row]').length).toBeGreaterThan(0);
    expect(rows().length).toBe(0);
    expect(document.querySelector('.animate-spin')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows the error state with Retry', async () => {
    const p = props({ error: 'boom', onRetry: vi.fn() });
    render(TraceTable, p);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(p.onRetry).toHaveBeenCalled();
  });

  it('shows the filtered empty state with a clear button', async () => {
    const p = props({ traces: [], total: 0, filtersActive: true });
    render(TraceTable, p);
    expect(screen.getByText('No traces match these filters')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(p.onClearFilters).toHaveBeenCalled();
  });

  it('shows the plain empty state without filters', () => {
    render(TraceTable, props({ traces: [], total: 0 }));
    expect(screen.getByText('No traces in this range')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });

  it('dims existing rows while reloading, without a spinner', () => {
    render(TraceTable, props({ loading: true }));
    expect(rows().length).toBe(2);
    expect(document.querySelector('[role="rowgroup"]')!.className).toContain('opacity-60');
    expect(document.querySelector('.animate-spin')).toBeNull();
  });

  it('keeps the empty state outside the table rowgroup', () => {
    render(TraceTable, props({ traces: [], total: 0 }));
    expect(screen.getByText('No traces in this range').closest('[role="rowgroup"]')).toBeNull();
    expect(screen.getByText('No traces in this range').closest('[role="table"]')).toBeNull();
  });

  it('pagination calls onPageChange', async () => {
    const p = props({ total: 120 });
    render(TraceTable, p);
    await fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    expect(p.onPageChange).toHaveBeenCalledWith(2);
  });

  it('page size select calls onPageSizeChange', async () => {
    const p = props({ total: 120 });
    render(TraceTable, p);
    await chooseSelectOption(screen.getByRole('combobox', { name: 'Rows per page' }), '100');
    expect(p.onPageSizeChange).toHaveBeenCalledWith(100);
  });
});

describe('TraceTable on phones', () => {
  const realMatchMedia = window.matchMedia;

  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    window.matchMedia = realMatchMedia;
  });

  it('renders cards and a tap calls onOpen', async () => {
    const p = props();
    render(TraceTable, p);
    expect(screen.queryByRole('table')).toBeNull();
    const list = screen.getByTestId('trace-list');
    const card = within(list).getByRole('link', { name: /GET \/t1/ });
    expect(card.getAttribute('href')).toBe('/dashboard/traces/t1?project=p1');
    await click(card);
    expect(p.onOpen).toHaveBeenCalledWith('t1');
    expect(p.onPeek).not.toHaveBeenCalled();
  });
});

describe('TraceTable scroller observation', () => {
  const realMatchMedia = window.matchMedia;
  const realRO = (globalThis as any).ResizeObserver;

  afterEach(() => {
    window.matchMedia = realMatchMedia;
    (globalThis as any).ResizeObserver = realRO;
  });

  it('observes the scroller when a phone grows to desktop', async () => {
    const observed: Element[] = [];
    (globalThis as any).ResizeObserver = class {
      observe(el: Element) {
        observed.push(el);
      }
      disconnect() {}
    };
    let listener: (() => void) | null = null;
    const list = {
      matches: true,
      media: '',
      addEventListener: (_: string, fn: () => void) => {
        listener = fn;
      },
      removeEventListener: () => {},
    };
    window.matchMedia = (() => list) as unknown as typeof window.matchMedia;
    render(TraceTable, props());
    expect(observed.length).toBe(0);
    list.matches = false;
    listener!();
    await tick();
    await tick();
    expect(observed).toContain(screen.getByTestId('trace-scroller'));
  });
  describe('keyboard focus', () => {
    const tabbable = () => Array.from(rows()).filter((r) => r.getAttribute('tabindex') === '0');

    it('has one tab stop, the first row when nothing is focused', () => {
      render(TraceTable, props({ traces: [trace('t1'), trace('t2'), trace('t3')], total: 3 }));
      expect(tabbable().map((r) => r.getAttribute('data-trace-id'))).toEqual(['t1']);
      expect(Array.from(rows()).filter((r) => r.getAttribute('tabindex') === '-1')).toHaveLength(2);
    });

    it('moves the tab stop to the focused row', () => {
      render(TraceTable, props({ traces: [trace('t1'), trace('t2'), trace('t3')], total: 3, focusedId: 't3' }));
      expect(tabbable().map((r) => r.getAttribute('data-trace-id'))).toEqual(['t3']);
    });

    it('falls back to the first row when the focused id is not on the page', () => {
      render(TraceTable, props({ traces: [trace('t1'), trace('t2')], total: 2, focusedId: 'gone' }));
      expect(tabbable().map((r) => r.getAttribute('data-trace-id'))).toEqual(['t1']);
    });

    it('focusing a row with the keyboard reports it', async () => {
      const onFocus = vi.fn();
      render(TraceTable, props({ traces: [trace('t1'), trace('t2')], total: 2, onFocus }));
      (rows()[1] as HTMLElement).focus();
      expect(onFocus).toHaveBeenCalledWith('t2');
    });

    it('focusing a link inside a row does not report the row', () => {
      const onFocus = vi.fn();
      render(TraceTable, props({ traces: [trace('t1')], total: 1, onFocus }));
      (rows()[0].querySelector('a') as HTMLElement).focus();
      expect(onFocus).not.toHaveBeenCalled();
    });
  });
});

describe('TraceTable selection', () => {
  const boxes = () => Array.from(document.querySelectorAll<HTMLElement>('[data-select-box]'));
  const selectable = (over: Record<string, unknown> = {}) =>
    props({ selectedIds: new Set<string>(), onToggleSelect: vi.fn(), ...over });

  it('has no selection column unless the page asks for one', () => {
    render(TraceTable, props());
    expect(boxes()).toHaveLength(0);
    expect(document.querySelector('[data-select-cell]')).toBeNull();
  });

  it('gives each row a labelled checkbox that is hidden until hover, focus or a selection', () => {
    render(TraceTable, selectable());
    expect(boxes()).toHaveLength(2);
    expect(boxes()[0]).toHaveAccessibleName('Select trace GET /t1');
    expect(boxes()[0]).toHaveAttribute('role', 'checkbox');
    const cell = boxes()[0].closest('[data-select-cell]') as HTMLElement;
    expect(cell.className).toContain('opacity-0');
    expect(cell.className).toContain('group-hover:opacity-100');
    expect(cell.className).toContain('group-focus-within:opacity-100');
    expect(cell.className).toContain('group-data-[focused]:opacity-100');
  });

  it('shows every checkbox once anything is selected', () => {
    render(TraceTable, selectable({ selectedIds: new Set(['t2']) }));
    for (const box of boxes()) {
      expect((box.closest('[data-select-cell]') as HTMLElement).className).toContain('opacity-100');
      expect((box.closest('[data-select-cell]') as HTMLElement).className).not.toContain('opacity-0');
    }
    expect(boxes().map((b) => b.getAttribute('aria-checked'))).toEqual(['false', 'true']);
  });

  it('keeps the row layout whether or not anything is selected', () => {
    const { unmount } = render(TraceTable, selectable());
    const grid = (document.querySelector('[data-trace-row]') as HTMLElement).className.match(/grid-cols-\[[^\]]+\]/)![0];
    const header = (document.querySelector('[role="row"]') as HTMLElement).className.match(/grid-cols-\[[^\]]+\]/)![0];
    expect(header).toBe(grid);
    unmount();
    render(TraceTable, selectable({ selectedIds: new Set(['t1', 't2']) }));
    expect((document.querySelector('[data-trace-row]') as HTMLElement).className).toContain(grid);
  });

  it('toggles from the checkbox without peeking or focusing the row', async () => {
    const p = selectable();
    render(TraceTable, p);
    await fireEvent.click(boxes()[1]);
    expect(p.onToggleSelect).toHaveBeenCalledWith('t2');
    expect(p.onPeek).not.toHaveBeenCalled();
    expect(p.onFocus).not.toHaveBeenCalled();
  });

  it('still peeks on a plain click of the row', async () => {
    const p = selectable();
    render(TraceTable, p);
    await fireEvent.click(document.querySelector('[data-trace-id="t1"]')!);
    expect(p.onPeek).toHaveBeenCalledWith('t1');
    expect(p.onToggleSelect).not.toHaveBeenCalled();
  });

  it('keeps the checkboxes out of the tab order, the row is the one tab stop', () => {
    render(TraceTable, selectable());
    for (const box of boxes()) expect(box).toHaveAttribute('tabindex', '-1');
  });

  it('works with windowed rows: only the rendered rows carry boxes, selected ones are checked', async () => {
    render(TraceTable, selectable({ traces: many(200), total: 200, pageSize: 200, selectedIds: new Set(['t0', 't199']) }));
    expect(boxes().length).toBeGreaterThan(0);
    expect(boxes().length).toBeLessThan(200);
    const first = boxes().find((b) => b.closest('[data-trace-row]')?.getAttribute('data-trace-id') === 't0')!;
    expect(first.getAttribute('aria-checked')).toBe('true');
    expect(boxes().some((b) => b.closest('[data-trace-row]')?.getAttribute('data-trace-id') === 't199')).toBe(false);
  });
});

describe('TraceTable links over several projects', () => {
  it('each row links under its own project, not the scope fallback', () => {
    render(TraceTable, props({
      traces: [trace('t1', { project_id: 'p2' }), trace('t2', { project_id: 'p3' })],
      projectId: undefined,
    }));
    expect(screen.getByRole('link', { name: /GET \/t1/ }).getAttribute('href')).toBe('/dashboard/traces/t1?project=p2');
    expect(screen.getByRole('link', { name: /GET \/t2/ }).getAttribute('href')).toBe('/dashboard/traces/t2?project=p3');
  });

  it('a row without a project takes the fallback', () => {
    render(TraceTable, props());
    expect(screen.getByRole('link', { name: /GET \/t1/ }).getAttribute('href')).toBe('/dashboard/traces/t1?project=p1');
  });
});

describe('TraceTable with one trace id in two projects', () => {
  it('lists both rows', () => {
    render(TraceTable, props({ traces: [trace('t1', { project_id: 'p1' }), trace('t1', { project_id: 'p2' })] }));
    expect(rows()).toHaveLength(2);
  });
});
