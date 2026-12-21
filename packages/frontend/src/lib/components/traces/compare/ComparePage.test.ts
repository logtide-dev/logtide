import { describe, it, expect, vi, beforeEach } from 'vitest';

const nav = vi.hoisted(() => ({ goto: vi.fn(), afterNavigate: vi.fn() }));
vi.mock('$app/navigation', () => nav);

vi.mock('$lib/api/traces', () => ({
  tracesAPI: { getTrace: vi.fn(), getTraceSpans: vi.fn(), getServices: vi.fn() },
}));

import { render, screen, waitFor, fireEvent, within } from '@testing-library/svelte';
import { tracesAPI } from '$lib/api/traces';
import { page } from '$app/state';
import ComparePage from './ComparePage.svelte';
import { serviceColors } from '$lib/stores/service-colors';
import { serviceColorVar } from '$lib/utils/trace-tree';
import { sp, op, smallTrace, traceRecord } from './fixtures';

const api = vi.mocked(tracesAPI, true) as any;

type Store = Record<string, { spans: any[]; total?: number }>;

function serve(store: Store) {
  api.getTrace.mockImplementation(async (id: string) => {
    if (!store[id]) throw Object.assign(new Error('Not Found'), { status: 404 });
    return traceRecord(id, store[id].spans);
  });
  api.getTraceSpans.mockImplementation(async (id: string) => {
    if (!store[id]) throw Object.assign(new Error('Not Found'), { status: 404 });
    return { spans: store[id].spans, total: store[id].total ?? store[id].spans.length };
  });
}

function at(search: string) {
  (page as { url: URL }).url = new URL(`http://localhost/dashboard/traces/compare${search}`);
}

const rowEls = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>('[data-compare-row]')];

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  serviceColors.reset();
  api.getServices.mockResolvedValue([]);
  at('?a=ta&b=tb&project=p1');
  serve({ ta: { spans: smallTrace('a') }, tb: { spans: smallTrace('b', 140) } });
});

