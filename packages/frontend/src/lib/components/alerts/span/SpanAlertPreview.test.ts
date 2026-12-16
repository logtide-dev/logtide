import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/svelte';
import type { SpanAlertPreview as Preview } from '$lib/api/alerts';

const h = vi.hoisted(() => ({
  chart: { setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn(), clear: vi.fn() },
  init: vi.fn(),
}));
vi.mock('echarts', () => ({ init: h.init }));

import SpanAlertPreview from './SpanAlertPreview.svelte';

const t0 = Date.parse('2026-12-15T10:00:00.000Z');
function preview(over: Partial<Preview> = {}): Preview {
  return {
    from: new Date(t0).toISOString(),
    to: new Date(t0 + 24 * 3600_000).toISOString(),
    bucketSeconds: 300,
    threshold: 500,
    estimated: false,
    groupsCapped: false,
    wouldFire: 3,
    groups: [{ values: ['api'], points: [{ time: new Date(t0).toISOString(), value: 700, stored: 30 }] }],
    ...over,
  };
}

const base = { preview: null as Preview | null, loading: false, error: null as string | null, unit: 'ms' };

beforeEach(() => {
  h.init.mockReset();
  h.init.mockReturnValue(h.chart);
  h.chart.setOption.mockClear();
  h.chart.dispose.mockClear();
});
afterEach(cleanup);

describe('SpanAlertPreview', () => {
  it('PO03: says how many times the rule would have fired', () => {
    for (const [n, text] of [
      [0, 'Would have fired 0 times in the last 24 hours'],
      [1, 'Would have fired 1 time in the last 24 hours'],
      [3, 'Would have fired 3 times in the last 24 hours'],
    ] as const) {
      const { unmount } = render(SpanAlertPreview, { props: { ...base, preview: preview({ wouldFire: n }) } });
      expect(screen.getByTestId('span-preview-summary').textContent?.trim()).toBe(text);
      unmount();
    }
  });

  it('says 6 hours for a 1 minute window preview', () => {
    render(SpanAlertPreview, {
      props: { ...base, preview: preview({ bucketSeconds: 60, to: new Date(t0 + 6 * 3600_000).toISOString() }) },
    });
    expect(screen.getByTestId('span-preview-summary').textContent).toContain('in the last 6 hours');
  });

  it('marks an estimate and a capped group list', () => {
    render(SpanAlertPreview, { props: { ...base, preview: preview({ estimated: true, groupsCapped: true }) } });
    expect(screen.getByText('estimated')).toBeInTheDocument();
    expect(screen.getByText('Showing the top 5 of many groups')).toBeInTheDocument();
  });

  it('shows the empty text when no span matched, and still keeps the box', () => {
    render(SpanAlertPreview, { props: { ...base, preview: preview({ groups: [], wouldFire: 0 }) } });
    expect(screen.getByText('No spans in this window')).toBeInTheDocument();
    expect(screen.getByTestId('span-preview-box')).toBeInTheDocument();
  });

  it('shows an error without hiding the box', () => {
    render(SpanAlertPreview, { props: { ...base, error: 'This query took too long.' } });
    expect(screen.getByRole('status')).toHaveTextContent('This query took too long.');
    expect(screen.getByTestId('span-preview-box')).toBeInTheDocument();
  });

  it('PO02: the box has the same fixed height while loading, loaded, empty and failed', () => {
    const classes: string[] = [];
    const states = [
      { ...base, loading: true },
      { ...base, preview: preview() },
      { ...base, preview: preview({ groups: [] }) },
      { ...base, error: 'boom' },
      { ...base, preview: preview(), loading: true },
    ];
    for (const props of states) {
      const { unmount } = render(SpanAlertPreview, { props });
      const box = screen.getByTestId('span-preview-box');
      expect(box.className).toContain('h-56');
      classes.push(box.className);
      unmount();
    }
    expect(new Set(classes).size).toBe(1);
  });

  it('draws the chart once data is there, with no toolbox, and disposes it', () => {
    const { unmount } = render(SpanAlertPreview, { props: { ...base, preview: preview() } });
    expect(h.init).toHaveBeenCalledTimes(1);
    expect(h.chart.setOption).toHaveBeenCalled();
    const option = h.chart.setOption.mock.calls.at(-1)![0];
    expect(option.toolbox.show).toBe(false);
    unmount();
    expect(h.chart.dispose).toHaveBeenCalled();
  });

  it('keeps the previous answer on screen while the next one loads', () => {
    render(SpanAlertPreview, { props: { ...base, preview: preview(), loading: true } });
    expect(screen.getByTestId('span-preview-summary').textContent).toContain('Would have fired 3 times');
    expect(screen.getByTestId('span-preview-box')).toHaveAttribute('aria-busy', 'true');
  });
});
