import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import { toastStore } from '$lib/stores/toast';
import AnalyzeTable from './AnalyzeTable.svelte';
import type { SpanAggregateGroup } from '$lib/api/traces';

function g(values: Array<string | null>, count: number, extra: Partial<SpanAggregateGroup> = {}): SpanAggregateGroup {
  return {
    values,
    count,
    errorCount: Math.round(count / 10),
    errorRate: 0.0714,
    avgMs: 12.4,
    p50Ms: 8,
    p95Ms: 1500,
    p99Ms: 2400,
    sumMs: count * 12,
    ...extra,
  };
}

function props(over: Record<string, unknown> = {}) {
  const groups = (over.groups as SpanAggregateGroup[]) ?? [g(['checkout'], 1240), g(['cart'], 310), g(['auth'], 40)];
  return {
    groups,
    totalGroups: groups.length,
    percentiles: 'exact',
    measure: 'count',
    dims: [{ field: 'service' }],
    loading: false,
    error: null,
    serviceOrder: ['auth', 'cart', 'checkout'],
    onRetry: vi.fn(),
    onFilter: vi.fn(),
    onExclude: vi.fn(),
    onViewSpans: vi.fn(),
    ...over,
  };
}

const dataRows = () => screen.getAllByRole('row').slice(1);

describe('AnalyzeTable measure bar', () => {
  it('keeps the bar at the left edge of the cell and the number at the right edge', () => {
    render(AnalyzeTable, props({ groups: [g(['a'], 5), g(['b'], 1_234_567)] }) as never);
    const cells = document.querySelectorAll<HTMLElement>('[data-measure-cell]');
    const withBar = [...cells].filter((c) => c.querySelector('[data-testid="measure-bar"]'));
    expect(withBar).toHaveLength(2);
    for (const cell of withBar) {
      expect(cell.className).toContain('flex');
      expect(cell.firstElementChild!.querySelector('[data-testid="measure-bar"]')).not.toBeNull();
      expect(cell.lastElementChild!.className).toContain('ml-auto');
    }
  });
});

