import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent, within } from '@testing-library/svelte';
import PatternsView from './PatternsView.svelte';
import { PatternsError, type LogPattern, type PatternsResponse } from '$lib/api/log-patterns';

const pattern = (extra: Partial<LogPattern> = {}): LogPattern => ({
  id: 'p1',
  template: 'GET /api/users/<num> <num>ms',
  service: 'api',
  count: 456_000,
  share: 0.38,
  sampled: 7600,
  levels: { info: 456_000 },
  examples: ['GET /api/users/42 12ms'],
  trend: [1, 5, 2],
  regex: '^GET /api/users/.* .*ms$',
  query: 'service:api ~("^GET /api/users/.* .*ms$")',
  approximate: false,
  change: { kind: 'steady', ratio: 0.88 },
  ...extra,
});

const response = (extra: Partial<PatternsResponse> = {}): PatternsResponse => ({
  patterns: [
    pattern(),
    pattern({ id: 'p2', template: 'Payment <id> rejected', service: 'billing', count: 2100, change: { kind: 'new', ratio: null } }),
  ],
  other: null,
  sampled: 20_000,
  total: 1_200_000,
  exact: false,
  totalEstimated: false,
  truncated: false,
  from: '2026-12-01T10:00:00.000Z',
  to: '2026-12-01T11:00:00.000Z',
  comparison: {
    status: 'ok',
    sampled: 20_000,
    total: 900_000,
    totalEstimated: false,
    from: '2026-12-01T09:00:00.000Z',
    to: '2026-12-01T09:59:59.999Z',
  },
  ...extra,
});

function setup(load = vi.fn().mockResolvedValue(response())) {
  const onShowLogs = vi.fn();
  const onExclude = vi.fn();
  const onCreateAlert = vi.fn();
  const utils = render(PatternsView, {
    props: {
      q: 'level:error',
      projectIds: ['p'],
      from: new Date('2026-12-01T10:00:00.000Z'),
      to: new Date('2026-12-01T11:00:00.000Z'),
      load,
      onShowLogs,
      onExclude,
      onCreateAlert,
    },
  });
  return { ...utils, load, onShowLogs, onExclude, onCreateAlert };
}

