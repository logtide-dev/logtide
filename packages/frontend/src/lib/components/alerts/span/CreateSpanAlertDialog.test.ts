import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/svelte';
import type { SpanAlertConfig } from '@logtide/shared';
import type { AlertRule, SpanAlertPreview as Preview } from '$lib/api/alerts';

const h = vi.hoisted(() => ({
  preview: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  keys: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  chart: { setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn(), clear: vi.fn() },
}));

vi.mock('echarts', () => ({ init: vi.fn(() => h.chart) }));
vi.mock('$lib/api/alerts', () => ({
  alertsAPI: { previewSpan: h.preview, createAlertRule: h.create, updateAlertRule: h.update },
}));
vi.mock('$lib/api/traces', () => ({ tracesAPI: { getSpanAttributeKeys: h.keys } }));
vi.mock('$lib/api/notification-routing', () => ({
  notificationRoutingAPI: { preview: vi.fn().mockResolvedValue({ destinations: [], fallback: false }) },
}));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return {
    organizationStore: writable({ currentOrganization: { id: 'org-1' } }),
    currentOrganization: writable({ id: 'org-1', role: 'member' }),
  };
});
vi.mock('$lib/utils/upgrade-availability', () => ({ instanceUpgradeEnabled: () => false }));
vi.mock('$lib/stores/notification-channels', async () => {
  const { writable } = await import('svelte/store');
  const store = writable({ channels: [], loading: false, error: null });
  return { notificationChannelsStore: { subscribe: store.subscribe, load: vi.fn() } };
});
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: h.success, error: h.error, warning: vi.fn(), info: vi.fn() },
}));

import CreateSpanAlertDialog from './CreateSpanAlertDialog.svelte';

const t0 = Date.parse('2026-12-15T10:00:00.000Z');
function previewResult(over: Partial<Preview> = {}): Preview {
  return {
    from: new Date(t0).toISOString(),
    to: new Date(t0 + 24 * 3600_000).toISOString(),
    bucketSeconds: 300,
    threshold: 500,
    estimated: false,
    groupsCapped: false,
    wouldFire: 2,
    groups: [{ values: ['api'], points: [{ time: new Date(t0).toISOString(), value: 700, stored: 30 }] }],
    ...over,
  };
}

const seed: Partial<SpanAlertConfig> = {
  measure: 'p95Ms',
  filters: { service: ['api'], operation: 'GET /a', kind: ['SERVER'] },
  groupBy: ['service'],
};

function savedRule(over: Partial<AlertRule> = {}): AlertRule {
  return {
    id: 's1',
    organizationId: 'org-1',
    projectId: 'p1',
    name: 'Slow api',
    enabled: true,
    service: null,
    level: [],
    threshold: 0,
    timeWindow: 15,
    alertType: 'span',
    baselineType: null,
    deviationMultiplier: null,
    minBaselineValue: null,
    cooldownMinutes: null,
    sustainedMinutes: null,
    emailRecipients: [],
    webhookUrl: null,
    channelIds: ['c1'],
    metadataFilters: [],
    renotifyMinutes: 30,
    spanConfig: {
      measure: 'p99Ms',
      filters: { service: ['api'], attr: 'tenant:acme', minDurationMs: 10 },
      groupBy: ['operation'],
      condition: 'above',
      threshold: 900,
      window: '15m',
      forEvaluations: 3,
      severity: 'critical',
      minSpans: 25,
    },
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...over,
  };
}

const base = { open: true, organizationId: 'org-1', projectId: 'p1' };

