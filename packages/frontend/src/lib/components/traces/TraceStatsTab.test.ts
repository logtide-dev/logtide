import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import type { SpanRecord } from '$lib/api/traces';
import TraceStatsTab from './TraceStatsTab.svelte';
import { createTraceViewState } from './trace-view-state.svelte';
import { traceStats } from '$lib/utils/trace-analysis';
import { formatDuration } from './format';
import { chooseSelectOption } from '$lib/test-utils/select-field';

const T0 = Date.parse('2026-10-22T10:00:00.000Z');

function span(
  id: string,
  parent: string | null,
  offsetMs: number,
  durMs: number,
  extra: Partial<SpanRecord> = {}
): SpanRecord {
  return {
    span_id: id,
    trace_id: 't1',
    parent_span_id: parent,
    service_name: 'api',
    operation_name: `op-${id}`,
    start_time: new Date(T0 + offsetMs).toISOString(),
    end_time: new Date(T0 + offsetMs + durMs).toISOString(),
    duration_ms: durMs,
    kind: 'SERVER',
    status_code: 'OK',
    status_message: null,
    attributes: null,
    events: null,
    links: null,
    resource_attributes: null,
    scope_name: null,
    scope_version: null,
    ...extra,
  };
}

const SPANS = [
  span('a', null, 0, 1000),
  span('b', 'a', 100, 200, { service_name: 'db', operation_name: 'query', kind: 'CLIENT', status_code: 'ERROR' }),
  span('c', 'a', 400, 200, { service_name: 'db', operation_name: 'query', kind: 'CLIENT' }),
  span('d', 'a', 700, 100, { kind: null, status_code: null }),
];

function setup() {
  const state = createTraceViewState({
    spans: () => SPANS,
    trace: () => null,
    total: () => SPANS.length,
    projectId: () => 'p1',
  });
  state.view = 'stats';
  render(TraceStatsTab, { state });
  return state;
}

function bodyRows(): HTMLElement[] {
  return screen.getAllByRole('row').slice(1);
}

function cells(row: HTMLElement): string[] {
  return within(row).getAllByRole('cell').map((c) => c.textContent?.trim() ?? '');
}

describe('TraceStatsTab', () => {
  it('renders the traceStats rows for service, sorted by self time descending', () => {
    const state = setup();
    const expected = traceStats(state.roots, state.timings, state.critical, 'service').sort(
      (x, y) => y.selfMs - x.selfMs
    );
    const rows = bodyRows();
    expect(rows).toHaveLength(expected.length);
    expected.forEach((e, i) => {
      expect(cells(rows[i])).toEqual([
        e.key,
        e.count.toLocaleString('en-US'),
        e.errors.toLocaleString('en-US'),
        formatDuration(e.totalMs),
        formatDuration(e.selfMs),
        formatDuration(e.criticalMs),
      ]);
    });
    expect(cells(rows[0])[0]).toBe('api');
  });

  it('has the six columns', () => {
    setup();
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent?.trim());
    expect(heads).toEqual(['Name', 'Count', 'Errors', 'Total', 'Self time', 'Critical path']);
  });

  it('changing group-by re-renders the table', async () => {
    const state = setup();
    await chooseSelectOption(screen.getByRole('combobox', { name: 'Group by' }), 'Operation');
    const expected = traceStats(state.roots, state.timings, state.critical, 'operation');
    expect(bodyRows()).toHaveLength(expected.length);
    expect(bodyRows().map((r) => cells(r)[0]).sort()).toEqual(expected.map((e) => e.key).sort());

    await chooseSelectOption(screen.getByRole('combobox', { name: 'Group by' }), 'Kind');
    const names = bodyRows().map((r) => cells(r)[0]);
    expect(names).toContain('UNSPECIFIED');
    expect(names).toContain('CLIENT');

    await chooseSelectOption(screen.getByRole('combobox', { name: 'Group by' }), 'Status');
    expect(bodyRows().map((r) => cells(r)[0])).toContain('UNSET');
  });

  it('shows the Errors cell in the destructive token only when above 0', () => {
    setup();
    const rows = bodyRows();
    const dbRow = rows.find((r) => cells(r)[0] === 'db')!;
    const apiRow = rows.find((r) => cells(r)[0] === 'api')!;
    const errCell = (r: HTMLElement) => within(r).getAllByRole('cell')[2].querySelector('span')!;
    expect(errCell(dbRow).className).toContain('text-destructive');
    expect(errCell(apiRow).className).not.toContain('text-destructive');
  });

  it('clicking a service row sets the service filter and switches to the waterfall', async () => {
    const state = setup();
    const row = bodyRows().find((r) => cells(r)[0] === 'db')!;
    await fireEvent.click(row);
    expect(state.serviceFilter).toBe('db');
    expect(state.view).toBe('waterfall');
  });

  it('the name is a real button so Enter and Space work', async () => {
    const state = setup();
    const btn = screen.getByRole('button', { name: 'db' });
    expect(btn.tagName).toBe('BUTTON');
    await fireEvent.click(btn);
    expect(state.serviceFilter).toBe('db');
    expect(state.view).toBe('waterfall');
  });

  it('clicking an operation row searches for it and switches to the waterfall', async () => {
    const state = setup();
    await chooseSelectOption(screen.getByRole('combobox', { name: 'Group by' }), 'Operation');
    state.view = 'stats';
    await fireEvent.click(screen.getByRole('button', { name: 'query' }));
    expect(state.query).toBe('query');
    expect(state.view).toBe('waterfall');
  });

  it('kind and status rows are not interactive', async () => {
    const state = setup();
    await chooseSelectOption(screen.getByRole('combobox', { name: 'Group by' }), 'Kind');
    expect(screen.queryAllByRole('button').filter((b) => b.closest('tbody'))).toHaveLength(0);
    await fireEvent.click(bodyRows()[0]);
    expect(state.view).toBe('stats');
    expect(state.query).toBe('');
    expect(state.serviceFilter).toBeNull();

    await chooseSelectOption(screen.getByRole('combobox', { name: 'Group by' }), 'Status');
    expect(screen.queryAllByRole('button').filter((b) => b.closest('tbody'))).toHaveLength(0);
    await fireEvent.click(bodyRows()[0]);
    expect(state.view).toBe('stats');
  });

  it('sorting by a header re-orders the rows', async () => {
    setup();
    await fireEvent.click(screen.getByRole('button', { name: /^Count/ }));
    const counts = bodyRows().map((r) => Number(cells(r)[1]));
    expect(counts).toEqual([...counts].sort((x, y) => x - y));
  });
});