describe('AnalyzeTable', () => {
  it('renders one row per group with every measure, en-US', () => {
    render(AnalyzeTable, props() as never);
    const rows = dataRows();
    expect(rows).toHaveLength(3);
    const first = rows[0];
    expect(within(first).getByText('checkout')).toBeInTheDocument();
    expect(first).toHaveTextContent('1,240');
    expect(first).toHaveTextContent('7.1%');
    expect(first).toHaveTextContent('12ms');
    expect(first).toHaveTextContent('1.5s');
    expect(first).toHaveTextContent('2.4s');
  });

  it('draws a bar scaled to the chosen measure', () => {
    render(AnalyzeTable, props() as never);
    const bars = screen.getAllByTestId('measure-bar');
    expect(bars).toHaveLength(3);
    expect(bars[0].style.width).toBe('100%');
    expect(parseFloat(bars[1].style.width)).toBeCloseTo((310 / 1240) * 100, 0);
  });

  it('a small non-zero bar is never zero wide', () => {
    render(AnalyzeTable, props({ groups: [g(['a'], 100000), g(['b'], 1)] }) as never);
    const bars = screen.getAllByTestId('measure-bar');
    expect(parseFloat(bars[1].style.width)).toBeGreaterThan(0);
  });

  it('header click sorts client side and flips the direction', async () => {
    render(AnalyzeTable, props() as never);
    const countHeader = screen.getByRole('button', { name: /^Count/ });
    await fireEvent.click(countHeader);
    expect(dataRows()[0]).toHaveTextContent('auth');
    await fireEvent.click(screen.getByRole('button', { name: /^Count/ }));
    expect(dataRows()[0]).toHaveTextContent('checkout');
  });

  it('row actions call back with the group', async () => {
    const p = props({ dims: [{ attribute: 'http.route' }], groups: [g(['/users'], 5), g(['/cart'], 3)] });
    render(AnalyzeTable, p as never);
    await fireEvent.click(screen.getAllByRole('button', { name: /^Filter to/ })[0]);
    expect(p.onFilter).toHaveBeenCalledWith(p.groups[0]);
    await fireEvent.click(screen.getAllByRole('button', { name: /^Exclude/ })[0]);
    expect(p.onExclude).toHaveBeenCalledWith(p.groups[0]);
    await fireEvent.click(screen.getAllByRole('button', { name: /^View spans/ })[1]);
    expect(p.onViewSpans).toHaveBeenCalledWith(p.groups[1]);
  });

  it('the whole row opens the span list, not only the button', async () => {
    const p = props();
    render(AnalyzeTable, p as never);
    await fireEvent.click(within(dataRows()[1]).getByText('cart'));
    expect(p.onViewSpans).toHaveBeenCalledWith(p.groups[1]);
  });

  it('Exclude is disabled with a reason for built-in dimensions', async () => {
    const p = props();
    render(AnalyzeTable, p as never);
    const buttons = screen.getAllByRole('button', { name: /^Exclude/ });
    expect(buttons).toHaveLength(3);
    for (const b of buttons) {
      expect(b).toHaveAttribute('aria-disabled', 'true');
      expect(b.getAttribute('title')).toMatch(/only be filtered/);
    }
    await fireEvent.click(buttons[0]);
    expect(p.onExclude).not.toHaveBeenCalled();
    expect(screen.getAllByRole('button', { name: /^Filter to/ })).toHaveLength(3);
  });

  it('I6 I7: actions the filters cannot express exactly are disabled with a reason, and never called', async () => {
    const p = props({
      dims: [{ attribute: 'host' }],
      groups: [g(['h1'], 5)],
    });
    render(AnalyzeTable, p as never);
    for (const name of [/^Filter to/, /^Exclude/, /^View spans/]) {
      const b = screen.getByRole('button', { name });
      expect(b).toHaveAttribute('aria-disabled', 'true');
      expect(b.getAttribute('title')).toMatch(/host/);
    }
    await fireEvent.click(within(dataRows()[0]).getByText('h1'));
    expect(p.onViewSpans).not.toHaveBeenCalled();
  });

  it('a blocked action stays focusable and says why when used, also from the row', async () => {
    const info = vi.spyOn(toastStore, 'info').mockImplementation(() => '' as never);
    const p = props({ dims: [{ attribute: 'host' }], groups: [g(['h1'], 5)] });
    render(AnalyzeTable, p as never);
    const b = screen.getByRole('button', { name: /^Filter to/ });
    b.focus();
    expect(b).toHaveFocus();
    await fireEvent.click(b);
    expect(info).toHaveBeenLastCalledWith(expect.stringMatching(/host/));
    info.mockClear();
    await fireEvent.click(within(dataRows()[0]).getByText('h1'));
    expect(info).toHaveBeenCalledTimes(1);
    expect(p.onFilter).not.toHaveBeenCalled();
    expect(p.onViewSpans).not.toHaveBeenCalled();
    info.mockRestore();
  });

  it('I7: an empty service group cannot be filtered or opened', () => {
    render(AnalyzeTable, props({ groups: [g([''], 5)] }) as never);
    expect(screen.getByRole('button', { name: /^Filter to/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: /^View spans/ })).toHaveAttribute('aria-disabled', 'true');
  });

  it('I6: excluding a two attribute group is disabled', () => {
    render(AnalyzeTable, props({ dims: [{ attribute: 'a.b' }, { attribute: 'c.d' }], groups: [g(['1', '2'], 5)] }) as never);
    expect(screen.getByRole('button', { name: /^Exclude/ })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: /^Filter to/ })).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('Exclude of the null group is disabled, and the group renders as (not set) with an explanation', () => {
    render(AnalyzeTable, props({ dims: [{ attribute: 'http.route' }], groups: [g(['/users'], 5), g([null], 3)] }) as never);
    // Excluding the group that lacks the attribute is not offered (the exists clause would also match object values).
    expect(screen.getAllByRole('button', { name: /^Exclude/ })[1]).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getAllByRole('button', { name: /^Exclude/ })[0]).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('(not set)')).toBeInTheDocument();
    expect(screen.getByText('(not set)').getAttribute('title')).toMatch(/object|array/);
  });

  it('an empty string value is distinct from the null group', () => {
    render(AnalyzeTable, props({ dims: [{ attribute: 'k' }], groups: [g([''], 5), g([null], 3)] }) as never);
    expect(screen.getByText('(empty)')).toBeInTheDocument();
    expect(screen.getByText('(not set)')).toBeInTheDocument();
  });

  it('approximate percentiles carry the hint on p50, p95 and p99 only', () => {
    render(AnalyzeTable, props({ percentiles: 'approximate' }) as never);
    for (const name of ['p50', 'p95', 'p99']) {
      expect(screen.getByRole('columnheader', { name: new RegExp(`${name}.*approximate`) })).toBeInTheDocument();
    }
    expect(screen.queryByRole('columnheader', { name: /Avg.*approximate/ })).toBeNull();
  });

  it('exact percentiles carry no hint', () => {
    render(AnalyzeTable, props() as never);
    expect(screen.queryByText(/approximate/)).toBeNull();
  });

  it('says how many groups are shown', () => {
    const many = Array.from({ length: 20 }, (_, i) => g([`s${i}`], 100 - i));
    const { unmount } = render(AnalyzeTable, props({ groups: many, totalGroups: 37 }) as never);
    expect(screen.getByText('Showing 20 of 37 groups')).toBeInTheDocument();
    unmount();
    const hundred = Array.from({ length: 100 }, (_, i) => g([`s${i}`], 1000 - i));
    render(AnalyzeTable, props({ groups: hundred, totalGroups: 10000 }) as never);
    expect(screen.getByText('Showing the top 100 of at least 10,000 groups')).toBeInTheDocument();
    expect(dataRows()).toHaveLength(100);
  });

  it('shows no count line when every group is shown', () => {
    render(AnalyzeTable, props() as never);
    expect(screen.queryByText(/Showing/)).toBeNull();
  });

  it('shows skeleton rows while loading', () => {
    render(AnalyzeTable, props({ loading: true, groups: [] }) as never);
    expect(screen.getAllByTestId('skeleton-row').length).toBeGreaterThan(0);
  });

  it('shows the empty state', () => {
    render(AnalyzeTable, props({ groups: [], totalGroups: 0 }) as never);
    expect(screen.getByText('No spans match')).toBeInTheDocument();
  });

  it('shows an error with retry and a timeout heading', async () => {
    const p = props({ error: 'Nope' });
    const { unmount } = render(AnalyzeTable, p as never);
    expect(screen.getByRole('alert')).toHaveTextContent('Nope');
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(p.onRetry).toHaveBeenCalled();
    unmount();
    render(AnalyzeTable, props({ error: 'Too slow', timedOut: true }) as never);
    expect(screen.getByText('The query timed out')).toBeInTheDocument();
  });

  it('numeric cells are right aligned with tabular numerals', () => {
    render(AnalyzeTable, props() as never);
    const cell = within(dataRows()[0]).getByText('1,240').closest('td')!;
    expect(cell.className).toContain('text-right');
    expect(cell.className).toContain('tabular-nums');
  });

  it('renders two dimension columns', () => {
    render(AnalyzeTable, props({ dims: [{ field: 'service' }, { attribute: 'http.route' }], groups: [g(['api', '/x'], 4)] }) as never);
    expect(screen.getByRole('columnheader', { name: /Service/ })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: /http\.route/ })).toBeInTheDocument();
    expect(dataRows()[0]).toHaveTextContent('/x');
  });

  describe('on a phone', () => {
    const realMatchMedia = window.matchMedia;
    afterEach(() => {
      window.matchMedia = realMatchMedia;
    });

    it('shows the service colour dot on each card, like the table', () => {
      window.matchMedia = ((query: string) => ({
        matches: query.includes('max-width'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia;
      render(AnalyzeTable, props() as never);
      expect(screen.getAllByTestId('service-dot')).toHaveLength(3);
      render(AnalyzeTable, props({ dims: [{ field: 'operation' }] }) as never);
      expect(screen.getAllByTestId('service-dot')).toHaveLength(3);
    });

    it('renders cards with the same actions', async () => {
      window.matchMedia = ((query: string) => ({
        matches: query.includes('max-width'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia;
      const p = props();
      render(AnalyzeTable, p as never);
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.getAllByRole('button', { name: 'View spans' })).toHaveLength(3);
      await fireEvent.click(screen.getAllByRole('button', { name: 'Filter to this' })[0]);
      expect(p.onFilter).toHaveBeenCalledWith(p.groups[0]);
    });
  });
});
