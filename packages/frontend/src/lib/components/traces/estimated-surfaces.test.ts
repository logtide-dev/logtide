import { describe, it, expect, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
    unobserve() {}
  },
);

import { render, screen, fireEvent } from '@testing-library/svelte';
import ServiceMap from '../ServiceMap.svelte';
import ServiceMapPanel from './ServiceMapPanel.svelte';
import { formatCount } from './estimated';

const range = { from: new Date('2026-10-22T09:00:00.000Z'), to: new Date('2026-10-22T10:00:00.000Z') };

describe('formatCount (FW02)', () => {
  it('rounds, groups, never shows a non-zero value as 0 and marks estimates', () => {
    expect(formatCount(23.333333333333332, true)).toBe('~23');
    expect(formatCount(1234.6, false)).toBe('1,235');
    expect(formatCount(0.2, true)).toBe('~1');
    expect(formatCount(0.2)).toBe('1');
    expect(formatCount(0, true)).toBe('0');
    expect(formatCount(Number.NaN, true)).toBe('0');
  });
});

function est(over: { nodeEstimated?: boolean; edgeEstimated?: boolean } = {}) {
  return {
    nodes: [
      { id: '1', name: 'api', callCount: 23.333333333333332, errorRate: 0.2, avgLatencyMs: 120, p95LatencyMs: 300, totalCalls: 23.333333333333332, estimated: over.nodeEstimated ?? true },
      { id: '2', name: 'db', callCount: 7, errorRate: 0, avgLatencyMs: 10, p95LatencyMs: null, totalCalls: 7 },
    ],
    edges: [{ source: 'api', target: 'db', callCount: 23.333333333333332, type: 'span' as const, estimated: over.edgeEstimated ?? true }],
  };
}

describe('ServiceMap estimated marks (FW02)', () => {
  const node = (name: string) => document.querySelector(`[data-map-node="${name}"]`)!;

  it('rounds and marks the counts of cards and edges, and says estimated', () => {
    render(ServiceMap, { props: { dependencies: est() } });
    expect(document.querySelector('[data-map-count]')!.textContent).toBe('~23');
    const edge = document.querySelector('[data-map-edge] title')!.textContent;
    expect(edge).toContain('Calls: ~23');
    expect(edge).toContain('estimated');
    expect(node('api').textContent).toContain('~23 calls');
    expect(node('api').getAttribute('aria-label')).toContain('Error rate: ~20.0%');
    expect(node('db').textContent).toContain('7 calls');
    expect(node('db').textContent).not.toContain('~');
    expect(document.body.textContent).not.toContain('23.3');
  });

  it('leaves exact responses unmarked', () => {
    render(ServiceMap, { props: { dependencies: est({ nodeEstimated: false, edgeEstimated: false }) } });
    expect(document.querySelector('[data-map-count]')!.textContent).toBe('23');
  });
});

describe('ServiceMapPanel estimated marks (FW02)', () => {
  const props = (data: ReturnType<typeof est>) => ({
    projectId: 'p1',
    data,
    loading: false,
    error: null,
    range,
    onRetry: vi.fn(),
    onViewTraces: vi.fn(),
  });

  it('shows the hint with its explanation and marks the side panel numbers', async () => {
    render(ServiceMapPanel, { props: props(est()) });
    expect(screen.getByTestId('estimated-hint')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'What does estimated mean?' }));
    expect(screen.getByTestId('estimated-explanation')).toBeInTheDocument();
    await fireEvent.click(document.querySelector('[data-map-node="api"]')!);
    expect(await screen.findByText('~20.0%', { selector: 'p' })).toBeInTheDocument();
    expect(screen.getAllByText('~23', { selector: 'p, span' }).length).toBe(2);
    expect(screen.queryByText(/23\.3/)).toBeNull();
  });

  it('shows no hint when nothing is estimated', () => {
    render(ServiceMapPanel, { props: props(est({ nodeEstimated: false, edgeEstimated: false })) });
    expect(screen.queryByTestId('estimated-hint')).toBeNull();
  });
});