describe('ComparePage', () => {
  it('asks for a project when the param is missing and requests nothing', async () => {
    at('?a=ta&b=tb');
    render(ComparePage);
    expect(screen.getByText('Select a project to compare traces')).toBeTruthy();
    expect(api.getTrace).not.toHaveBeenCalled();
    expect(api.getTraceSpans).not.toHaveBeenCalled();
  });

  it('requests only the given project, one call per trace and kind', async () => {
    const { container } = render(ComparePage);
    await waitFor(() => expect(rowEls(container).length).toBeGreaterThan(0));
    const calls = [...api.getTrace.mock.calls, ...api.getTraceSpans.mock.calls];
    expect(calls).toHaveLength(4);
    expect(new Set(calls.map((c) => c[1]))).toEqual(new Set(['p1']));
    expect(new Set(calls.map((c) => c[0]))).toEqual(new Set(['ta', 'tb']));
  });

  it('shows skeletons while loading', () => {
    api.getTrace.mockImplementation(() => new Promise(() => {}));
    api.getTraceSpans.mockImplementation(() => new Promise(() => {}));
    render(ComparePage);
    expect(screen.getByTestId('compare-loading').getAttribute('aria-busy')).toBe('true');
  });

  it('shows the error with a retry that loads again', async () => {
    api.getTrace.mockRejectedValueOnce(new Error('boom'));
    render(ComparePage);
    expect(await screen.findByText('Could not load the traces')).toBeTruthy();
    expect(screen.getByText('boom')).toBeTruthy();
    serve({ ta: { spans: smallTrace('a') }, tb: { spans: smallTrace('b') } });
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('compare-tree')).toBeTruthy());
  });

  it('the refresh button loads both traces again, and the interval starts off', async () => {
    const { container } = render(ComparePage);
    await waitFor(() => expect(rowEls(container).length).toBeGreaterThan(0));
    expect(screen.queryByTestId('refresh-interval')).toBeNull();
    api.getTrace.mockClear();
    api.getTraceSpans.mockClear();
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.getTrace).toHaveBeenCalledTimes(2));
    expect(api.getTraceSpans).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(rowEls(container).length).toBeGreaterThan(0));
  });

  it('has no refresh to press without a project', () => {
    at('?a=ta&b=tb');
    render(ComparePage);
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
  });

  it('says trace B was not found and shows no tree', async () => {
    serve({ ta: { spans: smallTrace('a') } });
    render(ComparePage);
    expect(await screen.findByText('Trace B was not found in this project')).toBeTruthy();
    expect(screen.queryByText('Trace A was not found in this project')).toBeNull();
    expect(screen.queryByTestId('compare-tree')).toBeNull();
  });

  it('says trace A was not found', async () => {
    serve({ tb: { spans: smallTrace('b') } });
    render(ComparePage);
    expect(await screen.findByText('Trace A was not found in this project')).toBeTruthy();
    expect(screen.queryByTestId('compare-tree')).toBeNull();
  });

  it('renders the same trace once, with a notice and every row unchanged', async () => {
    at('?a=ta&b=ta&project=p1');
    const { container } = render(ComparePage);
    expect(await screen.findByText('These are the same trace')).toBeTruthy();
    expect(api.getTrace).toHaveBeenCalledTimes(1);
    const rows = rowEls(container);
    expect(rows.length).toBe(4);
    expect(rows.every((r) => r.dataset.changed === undefined && r.dataset.presence === 'both')).toBe(true);
  });

  it('shows the truncation notice for a trace over the span cap', async () => {
    serve({ ta: { spans: smallTrace('a'), total: 12000 }, tb: { spans: smallTrace('b') } });
    render(ComparePage);
    expect(await screen.findByText('Showing the first 4 of 12,000 spans. Compared on the loaded spans.')).toBeTruthy();
  });

  it('shows the header, the service summary and the tree', async () => {
    const { container } = render(ComparePage);
    await waitFor(() => expect(screen.getByTestId('compare-header')).toBeTruthy());
    expect(screen.getByRole('region', { name: 'Time by service' })).toBeTruthy();
    expect(rowEls(container).map((r) => r.querySelector('.truncate')?.textContent)).toEqual(['root', 'auth', 'db', 'query']);
  });

  it('changed only hides unchanged rows, writes changed=1 and keeps changed ancestors', async () => {
    const { container } = render(ComparePage);
    await waitFor(() => expect(rowEls(container).length).toBe(4));
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Changed only' }));
    await waitFor(() => expect(rowEls(container).map((r) => r.querySelector('.truncate')?.textContent)).toEqual(['root', 'db']));
    expect(nav.goto).toHaveBeenCalledWith(
      '/dashboard/traces/compare?a=ta&b=tb&project=p1&changed=1',
      expect.objectContaining({ replaceState: true })
    );
  });

  it('starts with the filters from the URL', async () => {
    at('?a=ta&b=tb&project=p1&changed=1');
    const { container } = render(ComparePage);
    await waitFor(() => expect(rowEls(container).length).toBe(2));
    expect(screen.getByRole('checkbox', { name: 'Changed only' }).getAttribute('aria-checked')).toBe('true');
  });

  it('errors only keeps rows with an error on either side', async () => {
    const withError = smallTrace('b').map((s) => (s.span_id === 'bc' ? { ...s, status_code: 'ERROR' } : s));
    serve({ ta: { spans: smallTrace('a') }, tb: { spans: withError } });
    const { container } = render(ComparePage);
    await waitFor(() => expect(rowEls(container).length).toBe(4));
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Errors only' }));
    await waitFor(() => expect(rowEls(container).map((r) => r.querySelector('.truncate')?.textContent)).toEqual(['root', 'db', 'query']));
  });

  it('opens the span in the trace of the clicked bar', async () => {
    const { container } = render(ComparePage);
    await waitFor(() => expect(rowEls(container).length).toBe(4));
    const db = rowEls(container)[2];
    await fireEvent.click(db.querySelector('[data-side="a"]')!);
    expect(nav.goto).toHaveBeenLastCalledWith('/dashboard/traces/ta?project=p1&span=ab');
    await fireEvent.click(db.querySelector('[data-side="b"]')!);
    expect(nav.goto).toHaveBeenLastCalledWith('/dashboard/traces/tb?project=p1&span=bb');
  });

  it('has a back button with an accessible name that links to the list', async () => {
    render(ComparePage);
    const back = screen.getByRole('link', { name: 'Back' });
    expect(back.getAttribute('href')).toBe('/dashboard/traces?project=p1');
    expect(nav.afterNavigate).toHaveBeenCalled();
  });

  it('goes back in history when the app navigated here', async () => {
    nav.afterNavigate.mockImplementation((cb: (n: unknown) => void) => cb({ from: { url: new URL('http://localhost/dashboard/traces/ta') } }));
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    Object.defineProperty(window.history, 'length', { value: 3, configurable: true });
    render(ComparePage);
    await fireEvent.click(screen.getByRole('link', { name: 'Back' }));
    expect(back).toHaveBeenCalled();
    nav.afterNavigate.mockReset();
  });

  it('has the page header of the app', () => {
    const { container } = render(ComparePage);
    expect(container.querySelector('h1')!.className).toContain('text-2xl');
    expect(within(container as HTMLElement).getByRole('heading', { level: 1 }).textContent).toBe('Compare traces');
  });
});

