import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import OperationsTab from './OperationsTab.svelte';
import type { OperationRow } from '$lib/api/traces';

function row(over: Partial<OperationRow> = {}): OperationRow {
  return {
    service: 'api',
    operation: 'GET /a',
    count: 100,
    errorCount: 0,
    errorRate: 0,
    avgMs: 10,
    p50Ms: 8,
    p95Ms: 50,
    p99Ms: 90,
    throughputPerMin: 1.5,
    ...over,
  };
}

const checkout = row({
  service: 'shop',
  operation: 'POST /api/checkout',
  count: 1234,
  errorCount: 88,
  errorRate: 0.071,
  p50Ms: 12,
  p95Ms: 900,
  p99Ms: 1500,
  throughputPerMin: 12.4,
});
const rows = [row({ operation: 'fast', p95Ms: 20 }), checkout, row({ operation: 'mid', p95Ms: 300 })];

function props(over: Record<string, unknown> = {}) {
  return { rows, loading: false, error: null, serviceOrder: ['api', 'shop'], onOpen: () => {}, onRetry: () => {}, ...over };
}

function dataRows(): HTMLElement[] {
  return screen.getAllByRole('row').slice(1);
}

describe('OperationsTab', () => {
  it('renders all eight columns with the fixture values', () => {
    render(OperationsTab, props());
    for (const h of ['Service', 'Operation', 'Requests', 'Throughput', 'Error rate', 'p50', 'p95', 'p99']) {
      expect(screen.getByRole('columnheader', { name: new RegExp(h) })).toBeInTheDocument();
    }
    const r = within(dataRows().find((x) => x.textContent?.includes('POST /api/checkout'))!);
    expect(r.getByText('shop')).toBeInTheDocument();
    expect(r.getByText('1,234')).toBeInTheDocument();
    expect(r.getByText('12/min')).toBeInTheDocument();
    expect(r.getByText('7.1%')).toBeInTheDocument();
    expect(r.getByText('12ms')).toBeInTheDocument();
  });

  it('shows a tiny but non-zero throughput as non-zero and a true zero as zero', () => {
    render(
      OperationsTab,
      props({
        rows: [
          row({ operation: 'rare', throughputPerMin: 26 / 1440 }),
          row({ operation: 'never', throughputPerMin: 0 }),
          row({ operation: 'edge', throughputPerMin: 0.06 }),
        ],
      }),
    );
    expect(within(dataRows().find((x) => x.textContent?.includes('rare'))!).getByText('<0.1/min')).toBeInTheDocument();
    expect(within(dataRows().find((x) => x.textContent?.includes('never'))!).getByText('0/min')).toBeInTheDocument();
    expect(within(dataRows().find((x) => x.textContent?.includes('edge'))!).getByText('0.1/min')).toBeInTheDocument();
  });

  it('uses dense rows', () => {
    render(OperationsTab, props());
    const cell = dataRows()[0].querySelector('td') as HTMLElement;
    expect(cell.className).toContain('py-1');
  });

  it('sorts by p95 descending by default', () => {
    render(OperationsTab, props());
    expect(dataRows().map((x) => x.textContent)).toEqual([
      expect.stringContaining('POST /api/checkout'),
      expect.stringContaining('mid'),
      expect.stringContaining('fast'),
    ]);
  });

  it('clicking a header sorts and clicking again flips direction', async () => {
    render(OperationsTab, props());
    const header = screen.getByRole('columnheader', { name: /Requests/ });
    await fireEvent.click(within(header).getByRole('button'));
    expect(header).toHaveAttribute('aria-sort', 'ascending');
    expect(dataRows()[2].textContent).toContain('POST /api/checkout');
    await fireEvent.click(within(header).getByRole('button'));
    expect(header).toHaveAttribute('aria-sort', 'descending');
    expect(dataRows()[0].textContent).toContain('POST /api/checkout');
  });

  it('a row click calls onOpen with that row', async () => {
    const onOpen = vi.fn();
    render(OperationsTab, props({ onOpen }));
    await fireEvent.click(screen.getByText('1,234'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(checkout);
  });

  it('Enter on a focused row calls onOpen once with that row', async () => {
    const onOpen = vi.fn();
    render(OperationsTab, props({ onOpen }));
    const target = screen.getByRole('button', { name: /POST \/api\/checkout/ });
    target.focus();
    expect(target).toHaveFocus();
    await fireEvent.keyDown(target, { key: 'Enter' });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(checkout);
  });

  it('shows a POST badge for POST /api/checkout and the path as text', () => {
    render(OperationsTab, props());
    const r = within(dataRows().find((x) => x.textContent?.includes('/api/checkout'))!);
    expect(r.getByText('POST')).toBeInTheDocument();
    expect(r.getByText('/api/checkout')).toBeInTheDocument();
  });

  it('renders a non http operation whole, without a badge', () => {
    render(OperationsTab, props({ rows: [row({ operation: 'SELECT users' })] }));
    expect(screen.getByText('SELECT users')).toBeInTheDocument();
  });

  it('renders 200 rows and sorts them by operation name', async () => {
    const many = Array.from({ length: 200 }, (_, i) => row({ operation: `op${String(i).padStart(3, '0')}`, p95Ms: i }));
    render(OperationsTab, props({ rows: many }));
    expect(dataRows()).toHaveLength(200);
    const header = screen.getByRole('columnheader', { name: /Operation/ });
    await fireEvent.click(within(header).getByRole('button'));
    expect(dataRows()[0].textContent).toContain('op000');
    await fireEvent.click(within(header).getByRole('button'));
    expect(dataRows()[0].textContent).toContain('op199');
  });

  it('shows the empty message', () => {
    render(OperationsTab, props({ rows: [] }));
    expect(screen.getByText('No operations in this range')).toBeInTheDocument();
  });

  it('shows skeleton rows while loading', () => {
    render(OperationsTab, props({ loading: true }));
    expect(screen.getAllByTestId('skeleton-row').length).toBeGreaterThan(0);
  });

  it('shows the error with a retry button', async () => {
    const onRetry = vi.fn();
    render(OperationsTab, props({ error: 'boom', onRetry }));
    expect(screen.getByText('boom')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });

  describe('create alert', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const alertProps = (over: Record<string, unknown> = {}): any =>
      props({ onCreateAlert: vi.fn(), alertProjectId: 'p1', ...over });

    it('EP02: every row has the same fixed action cell, and a click seeds the alert without opening the row', async () => {
      const p = alertProps();
      const onOpen = vi.fn();
      render(OperationsTab, { ...p, onOpen });
      const buttons = screen.getAllByRole('button', { name: /^Create alert for / });
      expect(buttons).toHaveLength(rows.length);
      const cells = dataRows().map((r) => r.lastElementChild!.previousElementSibling as HTMLElement);
      expect(new Set(cells.map((c) => c.className)).size).toBe(1);
      expect(cells[0].className).toContain('w-10');
      const before = cells.map((c) => c.className + c.firstElementChild!.className);
      // hovering reveals the button by opacity only: nothing in the markup or the width changes
      await fireEvent.mouseEnter(dataRows()[0]);
      expect(cells.map((c) => c.className + c.firstElementChild!.className)).toEqual(before);
      expect(buttons[0].className).toContain('opacity-0');
      expect(buttons[0].className).toContain('focus-visible:opacity-100');

      await fireEvent.click(screen.getByRole('button', { name: 'Create alert for POST /api/checkout' }));
      expect(p.onCreateAlert).toHaveBeenCalledTimes(1);
      expect(p.onCreateAlert).toHaveBeenCalledWith({
        projectId: 'p1',
        config: {
          measure: 'p95Ms',
          filters: { service: ['shop'], operation: 'POST /api/checkout', kind: ['SERVER', 'CONSUMER'] },
          groupBy: [],
        },
        current: 900,
        notes: [expect.stringMatching(/server and consumer/i)],
      });
      expect(onOpen).not.toHaveBeenCalled();
    });

    it('EP04: the actions are disabled with a reason when no single project is selected', async () => {
      const p = alertProps({ alertProjectId: null });
      render(OperationsTab, p);
      for (const b of screen.getAllByRole('button', { name: /^Create alert for / })) {
        expect(b).toBeDisabled();
        expect(b).toHaveAttribute('title', 'Alerts watch one project at a time');
      }
    });

    it('has no action column when the page does not offer alerts', () => {
      render(OperationsTab, props());
      expect(screen.queryByRole('button', { name: /^Create alert for / })).toBeNull();
      // Eight columns and the chevron.
      expect(dataRows()[0].children).toHaveLength(9);
    });

    it('quotes an operation name that needs escaping as an attribute, not as markup', () => {
      const evil = '<img src=x onerror=alert(1)>';
      const { container } = render(OperationsTab, alertProps({ rows: [row({ operation: evil })] }));
      expect(container.querySelector('img')).toBeNull();
      expect(screen.getByRole('button', { name: `Create alert for ${evil}` })).toBeInTheDocument();
    });

    it('on a phone the row shows a Create alert text action instead of the icon cell', async () => {
      const real = window.matchMedia;
      window.matchMedia = ((query: string) => ({
        matches: query.includes('max-width'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      })) as unknown as typeof window.matchMedia;
      try {
        const p = alertProps({ rows: [checkout] });
        const onOpen = vi.fn();
        render(OperationsTab, { ...p, onOpen });
        expect(screen.queryByRole('button', { name: /^Create alert for / })).toBeNull();
        const action = screen.getByRole('button', { name: 'Create alert' });
        expect(action.className).toContain('max-md:h-11');
        await fireEvent.click(action);
        expect(p.onCreateAlert).toHaveBeenCalledTimes(1);
        expect(p.onCreateAlert.mock.calls[0][0].config.filters.operation).toBe('POST /api/checkout');
        expect(onOpen).not.toHaveBeenCalled();
      } finally {
        window.matchMedia = real;
      }
    });
  });

  it('renders a service name that needs escaping as text', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const { container } = render(OperationsTab, props({ rows: [row({ service: evil })] }));
    expect(screen.getByText(evil)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });
});
