import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import FacetRail from './FacetRail.svelte';
import type { TraceFacets } from '$lib/api/traces';
import type { DurationPreset } from './facet-model';

const PRESETS: DurationPreset[] = [
  { id: 'p50', label: '> p50', minMs: 12 },
  { id: 'p95', label: '> p95', minMs: 340 },
  { id: 'p99', label: '> p99', minMs: 900 },
  { id: '1s', label: '> 1s', minMs: 1000 },
];

const FACETS: TraceFacets = {
  status: { error: 12, ok: 1204 },
  services: [
    { value: 'api', count: 1204 },
    { value: 'worker', count: 8 },
  ],
  operations: [
    { value: 'GET /users', count: 900 },
    { value: 'job.run', count: 4 },
  ],
};

function handlers() {
  return {
    onToggleService: vi.fn(),
    onExcludeService: vi.fn(),
    onToggleOperation: vi.fn(),
    onToggleStatus: vi.fn(),
    onDuration: vi.fn(),
    onExpand: vi.fn(),
    onRetry: vi.fn(),
  };
}

function setup(over: Record<string, unknown> = {}) {
  const h = handlers();
  const props = {
    facets: FACETS as TraceFacets | null,
    loading: false,
    error: null as string | null,
    selected: { services: [] as string[] } as Record<string, unknown>,
    serviceOrder: ['api', 'worker'],
    durationPresets: PRESETS,
    expanded: { services: false, operations: false },
    ...h,
    ...over,
  };
  const view = render(FacetRail, { props: props as never });
  return { h, ...view };
}

const many = (n: number) => Array.from({ length: n }, (_, i) => ({ value: `svc-${i}`, count: n - i }));