describe('PatternsView', () => {
  it('says it is running, then lists the patterns with estimates and changes', async () => {
    const view = setup();
    expect(view.getByRole('status').textContent).toContain('Grouping');
    const table = await view.findByRole('table');
    expect(view.load).toHaveBeenCalledWith(
      { projectId: ['p'], q: 'level:error', from: '2026-12-01T10:00:00.000Z', to: '2026-12-01T11:00:00.000Z', compare: 'previous' },
      expect.anything(),
    );
    expect(view.getByText('20,000 of 1.2M logs sampled')).toBeTruthy();
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0].textContent).toMatch(/38%.*~456K.*-12%.*GET \/api\/users/);
    expect(rows[1].textContent).toContain('New');
  });

  it('opens a pattern from its button, with examples and actions', async () => {
    const view = setup();
    const button = await view.findByRole('button', { name: /GET \/api\/users/ });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(view.getByText('GET /api/users/42 12ms')).toBeTruthy();
    expect(view.getByRole('img', { name: /over time/i })).toBeTruthy();

    await fireEvent.click(view.getByRole('button', { name: 'Show logs' }));
    expect(view.onShowLogs).toHaveBeenCalledWith(pattern().query, undefined);
    await fireEvent.click(view.getByRole('button', { name: 'Create alert' }));
    expect(view.onCreateAlert).toHaveBeenCalledWith(pattern().query);
    await fireEvent.click(view.getByRole('button', { name: 'Exclude' }));
    expect(view.onExclude).toHaveBeenCalledWith(`-(${pattern().query})`);
  });

  it('opens a gone pattern in the period it was in, and offers nothing without a query', async () => {
    const load = vi.fn().mockResolvedValue(
      response({
        patterns: [
          pattern({ count: 0, sampled: 0, previousCount: 40, change: { kind: 'gone', ratio: null } }),
          pattern({ id: 'p3', template: '<num>', query: null, approximate: true }),
        ],
      }),
    );
    const view = setup(load);
    await fireEvent.click(await view.findByRole('button', { name: /GET \/api\/users/ }));
    await fireEvent.click(view.getByRole('button', { name: 'Show logs' }));
    expect(view.onShowLogs).toHaveBeenCalledWith(pattern().query, {
      from: '2026-12-01T09:00:00.000Z',
      to: '2026-12-01T09:59:59.999Z',
    });
    await fireEvent.click(view.getByRole('button', { name: '<num>' }));
    expect(view.getByText(/no fixed text to search for/i)).toBeTruthy();
    expect(view.queryByRole('button', { name: 'Show logs' })).toBeNull();
  });

  it('shows no share with very few logs and explains the missing comparison', async () => {
    const load = vi.fn().mockResolvedValue(
      response({
        patterns: [pattern({ count: 3, sampled: 3, share: 1, change: undefined })],
        sampled: 3,
        total: 3,
        exact: true,
        comparison: { status: 'not_enough_data', sampled: 1, total: 1, totalEstimated: false, from: '', to: '' },
      }),
    );
    const view = setup(load);
    const table = await view.findByRole('table');
    expect(table.textContent).not.toContain('%');
    expect(view.getByText(/too few logs to compare/i)).toBeTruthy();
  });

  const windowedResponse = (extra: Partial<PatternsResponse> = {}, change?: LogPattern['change']) =>
    response({
      windowed: true,
      patterns: [pattern({ change })],
      comparison: { ...response().comparison!, windowed: true },
      ...extra,
    });

  it('says plainly when a period is too large to compare', async () => {
    const view = setup(vi.fn().mockResolvedValue(windowedResponse()));
    await view.findByRole('table');
    expect(view.getByText(/too large to compare/i).textContent).toMatch(/filter or (pick )?a shorter range/i);
    expect(view.getByText(/short bursts can be missed/i)).toBeTruthy();
    expect(view.queryByRole('columnheader', { name: 'Change' })).toBeNull();
  });

  it('warns that only evenly spread patterns are compared in a large period', async () => {
    const view = setup(vi.fn().mockResolvedValue(windowedResponse({}, { kind: 'up', ratio: 3 })));
    await view.findByRole('table');
    expect(view.getByText(/only for patterns spread evenly/i)).toBeTruthy();
    expect(view.queryByText(/too large to compare/i)).toBeNull();
  });

  it('marks the other period count as an estimate when that period was sampled', async () => {
    const view = setup(
      vi.fn().mockResolvedValue(
        response({
          exact: true,
          patterns: [pattern({ previousCount: 5000 })],
          comparison: { ...response().comparison!, exact: false },
        }),
      ),
    );
    await fireEvent.click(await view.findByRole('button', { name: /GET \/api\/users/ }));
    expect(view.getByText(/Other period:/).textContent).toContain('~5K');
  });

  it('shows what stopped logging when the period is empty', async () => {
    const view = setup(
      vi.fn().mockResolvedValue(
        response({
          sampled: 0,
          total: 0,
          exact: true,
          patterns: [pattern({ count: 0, share: 0, sampled: 0, previousCount: 40, change: { kind: 'gone', ratio: null } })],
        }),
      ),
    );
    expect((await view.findByRole('table')).textContent).toContain('Gone');
    expect(view.getByText(/nothing logged in this period/i)).toBeTruthy();
  });

  it('has an empty state', async () => {
    const view = setup(vi.fn().mockResolvedValue(response({ patterns: [], sampled: 0, total: 0, exact: true, comparison: undefined })));
    expect(await view.findByText('No logs to group')).toBeTruthy();
  });

  it.each([
    [new PatternsError('The query took too long to run.', 503), 'The patterns took too long'],
    [new PatternsError('boom', 500), 'Could not load patterns'],
  ])('tells a timeout from a failure and retries', async (error, title) => {
    const load = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(response());
    const view = setup(load);
    expect((await view.findByRole('alert')).textContent).toContain(title);
    await fireEvent.click(view.getByRole('button', { name: 'Retry' }));
    expect(await view.findByRole('table')).toBeTruthy();
  });
});
