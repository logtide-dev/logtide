import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import type { SpanRecord } from '$lib/api/traces';
import TraceToolbar from './TraceToolbar.svelte';
import { createTraceViewState } from './trace-view-state.svelte';

const T0 = Date.parse('2026-10-22T10:00:00.000Z');

function span(id: string, parent: string | null, offsetMs: number, durMs: number, extra: Partial<SpanRecord> = {}): SpanRecord {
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
  span('b', 'a', 100, 200),
  span('c', 'a', 400, 200),
  span('d', 'a', 700, 100),
];

function setup(spans: SpanRecord[] = SPANS) {
  const state = createTraceViewState({
    spans: () => spans,
    trace: () => null,
    total: () => spans.length,
    projectId: () => 'p1',
  });
  render(TraceToolbar, { state });
  return state;
}

const search = () => screen.getByRole('searchbox', { name: 'Search spans' }) as HTMLInputElement;

beforeEach(() => {
  localStorage.clear();
});

describe('TraceToolbar', () => {
  it('typing a query updates the state and the counter', async () => {
    const state = setup();
    expect(screen.queryByTestId('match-counter')).toBeNull();
    await fireEvent.input(search(), { target: { value: 'op-' } });
    expect(state.query).toBe('op-');
    expect(screen.getByTestId('match-counter')).toHaveTextContent('4 matches');
    state.nextMatch();
    await Promise.resolve();
    expect(await screen.findByText('1 of 4')).toBeInTheDocument();
  });

  it('uses singular for one match', async () => {
    setup();
    await fireEvent.input(search(), { target: { value: 'op-a' } });
    expect(screen.getByTestId('match-counter')).toHaveTextContent(/^1 match$/);
  });

  it('dock select is wide enough for its longest label', () => {
    setup();
    expect(screen.getByRole('combobox', { name: 'Dock' }).className).toContain('w-36');
  });

  it('shows No matches for a query without hits', async () => {
    setup();
    await fireEvent.input(search(), { target: { value: 'zzz' } });
    expect(screen.getByTestId('match-counter')).toHaveTextContent('No matches');
  });

  it('Enter goes to the next match and Shift+Enter to the previous', async () => {
    const state = setup();
    await fireEvent.input(search(), { target: { value: 'op-' } });
    await fireEvent.keyDown(search(), { key: 'Enter' });
    expect(state.matchIndex).toBe(0);
    await fireEvent.keyDown(search(), { key: 'Enter' });
    expect(state.matchIndex).toBe(1);
    await fireEvent.keyDown(search(), { key: 'Enter', shiftKey: true });
    expect(state.matchIndex).toBe(0);
  });

  it('exposes the search input for the global shortcut', () => {
    setup();
    expect(search()).toHaveAttribute('data-trace-search');
  });

  it('disables Next error when there are no errors, enables it otherwise', () => {
    setup();
    expect(screen.getByRole('button', { name: /Next error/ })).toBeDisabled();
  });

  it('Next error selects the error span', async () => {
    const state = setup([...SPANS.slice(0, 3), span('e', 'a', 800, 50, { status_code: 'ERROR' })]);
    const btn = screen.getByRole('button', { name: /Next error/ });
    expect(btn).not.toBeDisabled();
    await fireEvent.click(btn);
    expect(state.selectedSpanId).toBe('e');
  });

  it('toggles expose aria-pressed and write the state', async () => {
    const state = setup();
    const crit = screen.getByRole('button', { name: 'Critical path' });
    const before = state.criticalPathOn;
    expect(crit).toHaveAttribute('aria-pressed', String(before));
    await fireEvent.click(crit);
    expect(state.criticalPathOn).toBe(!before);
    expect(crit).toHaveAttribute('aria-pressed', String(!before));
    await fireEvent.click(screen.getByRole('button', { name: 'Errors only' }));
    expect(state.errorsOnly).toBe(true);
  });

  it('Expand all, Collapse all and Fit call the state', async () => {
    const state = setup();
    await fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(state.collapsed.has('a')).toBe(true);
    await fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(state.collapsed.size).toBe(0);
    state.zoomTo(100, 200);
    await fireEvent.click(screen.getByRole('button', { name: /^Fit/ }));
    expect(state.window.from).toBe(0);
  });

  it('shows Color by only in the flame view and the tree buttons only in the waterfall', async () => {
    const state = setup();
    expect(screen.queryByRole('combobox', { name: 'Color by' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Errors only' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand all' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Collapse all' })).toBeInTheDocument();
    state.view = 'flame';
    expect(await screen.findByRole('combobox', { name: 'Color by' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Errors only' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Expand all' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Collapse all' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Critical path' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Next error/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Fit/ })).toBeInTheDocument();
    state.view = 'stats';
    await Promise.resolve();
    expect(await screen.findByRole('combobox', { name: 'Dock' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Color by' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Expand all' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Fit/ })).toBeNull();
  });

  it('renders the dock select with the current dock', () => {
    setup();
    expect(screen.getByRole('combobox', { name: 'Dock' })).toBeInTheDocument();
  });
});