describe('FacetRail values', () => {
  it('formats counts en-US', () => {
    setup();
    expect(screen.getByRole('button', { name: /^api/ }).textContent).toContain('1,204');
    expect(screen.getByRole('button', { name: /^OK/ }).textContent).toContain('1,204');
  });

  it('calls the matching handler once per click', async () => {
    const { h } = setup();
    await fireEvent.click(screen.getByRole('button', { name: /^api/ }));
    expect(h.onToggleService).toHaveBeenCalledTimes(1);
    expect(h.onToggleService).toHaveBeenCalledWith('api');
    await fireEvent.click(screen.getByRole('button', { name: /job\.run/ }));
    expect(h.onToggleOperation).toHaveBeenCalledWith('job.run');
    await fireEvent.click(screen.getByRole('button', { name: /^Error/ }));
    expect(h.onToggleStatus).toHaveBeenCalledWith('errors');
    await fireEvent.click(screen.getByRole('button', { name: /^OK/ }));
    expect(h.onToggleStatus).toHaveBeenCalledWith('ok');
    expect(h.onToggleStatus).toHaveBeenCalledTimes(2);
  });

  it('marks selected values with aria-pressed', () => {
    setup({ selected: { services: ['api'], rootOperation: 'job.run', status: 'errors' } });
    expect(screen.getByRole('button', { name: /^api/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /^worker/ }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: /job\.run/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /^Error/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /^OK/ }).getAttribute('aria-pressed')).toBe('false');
  });

  it('shows a selected service missing from the facet with count 0 and lets it be cleared', async () => {
    const { h } = setup({ selected: { services: ['ghost'] } });
    const btn = screen.getByRole('button', { name: /^ghost/ });
    expect(btn.textContent).toContain('0');
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    await fireEvent.click(btn);
    expect(h.onToggleService).toHaveBeenCalledWith('ghost');
  });

  it('shows the method badge for operations that start with a method', () => {
    setup();
    const btn = screen.getByRole('button', { name: /\/users/ });
    expect(btn.textContent).toContain('GET');
    expect(screen.getByRole('button', { name: /job\.run/ }).textContent).not.toMatch(/GET|POST/);
  });

  it('renders a hostile value as text and passes it through unchanged', async () => {
    const hostile = 'GET /a?b=c&d#e,f "q" 100%_';
    const { h, container } = setup({
      facets: { ...FACETS, operations: [{ value: hostile, count: 3 }] },
    });
    expect(container.textContent).toContain('/a?b=c&d#e,f "q" 100%_');
    await fireEvent.click(screen.getByRole('button', { name: /100%_/ }));
    expect(h.onToggleOperation).toHaveBeenCalledWith(hostile);
  });

  it('renders markup in a service name as text', () => {
    const { container } = setup({
      facets: { ...FACETS, services: [{ value: '<img src=x onerror=alert(1)>', count: 1 }] },
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  });
});

describe('FacetRail exclude', () => {
  it('offers exclude on services only and calls the handler', async () => {
    const { h } = setup();
    expect(screen.getAllByRole('button', { name: /^Exclude / })).toHaveLength(2);
    await fireEvent.click(screen.getByRole('button', { name: 'Exclude worker' }));
    expect(h.onExcludeService).toHaveBeenCalledWith('worker');
    expect(screen.queryByRole('button', { name: 'Exclude job.run' })).toBeNull();
  });

  it('hides exclude when the service list may be truncated', () => {
    setup({ facets: { ...FACETS, services: many(20) } });
    expect(screen.queryByRole('button', { name: /^Exclude / })).toBeNull();
  });

  it('offers exclude again once expanded and still below 100', () => {
    setup({ facets: { ...FACETS, services: many(20) }, expanded: { services: true, operations: false } });
    expect(screen.getAllByRole('button', { name: /^Exclude / })).toHaveLength(20);
  });
});

describe('FacetRail bounds', () => {
  const valueButtons = (c: HTMLElement) => c.querySelectorAll('li button[title]').length;

  it('renders at most 20 values per section collapsed, however many arrive', () => {
    const { container } = setup({ facets: { ...FACETS, services: many(5000), operations: many(5000) } });
    expect(valueButtons(container)).toBe(40);
  });

  it('renders at most 100 per section expanded', () => {
    const { container } = setup({
      facets: { ...FACETS, services: many(5000), operations: many(5000) },
      expanded: { services: true, operations: true },
    });
    expect(valueButtons(container)).toBe(200);
  });

  it('keeps a selected value outside the bounded slice, appended with count 0', () => {
    const { container } = setup({
      facets: { ...FACETS, services: many(5000), operations: [] },
      selected: { services: ['svc-4000'] },
    });
    expect(valueButtons(container)).toBe(21);
    expect(screen.getByRole('button', { name: /^svc-4000/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('passes a comma service name through unchanged', async () => {
    const { h } = setup({ facets: { ...FACETS, services: [{ value: 'a,b', count: 2 }] } });
    await fireEvent.click(screen.getByRole('button', { name: /^a,b/ }));
    expect(h.onToggleService).toHaveBeenCalledWith('a,b');
  });
});

describe('FacetRail show more', () => {
  it('appears with 20 or more values and expands', async () => {
    const { h } = setup({ facets: { ...FACETS, services: many(20) } });
    await fireEvent.click(screen.getByRole('button', { name: 'Show more services' }));
    expect(h.onExpand).toHaveBeenCalledWith('services', true);
  });

  it('is absent below 20 values', () => {
    setup();
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();
  });

  it('expands operations independently', async () => {
    const { h } = setup({
      facets: { ...FACETS, operations: many(20) },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Show more operations' }));
    expect(h.onExpand).toHaveBeenCalledWith('operations', true);
  });

  it('with 100 values says top 100 and offers no further control', () => {
    setup({
      facets: { ...FACETS, services: many(100) },
      expanded: { services: true, operations: false },
    });
    expect(screen.getByText('Showing the top 100')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Show more services/ })).toBeNull();
  });

  it('lets an expanded shorter list collapse again', async () => {
    const { h } = setup({
      facets: { ...FACETS, services: many(30) },
      expanded: { services: true, operations: false },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Show fewer services' }));
    expect(h.onExpand).toHaveBeenCalledWith('services', false);
  });
});

describe('FacetRail duration', () => {
  it('right-aligns the status counts like the other facets', () => {
    setup();
    const button = screen.getByRole('button', { name: /^Error/ });
    expect(button.parentElement?.className).toContain('flex');
    expect(button.className).toContain('flex-1');
  });

  it('renders the four presets and calls onDuration with min only', async () => {
    const { h } = setup();
    for (const p of PRESETS) expect(screen.getByRole('button', { name: p.label })).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: '> p95' }));
    expect(h.onDuration).toHaveBeenCalledWith({ minMs: 340, maxMs: null });
  });

  it('clicking the active preset clears it', async () => {
    const { h } = setup({ selected: { services: [], minDuration: 340 } });
    await fireEvent.click(screen.getByRole('button', { name: '> p95' }));
    expect(h.onDuration).toHaveBeenCalledWith({ minMs: null, maxMs: null });
  });

  it('ignores a min above the max and restores the shown value', async () => {
    const { h } = setup({ selected: { services: [], minDuration: 10, maxDuration: 50 } });
    const min = screen.getByLabelText('Minimum duration (ms)') as HTMLInputElement;
    await fireEvent.input(min, { target: { value: '60' } });
    await fireEvent.change(min);
    expect(h.onDuration).not.toHaveBeenCalled();
    expect(min.value).toBe('10');
  });

  it('marks the active preset', () => {
    setup({ selected: { services: [], minDuration: 340 } });
    expect(screen.getByRole('button', { name: '> p95' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '> p50' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('commits min and max inputs, keeping the other bound', async () => {
    const { h } = setup({ selected: { services: [], maxDuration: 500 } });
    const min = screen.getByLabelText('Minimum duration (ms)') as HTMLInputElement;
    await fireEvent.input(min, { target: { value: '25' } });
    await fireEvent.change(min);
    expect(h.onDuration).toHaveBeenLastCalledWith({ minMs: 25, maxMs: 500 });
    const max = screen.getByLabelText('Maximum duration (ms)') as HTMLInputElement;
    expect(max.value).toBe('500');
    await fireEvent.input(max, { target: { value: '800' } });
    await fireEvent.change(max);
    expect(h.onDuration).toHaveBeenLastCalledWith({ minMs: null, maxMs: 800 });
  });

  it('clearing an input sends null', async () => {
    const { h } = setup({ selected: { services: [], minDuration: 100 } });
    const min = screen.getByLabelText('Minimum duration (ms)') as HTMLInputElement;
    await fireEvent.input(min, { target: { value: '' } });
    await fireEvent.change(min);
    expect(h.onDuration).toHaveBeenCalledWith({ minMs: null, maxMs: null });
  });

  it('ignores a non-numeric entry and restores the shown value', async () => {
    const { h } = setup({ selected: { services: [], minDuration: 100 } });
    const min = screen.getByLabelText('Minimum duration (ms)') as HTMLInputElement;
    await fireEvent.input(min, { target: { value: 'abc' } });
    await fireEvent.change(min);
    expect(h.onDuration).not.toHaveBeenCalled();
    expect(min.value).toBe('100');
  });
});

describe('FacetRail states', () => {
  it('shows No values for empty lists', () => {
    setup({ facets: { status: { error: 0, ok: 0 }, services: [], operations: [] } });
    expect(screen.getAllByText('No values')).toHaveLength(2);
  });

  it('renders zero-trace facets without errors', () => {
    setup({ facets: { status: { error: 0, ok: 0 }, services: [], operations: [] } });
    expect(screen.getByRole('button', { name: /^Error/ }).textContent).toContain('0');
    expect(screen.getByRole('button', { name: /^OK/ }).textContent).toContain('0');
  });

  it('shows skeleton rows while loading, no spinner', () => {
    const { container } = setup({ facets: null, loading: true });
    expect(container.querySelectorAll('.skeleton').length).toBeGreaterThan(0);
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(screen.queryByText('No values')).toBeNull();
  });

  it('shows the error and a retry button', async () => {
    const { h } = setup({ facets: null, error: 'boom' });
    expect(screen.queryByRole('button', { name: /^Error/ })).toBeNull();
    expect(screen.queryByText('No values')).toBeNull();
    expect(screen.getByLabelText('Minimum duration (ms)')).toBeTruthy();
    expect(screen.getByText('boom')).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(h.onRetry).toHaveBeenCalledTimes(1);
  });

  it('collapses a section on its own', async () => {
    setup();
    const header = screen.getByRole('button', { name: 'Service' });
    expect(header.getAttribute('aria-expanded')).toBe('true');
    await fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: /^api/ })).toBeNull();
    expect(screen.getByRole('button', { name: /job\.run/ })).toBeTruthy();
  });

  it('is 240px wide', () => {
    const { container } = setup();
    expect(container.firstElementChild?.className).toContain('w-[240px]');
  });
});