describe('ComparePage service colors', () => {
  const dot = (c: HTMLElement, service: string) => {
    const row = [...c.querySelectorAll<HTMLElement>('[data-service-row]')].find((r) => r.textContent?.includes(service))!;
    return row.querySelector('span[style]')!.getAttribute('style');
  };

  it('uses the project wide order of the traces list, and follows it when it arrives late', async () => {
    let release!: (v: string[]) => void;
    api.getServices.mockReturnValue(new Promise<string[]>((r) => (release = r)));
    const { container } = render(ComparePage);
    await waitFor(() => expect(container.querySelectorAll('[data-service-row]').length).toBeGreaterThan(0));
    const own = dot(container, 'web');
    expect(own).toContain(serviceColorVar('web', ['auth', 'pg', 'web']));
    expect(api.getServices).toHaveBeenCalledWith('p1');
    release(['web', 'pg', 'auth', 'aaa-first']);
    const wanted = serviceColorVar('web', ['aaa-first', 'auth', 'pg', 'web']);
    expect(wanted).not.toBe(serviceColorVar('web', ['auth', 'pg', 'web']));
    await waitFor(() => expect(dot(container, 'web')).toContain(wanted));
  });
});

/** An auto-refresh tick: a tab that comes back into view refreshes at once. */
const autoTick = () => document.dispatchEvent(new Event('visibilitychange'));

describe('ComparePage auto-refresh ticks', () => {
  beforeEach(() => localStorage.setItem('logtide:auto-refresh:trace-compare', '900000'));

  it('a tick that works clears an earlier error, a failed one keeps the traces', async () => {
    api.getTrace.mockRejectedValueOnce(new Error('boom'));
    render(ComparePage);
    await screen.findByText('boom');
    autoTick();
    expect(await screen.findByTestId('compare-tree')).toBeTruthy();
    expect(screen.queryByText('boom')).toBeNull();
    api.getTrace.mockClear();
    api.getTrace.mockRejectedValue(new Error('boom'));
    autoTick();
    await waitFor(() => expect(api.getTrace).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('compare-tree')).toBeTruthy();
  });

  it('a tick leaves a first load that is still running alone', async () => {
    let answer!: (v: unknown) => void;
    api.getTrace.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    render(ComparePage);
    await waitFor(() => expect(api.getTrace).toHaveBeenCalledTimes(2));
    api.getTrace.mockRejectedValue(new Error('boom'));
    autoTick();
    answer(traceRecord('ta', smallTrace('a')));
    expect(await screen.findByTestId('compare-tree')).toBeTruthy();
  });
});