beforeEach(() => {
  vi.clearAllMocks();
  h.preview.mockResolvedValue(previewResult());
  h.create.mockResolvedValue({ alertRule: savedRule() });
  h.update.mockResolvedValue({ alertRule: savedRule() });
  h.keys.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('CreateSpanAlertDialog saving (DG01)', () => {
  it('posts exactly the rule the form describes', async () => {
    const onSaved = vi.fn();
    render(CreateSpanAlertDialog, { props: { ...base, seed, current: 420, notes: ['n'], onSaved } });
    expect(screen.getByLabelText('Name')).toHaveValue('p95 duration of api GET /a');
    expect(screen.getByLabelText('Threshold')).toHaveValue(630);
    await fireEvent.input(screen.getByLabelText('Threshold'), { target: { value: '700' } });
    await fireEvent.input(screen.getByLabelText('For (checks in a row)'), { target: { value: '3' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));

    await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
    expect(h.create.mock.calls[0][0]).toEqual({
      organizationId: 'org-1',
      name: 'p95 duration of api GET /a',
      alertType: 'span',
      projectId: 'p1',
      spanConfig: {
        measure: 'p95Ms',
        filters: { service: ['api'], operation: 'GET /a', kind: ['SERVER'] },
        groupBy: ['service'],
        condition: 'above',
        threshold: 700,
        window: '5m',
        forEvaluations: 3,
        severity: 'high',
        minSpans: 10,
      },
      renotifyMinutes: null,
      channelIds: [],
    });
    expect(onSaved).toHaveBeenCalled();
    expect(h.success).toHaveBeenCalledWith('Span alert created');
  });

  it('edit sends a PUT with the changed config, keeps unknown fields and never sends the type or the project', async () => {
    const rule = savedRule({
      spanConfig: {
        ...savedRule().spanConfig!,
        futureField: 'keep',
        filters: { service: ['api'], attr: 'tenant:acme', minDurationMs: 10, futureFilter: 7 },
      } as unknown as SpanAlertConfig,
    });
    render(CreateSpanAlertDialog, { props: { ...base, projectId: null, rule, mode: 'edit' } });
    expect(screen.getByText('Edit span alert')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Slow api');
    await fireEvent.input(screen.getByLabelText('Threshold'), { target: { value: '1200' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    const [org, id, body] = h.update.mock.calls[0];
    expect([org, id]).toEqual(['org-1', 's1']);
    expect(Object.keys(body).sort()).toEqual(['channelIds', 'name', 'renotifyMinutes', 'spanConfig']);
    expect(body.channelIds).toEqual(['c1']);
    expect(body.renotifyMinutes).toBe(30);
    expect(body.spanConfig).toMatchObject({
      measure: 'p99Ms',
      threshold: 1200,
      window: '15m',
      forEvaluations: 3,
      severity: 'critical',
      minSpans: 25,
      futureField: 'keep',
      groupBy: ['operation'],
      filters: { service: ['api'], attr: 'tenant:acme', minDurationMs: 10, futureFilter: 7 },
    });
    expect(h.create).not.toHaveBeenCalled();
    expect(h.success).toHaveBeenCalledWith('Span alert updated');
  });

  it('a copy of a rule is a create in the rule project', async () => {
    render(CreateSpanAlertDialog, { props: { ...base, projectId: null, rule: savedRule(), mode: 'create' } });
    expect(screen.getByLabelText('Name')).toHaveValue('Slow api (copy)');
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create.mock.calls[0][0]).toMatchObject({ projectId: 'p1', alertType: 'span', channelIds: ['c1'], renotifyMinutes: 30 });
  });

  it('does not post an incomplete rule and says why next to the field', async () => {
    render(CreateSpanAlertDialog, { props: { ...base, seed } });
    await fireEvent.input(screen.getByLabelText('Name'), { target: { value: ' ' } });
    expect(screen.queryByText('Name is required')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    expect(screen.getByText('Name is required')).toBeInTheDocument();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('shows the plan limit sentence of a refused create', async () => {
    h.create.mockRejectedValue(Object.assign(new Error('Limit'), { code: 'capability.alerts.max_rules.limit_reached' }));
    render(CreateSpanAlertDialog, { props: { ...base, seed } });
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    await waitFor(() => expect(h.error).toHaveBeenCalled());
    expect(h.error.mock.calls[0][0]).toContain('has reached its limit for alert rules');
  });

  it('says what the seed could not carry over', () => {
    render(CreateSpanAlertDialog, { props: { ...base, seed, notes: ['Matches the entry spans'] } });
    expect(screen.getByTestId('span-seed-notes')).toHaveTextContent('Matches the entry spans');
  });
});

describe('CreateSpanAlertDialog preview (DG02)', () => {
  it('asks once, 500 ms after the last change, with the same config the save would send', async () => {
    vi.useFakeTimers();
    render(CreateSpanAlertDialog, { props: { ...base, seed, current: 420 } });
    await vi.advanceTimersByTimeAsync(400);
    expect(h.preview).not.toHaveBeenCalled();
    await fireEvent.input(screen.getByLabelText('Threshold'), { target: { value: '650' } });
    await vi.advanceTimersByTimeAsync(400);
    expect(h.preview).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(h.preview).toHaveBeenCalledTimes(1);
    expect(h.preview.mock.calls[0][0]).toMatchObject({
      projectId: 'p1',
      spanConfig: { measure: 'p95Ms', threshold: 650, filters: { service: ['api'] } },
    });
  });

  it('makes no request for an invalid attribute, no project or a threshold out of range', async () => {
    vi.useFakeTimers();
    const view = render(CreateSpanAlertDialog, { props: { ...base, seed } });
    await vi.advanceTimersByTimeAsync(600);
    expect(h.preview).toHaveBeenCalledTimes(1);
    h.preview.mockClear();

    await fireEvent.input(screen.getByLabelText('Attributes'), { target: { value: 'http.route:' } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.preview).not.toHaveBeenCalled();
    expect(screen.getByTestId('span-attr-error')).toBeInTheDocument();
    expect(screen.getByText(/The preview needs a complete rule/)).toBeInTheDocument();
    await fireEvent.input(screen.getByLabelText('Attributes'), { target: { value: '' } });

    await fireEvent.input(screen.getByLabelText('Threshold'), { target: { value: '-3' } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.preview).not.toHaveBeenCalled();
    await fireEvent.input(screen.getByLabelText('Threshold'), { target: { value: '' } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.preview).not.toHaveBeenCalled();
    view.unmount();

    render(CreateSpanAlertDialog, { props: { ...base, projectId: '', seed } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(screen.getByTestId('span-no-project')).toBeInTheDocument();
    expect(h.preview).not.toHaveBeenCalled();
  });

  it('without a project it offers the projects it was given and uses the chosen one', async () => {
    render(CreateSpanAlertDialog, { props: { ...base, projectId: null, projects: [{ id: 'only', name: 'Only one' }] } });
    // A single project needs no choice.
    expect(screen.queryByTestId('span-no-project')).toBeNull();
    expect(screen.getByLabelText('Project')).toHaveTextContent('Only one');
  });

  it('with several projects nothing is assumed', () => {
    render(CreateSpanAlertDialog, {
      props: { ...base, projectId: null, projects: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] },
    });
    expect(screen.getByLabelText('Project')).toBeInTheDocument();
    expect(screen.getByTestId('span-no-project')).toBeInTheDocument();
  });

  it('the preview comes before the filters and the help text reads well', () => {
    render(CreateSpanAlertDialog, { props: base });
    const preview = screen.getByTestId('span-alert-preview');
    const filters = screen.getByTestId('span-filters');
    expect(preview.compareDocumentPosition(filters) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(/Checked every minute over the last 5 minutes/)).toBeInTheDocument();
  });

  it('an error rate above 100 percent is not asked for', async () => {
    vi.useFakeTimers();
    render(CreateSpanAlertDialog, { props: { ...base, seed: { measure: 'errorRate' }, current: 2 } });
    await vi.advanceTimersByTimeAsync(600);
    h.preview.mockClear();
    await fireEvent.input(screen.getByLabelText('Threshold'), { target: { value: '101' } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.preview).not.toHaveBeenCalled();
  });

  it('a preview error shows a message and does not stop saving', async () => {
    h.preview.mockRejectedValue(new Error('This query took too long. Narrow the time range or remove the group-by.'));
    render(CreateSpanAlertDialog, { props: { ...base, seed } });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('This query took too long'), { timeout: 2000 });
    const save = screen.getByRole('button', { name: 'Create alert' });
    expect(save).not.toBeDisabled();
    await fireEvent.click(save);
    await waitFor(() => expect(h.create).toHaveBeenCalled());
  });

  it('a stale answer never replaces a newer one', async () => {
    vi.useFakeTimers();
    let first!: (p: Preview) => void;
    h.preview.mockImplementationOnce(() => new Promise<Preview>((resolve) => (first = resolve)));
    h.preview.mockImplementationOnce(() => Promise.resolve(previewResult({ wouldFire: 7 })));
    render(CreateSpanAlertDialog, { props: { ...base, seed } });
    await vi.advanceTimersByTimeAsync(600);
    expect(h.preview).toHaveBeenCalledTimes(1);
    await fireEvent.input(screen.getByLabelText('Threshold'), { target: { value: '800' } });
    await vi.advanceTimersByTimeAsync(600);
    expect(h.preview).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('span-preview-summary')).toHaveTextContent('7 times');
    first(previewResult({ wouldFire: 1 }));
    await vi.advanceTimersByTimeAsync(10);
    expect(screen.getByTestId('span-preview-summary')).toHaveTextContent('7 times');
    // the older request was told to stop
    expect(h.preview.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('cancels the request in flight when the dialog closes', async () => {
    vi.useFakeTimers();
    h.preview.mockImplementation(() => new Promise<Preview>(() => {}));
    const view = render(CreateSpanAlertDialog, { props: { ...base, seed } });
    await vi.advanceTimersByTimeAsync(600);
    const signal = h.preview.mock.calls[0][1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    await view.rerender({ ...base, open: false, seed });
    await vi.advanceTimersByTimeAsync(10);
    expect(signal.aborted).toBe(true);
  });

  it('times out a preview that never answers without blocking the save', async () => {
    vi.useFakeTimers();
    h.preview.mockImplementation(
      (_body: unknown, opts: { signal: AbortSignal }) =>
        new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted'))))
    );
    render(CreateSpanAlertDialog, { props: { ...base, seed } });
    await vi.advanceTimersByTimeAsync(600 + 30_000);
    expect(screen.getByRole('status')).toHaveTextContent('The preview took too long');
    expect(screen.getByRole('button', { name: 'Create alert' })).not.toBeDisabled();
  });
});

describe('CreateSpanAlertDialog fields (DG03)', () => {
  it('hides the minimum spans for count and throughput', () => {
    for (const measure of ['count', 'throughput'] as const) {
      const { unmount } = render(CreateSpanAlertDialog, { props: { ...base, seed: { measure } } });
      expect(screen.queryByLabelText('Minimum spans')).toBeNull();
      unmount();
    }
    render(CreateSpanAlertDialog, { props: { ...base, seed: { measure: 'p95Ms' } } });
    expect(screen.getByLabelText('Minimum spans')).toHaveValue(10);
  });

  it('keeps the stored minimum spans of a count rule on save', async () => {
    const rule = savedRule({ spanConfig: { ...savedRule().spanConfig!, measure: 'count', minSpans: 40 } });
    render(CreateSpanAlertDialog, { props: { ...base, rule, mode: 'edit' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(h.update).toHaveBeenCalled());
    expect(h.update.mock.calls[0][2].spanConfig.minSpans).toBe(40);
  });

  it('labels the threshold with the unit of the measure, percent for the error rate', () => {
    const { unmount } = render(CreateSpanAlertDialog, { props: { ...base, seed: { measure: 'errorRate' }, current: 2 } });
    expect(screen.getByTestId('threshold-unit')).toHaveTextContent('%');
    expect(screen.getByLabelText('Threshold')).toHaveValue(3);
    unmount();
    render(CreateSpanAlertDialog, { props: { ...base, seed: { measure: 'throughput' } } });
    expect(screen.getByTestId('threshold-unit')).toHaveTextContent('spans/min');
  });

  it('suggests the default threshold when there is no current value', () => {
    render(CreateSpanAlertDialog, { props: { ...base, seed: { measure: 'count' }, current: null } });
    expect(screen.getByLabelText('Threshold')).toHaveValue(100);
  });

  it('edits the filters: add and remove a service, toggle a kind', async () => {
    render(CreateSpanAlertDialog, { props: { ...base, seed: { measure: 'p95Ms', filters: { service: ['api'] } } } });
    await fireEvent.input(screen.getByLabelText('Services'), { target: { value: 'web' } });
    await fireEvent.keyDown(screen.getByLabelText('Services'), { key: 'Enter' });
    expect(screen.getAllByTestId('span-service-chip').map((c) => c.textContent?.trim())).toEqual(['api', 'web']);
    await fireEvent.click(screen.getByRole('button', { name: 'Remove service api' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Server' }));
    await fireEvent.click(screen.getByRole('button', { name: 'ERROR' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    await waitFor(() => expect(h.create).toHaveBeenCalled());
    expect(h.create.mock.calls[0][0].spanConfig.filters).toEqual({ service: ['web'], kind: ['SERVER'], status: ['ERROR'] });
  });

  it('shows a service name as text, never as markup', () => {
    render(CreateSpanAlertDialog, {
      props: { ...base, seed: { measure: 'p95Ms', filters: { service: ['<img src=x onerror=alert(1)>'] } } },
    });
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByTestId('span-service-chip')).toHaveTextContent('<img src=x onerror=alert(1)>');
  });
});

describe('CreateSpanAlertDialog layout (DG04)', () => {
  function bareGrids(root: Element): string[] {
    return [...root.querySelectorAll('[class*="grid-cols-"]')]
      .map((el) => el.getAttribute('class') ?? '')
      .filter((c) => c.split(/\s+/).some((t) => /^grid-cols-/.test(t)));
  }

  it('stacks the fields below sm and gives every control a phone height', () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width') || query.includes('max-md'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    render(CreateSpanAlertDialog, { props: { ...base, seed } });
    const dialog = screen.getByTestId('span-alert-dialog');
    // no column count applies without a breakpoint, so every row is one column at 330 px
    expect(bareGrids(dialog)).toEqual([]);
    expect(screen.getByRole('button', { name: 'Create alert' }).className).toContain('max-md:h-11');
    expect(screen.getByRole('button', { name: 'Cancel' }).className).toContain('max-md:h-11');
    for (const label of ['Name', 'Threshold', 'For (checks in a row)', 'Attributes', 'Operation', 'Services']) {
      expect(screen.getByLabelText(label).className, label).toContain('max-md:h-11');
    }
    for (const id of ['span-alert-measure', 'span-alert-condition', 'span-alert-window', 'span-alert-severity', 'span-alert-renotify']) {
      expect(document.getElementById(id)!.className, id).toContain('max-md:h-11');
    }
  });

  it('keeps the buttons outside the scrolling body and bounds the dialog to the viewport', () => {
    render(CreateSpanAlertDialog, { props: { ...base, seed } });
    const dialog = screen.getByTestId('span-alert-dialog');
    const body = dialog.querySelector('[data-dialog-scroll-body]') as HTMLElement;
    expect(body.className).toMatch(/overflow-y-auto/);
    expect(body.className).toMatch(/overflow-x-hidden/);
    expect(body.className).toContain('min-h-0');
    expect(dialog.className).toContain('overflow-hidden');
    expect(dialog.className).toContain('flex-col');
    expect(body.contains(screen.getByRole('button', { name: 'Create alert' }))).toBe(false);
    expect(body.contains(screen.getByRole('button', { name: 'Cancel' }))).toBe(false);
  });
});

describe('CreateSpanAlertDialog long spans (FW01)', () => {
  it('says a span counts in the window it started in and long ones are not seen', () => {
    render(CreateSpanAlertDialog, { props: base });
    const help = (screen.getByText(/Checked every minute/).textContent ?? '').replace(/\s+/g, ' ');
    expect(help).toMatch(/counted in the window it started in/);
    expect(help).toMatch(/longer than the window plus a minute is never seen/);
    expect(help).toMatch(/longer window/);
    expect(help).not.toMatch(/window after it ends/);
  });

  it('warns when the minimum duration is longer than the window', () => {
    render(CreateSpanAlertDialog, { props: { ...base, seed: { ...seed, filters: { minDurationMs: 600_000 } } } });
    expect(screen.getByTestId('long-span-warning')).toHaveTextContent(/longer than the window/);
  });

  it('warns when a duration threshold is longer than the window, only for above', async () => {
    const long: typeof seed = { ...seed, measure: 'p95Ms', window: '5m' };
    const type = () => fireEvent.input(screen.getByLabelText('Threshold'), { target: { value: '600000' } });
    const view = render(CreateSpanAlertDialog, { props: { ...base, seed: { ...long, condition: 'above' } } });
    expect(screen.queryByTestId('long-threshold-warning')).toBeNull();
    await type();
    expect(screen.getByTestId('long-threshold-warning')).toHaveTextContent(/never seen/);
    view.unmount();
    render(CreateSpanAlertDialog, { props: { ...base, seed: { ...long, condition: 'below' } } });
    await type();
    expect(screen.queryByTestId('long-threshold-warning')).toBeNull();
  });

  it('shows no warning for a short minimum duration', () => {
    render(CreateSpanAlertDialog, { props: { ...base, seed: { ...seed, filters: { minDurationMs: 1000 } } } });
    expect(screen.queryByTestId('long-span-warning')).toBeNull();
  });
});
