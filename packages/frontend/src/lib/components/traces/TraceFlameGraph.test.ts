import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import type { SpanRecord } from '$lib/api/traces';
import TraceFlameGraph from './TraceFlameGraph.svelte';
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

function setup(spans: SpanRecord[]) {
  const state = createTraceViewState({
    spans: () => spans,
    trace: () => null,
    total: () => spans.length,
    projectId: () => 'p1',
  });
  const result = render(TraceFlameGraph, { state });
  return { state, ...result };
}

const blocks = () => Array.from(document.querySelectorAll<HTMLElement>('[data-flame-block]'));
const block = (id: string) => screen.getByRole('button', { name: new RegExp(`op-${id},`) });

beforeEach(() => {
  localStorage.clear();
});

const TREE = [span('a', null, 0, 1000), span('b', 'a', 100, 400), span('c', 'a', 600, 300, { service_name: 'db' })];

describe('TraceFlameGraph', () => {
  it('renders one button per span with service, operation and duration in the label', () => {
    setup(TREE);
    expect(blocks()).toHaveLength(3);
    expect(block('c')).toHaveAttribute('aria-label', 'db: op-c, 300ms');
  });

  it('orders blocks by depth then start', () => {
    setup(TREE);
    expect(blocks().map((b) => b.getAttribute('aria-label')!.split(',')[0])).toEqual(['api: op-a', 'api: op-b', 'db: op-c']);
  });

  it('click selects the span and marks it pressed', async () => {
    const { state } = setup(TREE);
    await fireEvent.click(block('b'));
    expect(state.selectedSpanId).toBe('b');
    expect(block('b')).toHaveAttribute('aria-pressed', 'true');
  });

  it('double click zooms to the span and keeps it selected', async () => {
    const { state } = setup(TREE);
    await fireEvent.dblClick(block('b'));
    expect(state.window).toEqual({ from: 100, to: 500 });
    expect(state.selectedSpanId).toBe('b');
  });

  it('a double click whose second click lands on another block zooms to the first one', async () => {
    // Opening the panel on the first click reflows the lane, so the second click can hit another block.
    const { state } = setup(TREE);
    await fireEvent.click(block('b'), { detail: 1 });
    await fireEvent.click(block('c'), { detail: 2 });
    await fireEvent.dblClick(block('c'));
    expect(state.window).toEqual({ from: 100, to: 500 });
    expect(state.selectedSpanId).toBe('b');
  });

  it('a double click whose second click lands on the empty lane still zooms', async () => {
    const { state } = setup(TREE);
    await fireEvent.click(block('b'), { detail: 1 });
    const lane = document.querySelector('[data-flame-row="0"]')!.parentElement!;
    await fireEvent.click(lane, { detail: 2 });
    await fireEvent.dblClick(lane);
    expect(state.window).toEqual({ from: 100, to: 500 });
  });

  it('a double click on the empty lane after the selection was cleared zooms nowhere', async () => {
    const { state } = setup(TREE);
    await fireEvent.click(block('b'), { detail: 1 });
    state.select(null);
    await Promise.resolve();
    const lane = document.querySelector('[data-flame-row="0"]')!.parentElement!;
    await fireEvent.dblClick(lane);
    expect(state.window).toEqual({ from: 0, to: 1000 });
    expect(state.selectedSpanId).toBeNull();
  });

  it('forgets the last click when another trace is shown', async () => {
    const first = setup(TREE);
    await fireEvent.click(block('b'), { detail: 1 });
    const other = createTraceViewState({
      spans: () => TREE,
      trace: () => null,
      total: () => TREE.length,
      projectId: () => 'p1',
    });
    await first.rerender({ state: other });
    await Promise.resolve();
    const lane = document.querySelector('[data-flame-row="0"]')!.parentElement!;
    await fireEvent.dblClick(lane);
    expect(other.window).toEqual({ from: 0, to: 1000 });
  });

  it('Enter and Space select, Escape deselects', async () => {
    const { state } = setup(TREE);
    await fireEvent.keyDown(block('c'), { key: 'Enter' });
    expect(state.selectedSpanId).toBe('c');
    await fireEvent.keyDown(block('b'), { key: ' ' });
    expect(state.selectedSpanId).toBe('b');
    await fireEvent.keyDown(block('b'), { key: 'Escape' });
    expect(state.selectedSpanId).toBeNull();
  });

  it('colors by service, and errors stay destructive in every mode', () => {
    const { state } = setup([
      span('a', null, 0, 1000, { status_code: 'UNSET' }),
      span('e', 'a', 100, 400, { status_code: 'ERROR' }),
    ]);
    expect(block('a').style.background).toContain('--trace-1');
    expect(block('e').style.background).toContain('--destructive');
    state.colorBy = 'status';
    return Promise.resolve().then(() => {
      expect(block('a').style.background).toContain('--muted-foreground');
      expect(block('e').style.background).toContain('--destructive');
    });
  });

  it('uses the matching foreground token for text', () => {
    setup([span('a', null, 0, 1000)]);
    expect(block('a').style.color).toContain('--trace-1-foreground');
  });

  it('fades non-critical blocks when the critical path is on', async () => {
    const { state } = setup([span('a', null, 0, 1000), span('b', 'a', 100, 800), span('c', 'a', 200, 200)]);
    expect(block('c').style.opacity).toBe('');
    state.criticalPathOn = true;
    await Promise.resolve();
    const ids = ['a', 'b', 'c'];
    const onPath = ids.filter((id) => state.critical.ids.has(id));
    const offPath = ids.filter((id) => !state.critical.ids.has(id));
    expect(onPath.length).toBeGreaterThan(0);
    expect(offPath.length).toBeGreaterThan(0);
    for (const id of onPath) expect(block(id).style.opacity).toBe('');
    for (const id of offPath) expect(block(id).style.opacity).toBe('0.7');
  });

  it('dims blocks of other services when a service filter is set', async () => {
    const { state } = setup(TREE);
    state.serviceFilter = 'db';
    await Promise.resolve();
    expect(block('a')).toHaveAttribute('data-dim');
    expect(block('c')).not.toHaveAttribute('data-dim');
  });

  it('dims blocks that miss a non-empty query', async () => {
    const { state } = setup(TREE);
    state.setQuery('op-b');
    await Promise.resolve();
    expect(block('b')).not.toHaveAttribute('data-dim');
    expect(block('a')).toHaveAttribute('data-dim');
  });

  it('a non-critical block that misses the query is dimmed, not just faded', async () => {
    const { state } = setup([span('a', null, 0, 1000), span('b', 'a', 100, 800), span('c', 'a', 200, 200)]);
    state.criticalPathOn = true;
    state.setQuery('op-a');
    await Promise.resolve();
    expect(state.critical.ids.has('c')).toBe(false);
    expect(block('c').style.opacity).toBe('0.4');
    expect(block('a').style.opacity).toBe('');
  });

  it('Ctrl+wheel zooms in around the pointer', async () => {
    const { state } = setup(TREE);
    const lane = block('a').parentElement!.parentElement!;
    lane.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1000, bottom: 100, width: 1000, height: 100, x: 0, y: 0, toJSON: () => ({}) });
    const scroller = screen.getByTestId('flame-scroll');
    await fireEvent.wheel(scroller, { ctrlKey: true, deltaY: -100, clientX: 500 });
    const { from, to } = state.window;
    expect(to - from).toBeLessThan(1000);
    expect((from + to) / 2).toBeCloseTo(500, 0);
    await fireEvent.wheel(scroller, { deltaY: -100, clientX: 500 });
    expect(state.window).toEqual({ from, to });
  });

  it('renders nothing for an empty trace', () => {
    setup([]);
    expect(blocks()).toHaveLength(0);
  });
});
