import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ setOption: vi.fn(), handlers: {} as Record<string, (p: unknown) => void> }));
vi.mock('echarts', () => ({
  init: () => ({
    setOption: h.setOption,
    resize: vi.fn(),
    dispose: vi.fn(),
    getDataURL: vi.fn(),
    on: (name: string, ...rest: unknown[]) => {
      h.handlers[name] = rest[rest.length - 1] as (p: unknown) => void;
    },
  }),
}));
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
  beforeEach(() => h.setOption.mockClear());

  it('rounds and marks edge labels and node values, and the tooltip says estimated', () => {
    render(ServiceMap, { props: { dependencies: est() } });
    const opt = h.setOption.mock.calls[0][0];
    const edge = opt.series[0].links[0];
    expect(edge.label.formatter).toBe('~23');
    const tip = opt.tooltip.formatter({ dataType: 'edge', data: { source: 'api', target: 'db', value: edge.value, estimated: true } });
    expect(tip).toContain('Calls: ~23');
    expect(tip).toContain('estimated');
    expect(tip).not.toContain('23.3');
    const nodeTip = opt.tooltip.formatter({ dataType: 'node', name: 'api', value: 23.333333333333332 });
    expect(nodeTip).toContain('Calls: ~23');
    expect(nodeTip).toContain('Error rate: ~20.0%');
    const plain = opt.tooltip.formatter({ dataType: 'node', name: 'db', value: 7 });
    expect(plain).toContain('Calls: 7');
    expect(plain).not.toContain('~');
  });

  it('leaves exact responses unmarked', () => {
    render(ServiceMap, { props: { dependencies: est({ nodeEstimated: false, edgeEstimated: false }) } });
    const edge = h.setOption.mock.calls[0][0].series[0].links[0];
    expect(edge.label.formatter).toBe('23');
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
    h.handlers.click({ dataType: 'node', name: 'api' });
    expect(await screen.findByText('~20.0%')).toBeInTheDocument();
    expect(screen.getAllByText('~23').length).toBe(2);
    expect(screen.queryByText(/23\.3/)).toBeNull();
  });

  it('shows no hint when nothing is estimated', () => {
    render(ServiceMapPanel, { props: props(est({ nodeEstimated: false, edgeEstimated: false })) });
    expect(screen.queryByTestId('estimated-hint')).toBeNull();
  });
});
