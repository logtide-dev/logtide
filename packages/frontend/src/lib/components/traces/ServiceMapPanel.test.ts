import { describe, it, expect, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
const api = vi.hoisted(() => ({ aggregateSpans: vi.fn(async (_query: { groupBy: string[] }) => ({ groups: [] as unknown[] })) }));
vi.mock('$lib/api/traces', () => ({ tracesAPI: api }));

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
    unobserve() {}
  },
);

import { render, screen, fireEvent } from '@testing-library/svelte';
import ServiceMapPanel from './ServiceMapPanel.svelte';

const range = { from: new Date('2026-10-22T09:00:00.000Z'), to: new Date('2026-10-22T10:00:00.000Z') };

function data(name = 'checkout api') {
  return {
    nodes: [
      { id: '1', name, callCount: 10, errorRate: 0.2, avgLatencyMs: 120, p95LatencyMs: 300, totalCalls: 10 },
      { id: '2', name: 'db', callCount: 5, errorRate: 0, avgLatencyMs: 10, p95LatencyMs: null, totalCalls: 5 },
    ],
    edges: [{ source: name, target: 'db', callCount: 5, type: 'span' as const }],
  };
}

function props(overrides: Record<string, unknown> = {}) {
  return {
    projectId: 'p1',
    data: data(),
    loading: false,
    error: null,
    range,
    onRetry: vi.fn(),
    onViewTraces: vi.fn(),
    ...overrides,
  };
}

async function clickNode(name: string) {
  await fireEvent.click([...document.querySelectorAll('[data-map-node]')].find((n) => n.getAttribute('data-map-node') === name)!);
}

describe('ServiceMapPanel', () => {
  it('names the databases and queues the selected service talks to, with their marks', async () => {
    api.aggregateSpans.mockImplementation(async (p: { groupBy: string[] }) => ({
      groups: p.groupBy[0] === 'attr:messaging.system'
        ? [{ values: ['kafka'], count: 2 }, { values: [null], count: 9 }]
        : [{ values: ['postgresql', null], count: 4 }, { values: [null, 'redis'], count: 3 }, { values: [null, null], count: 9 }],
    }));
    render(ServiceMapPanel, props());
    await clickNode('checkout api');
    for (const name of ['PostgreSQL', 'Redis', 'Apache Kafka']) expect(await screen.findByText(name)).toBeInTheDocument();
    expect(api.aggregateSpans).toHaveBeenCalledWith(expect.objectContaining({ service: ['checkout api'], projectId: 'p1' }));
  });

  it('marks a node named after a system, and no other', async () => {
    render(ServiceMapPanel, props({ data: data('redis') }));
    expect(document.querySelector('[data-map-node="redis"] [data-testid="node-mark"]')).not.toBeNull();
    expect(document.querySelector('[data-map-node="db"] [data-testid="node-mark"]')).toBeNull();
  });

  it('node click shows View logs, View errors and View operations', async () => {
    const onViewTraces = vi.fn();
    render(ServiceMapPanel, props({ onViewTraces }));
    await clickNode('checkout api');
    expect(await screen.findByRole('link', { name: 'View logs' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View errors' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'View operations' }));
    expect(onViewTraces).toHaveBeenCalledWith('checkout api');
    expect(screen.getByText('Unhealthy')).toBeInTheDocument();
  });

  it('View logs links to /dashboard/logs with q=service:"name" and project and range', async () => {
    render(ServiceMapPanel, props());
    await clickNode('checkout api');
    const link = await screen.findByRole('link', { name: 'View logs' });
    const url = new URL(link.getAttribute('href')!, 'http://x');
    expect(url.pathname).toBe('/dashboard/logs');
    expect(url.searchParams.get('q')).toBe('service:"checkout api"');
    expect(url.searchParams.get('project')).toBe('p1');
    expect(url.searchParams.get('from')).toBe('2026-10-22T09:00:00.000Z');
    expect(url.searchParams.get('to')).toBe('2026-10-22T10:00:00.000Z');
    const errors = new URL(screen.getByRole('link', { name: 'View errors' }).getAttribute('href')!, 'http://x');
    expect(errors.pathname).toBe('/dashboard/errors');
    expect(errors.searchParams.get('service')).toBe('checkout api');
    expect(errors.searchParams.get('project')).toBe('p1');
  });

  it('service names with spaces and quotes are encoded', async () => {
    const name = 'my "svc" a&b';
    render(ServiceMapPanel, props({ data: data(name) }));
    await clickNode(name);
    const link = await screen.findByRole('link', { name: 'View logs' });
    const href = link.getAttribute('href')!;
    expect(href).not.toContain(' ');
    expect(href).not.toContain('"');
    const url = new URL(href, 'http://x');
    expect(url.searchParams.get('q')).toContain('my');
    expect(url.searchParams.get('q')).toContain('a&b');
  });

  it('a second click on the service closes its panel', async () => {
    render(ServiceMapPanel, props());
    await clickNode('db');
    expect(await screen.findByText('Healthy')).toBeInTheDocument();
    await clickNode('db');
    expect(screen.queryByText('Healthy')).toBeNull();
  });

  it('exports the drawn map as a PNG', async () => {
    const drawImage = vi.fn();
    const sources: string[] = [];
    vi.stubGlobal('Image', class { set src(v: string) { sources.push(v); } decode() { return Promise.resolve(); } });
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect: vi.fn(), drawImage } as never);
    const toUrl = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AAA');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(ServiceMapPanel, props());
    await fireEvent.click(screen.getByRole('button', { name: 'Export PNG' }));
    await vi.waitFor(() => expect(click).toHaveBeenCalled());
    expect(drawImage).toHaveBeenCalled();
    expect(decodeURIComponent(sources[0])).toContain('checkout api');
    for (const spy of [context, toUrl, click]) spy.mockRestore();
  });

  it('shows the empty state', () => {
    render(ServiceMapPanel, props({ data: { nodes: [], edges: [] } }));
    expect(screen.getByText('No service dependencies found in this range')).toBeInTheDocument();
  });

  it('shows the error with Retry', async () => {
    const onRetry = vi.fn();
    render(ServiceMapPanel, props({ error: 'boom', data: null, onRetry }));
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
  });
});

describe('ServiceMapPanel over several projects', () => {
  it('the node links open logs and errors over every project in scope', async () => {
    render(ServiceMapPanel, props({ projectId: ['p1', 'p2'] }));
    await clickNode('checkout api');
    const logs = new URL((await screen.findByRole('link', { name: 'View logs' })).getAttribute('href')!, 'http://x');
    const errors = new URL(screen.getByRole('link', { name: 'View errors' }).getAttribute('href')!, 'http://x');
    expect(logs.searchParams.get('project')).toBe('p1,p2');
    expect(errors.searchParams.get('project')).toBe('p1,p2');
  });
});
