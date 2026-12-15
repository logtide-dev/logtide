import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import type { SpanRecord } from '$lib/api/traces';
import TraceWaterfall from './TraceWaterfall.svelte';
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

function setup(spans: SpanRecord[], props: { showMissingParents?: boolean } = {}) {
  const state = createTraceViewState({
    spans: () => spans,
    trace: () => null,
    total: () => spans.length,
    projectId: () => 'p1',
  });
  const result = render(TraceWaterfall, { state, ...props });
  return { state, ...result };
}

const rowEls = () => Array.from(document.querySelectorAll<HTMLElement>('[data-span-row]'));
const rowFor = (id: string) => screen.getByRole('button', { name: new RegExp(`op-${id},`) });

beforeEach(() => {
  localStorage.clear();
});

describe('TraceWaterfall', () => {
  it('renders one row per span and collapses children', async () => {
    setup([span('a', null, 0, 1000), span('b', 'a', 100, 200), span('c', 'a', 400, 200)]);
    expect(rowEls()).toHaveLength(3);
    await fireEvent.click(screen.getByRole('button', { name: 'Collapse children' }));
    expect(rowEls()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Expand children' })).toHaveAttribute('aria-expanded', 'false');
  });

  it('renders only a window of rows for 5000 spans', () => {
    const spans = [span('root', null, 0, 5000)];
    for (let i = 0; i < 4999; i++) spans.push(span(`c${i}`, 'root', i, 1, { service_name: `svc-${i % 3}`, operation_name: `op-${i}` }));
    // distinct operations so nothing merges
    setup(spans);
    const count = rowEls().length;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(120);
  });

  it('shows a merged row with its count and expands it on click', async () => {
    const spans = [span('p', null, 0, 1000)];
    for (let i = 0; i < 12; i++) spans.push(span(`q${i}`, 'p', i * 10, 5, { operation_name: 'SELECT 1' }));
    setup(spans);
    expect(rowEls()).toHaveLength(2);
    expect(screen.getByText('x12')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: /12 spans/ }));
    expect(rowEls()).toHaveLength(13);
    expect(screen.queryByText('x12')).toBeNull();
  });

  it('draws one marker per event inside the window and marks exceptions', () => {
    const events = [
      { name: 'exception', time: new Date(T0 + 100).toISOString() },
      { name: 'retry', time: new Date(T0 + 200).toISOString() },
    ];
    const { container, state } = setup([span('a', null, 0, 1000, { events })]);
    expect(container.querySelectorAll('[data-span-event]')).toHaveLength(2);
    expect(container.querySelector('[data-span-event].border-destructive')).not.toBeNull();
    state.zoomTo(0, 150);
    return Promise.resolve().then(() => {
      expect(container.querySelectorAll('[data-span-event]')).toHaveLength(1);
    });
  });

  it('marks critical spans only while the toggle is on', async () => {
    const { state } = setup([span('a', null, 0, 1000), span('b', 'a', 100, 800)]);
    expect(document.querySelectorAll('[data-critical]')).toHaveLength(0);
    state.criticalPathOn = true;
    await Promise.resolve();
    await screen.findByRole('button', { name: /op-a,/ });
    expect(document.querySelectorAll('[data-critical]').length).toBeGreaterThan(0);
    state.criticalPathOn = false;
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(document.querySelectorAll('[data-critical]')).toHaveLength(0);
  });

  it('outlines critical bars and fades the others while the critical path is on', async () => {
    const { state, container } = setup([
      span('a', null, 0, 1000),
      span('b', 'a', 100, 800),
      span('c', 'a', 300, 50, { status_code: 'ERROR' }),
    ]);
    expect(container.querySelectorAll('[data-faded]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-span-crit]')).toHaveLength(0);
    state.criticalPathOn = true;
    await new Promise((r) => setTimeout(r, 0));
    const crit = container.querySelectorAll<HTMLElement>('[data-span-crit]');
    const faded = container.querySelectorAll<HTMLElement>('[data-faded]');
    expect(crit.length).toBeGreaterThan(0);
    expect(faded.length).toBeGreaterThan(0);
    expect(crit[0].className).toContain('hsl(var(--foreground))');
    expect(faded[0].className).toContain('opacity-[0.45]');
    for (const row of rowEls()) {
      expect(row.querySelector('[data-span-crit]') !== null && row.querySelector('[data-faded]') !== null).toBe(false);
    }
  });

  it('moves keyboard focus with next and previous error when focus is in the waterfall', async () => {
    const { state } = setup([
      span('a', null, 0, 1000),
      span('b', 'a', 100, 200),
      span('c', 'a', 400, 200, { status_code: 'ERROR' }),
    ]);
    rowFor('a').focus();
    state.nextError();
    await new Promise((r) => setTimeout(r, 0));
    expect(state.selectedSpanId).toBe('c');
    expect(document.activeElement).toBe(rowFor('c'));
  });

  it('does not steal focus from the search input when jumping', async () => {
    const { state } = setup([span('a', null, 0, 1000), span('c', 'a', 400, 200, { status_code: 'ERROR' })]);
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    state.nextError();
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it('keeps a child that overflows its parent inside 0..100 percent', () => {
    const { container } = setup([span('a', null, 0, 1000), span('b', 'a', 800, 900), span('c', 'a', -300, 500)]);
    const bars = container.querySelectorAll<HTMLElement>('[data-span-bar]');
    expect(bars.length).toBe(3);
    for (const bar of bars) {
      const left = parseFloat(bar.style.left);
      const width = parseFloat(bar.style.width);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left + width).toBeLessThanOrEqual(100.0001);
    }
  });

  it('renders bars at minimum width for a zero duration trace', () => {
    const { container } = setup([span('a', null, 0, 0)]);
    const bar = container.querySelector<HTMLElement>('[data-span-bar]')!;
    expect(bar).not.toBeNull();
    expect(parseFloat(bar.style.width)).toBeGreaterThanOrEqual(0.5);
  });

  it('error spans use the destructive token', () => {
    const { container } = setup([span('a', null, 0, 500, { status_code: 'ERROR' })]);
    const bar = container.querySelector<HTMLElement>('[data-span-bar]')!;
    expect(bar.getAttribute('style')).toContain('--destructive');
  });

  it('Enter and Space select, a click keeps the selection and Escape clears it', async () => {
    const { state } = setup([span('a', null, 0, 500)]);
    await fireEvent.keyDown(rowFor('a'), { key: 'Enter' });
    expect(state.selectedSpanId).toBe('a');
    await fireEvent.click(rowFor('a'));
    await fireEvent.click(rowFor('a'));
    expect(state.selectedSpanId).toBe('a');
    expect(rowFor('a')).toHaveAttribute('aria-pressed', 'true');
    await fireEvent.keyDown(rowFor('a'), { key: 'Escape' });
    expect(state.selectedSpanId).toBeNull();
    await fireEvent.keyDown(rowFor('a'), { key: ' ' });
    expect(state.selectedSpanId).toBe('a');
  });

  it('arrow keys move focus and left on a leaf focuses the parent', async () => {
    setup([span('a', null, 0, 1000), span('b', 'a', 100, 200), span('c', 'a', 400, 200)]);
    rowFor('a').focus();
    await fireEvent.keyDown(rowFor('a'), { key: 'ArrowDown' });
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(rowFor('b'));
    await fireEvent.keyDown(rowFor('b'), { key: 'ArrowDown' });
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(rowFor('c'));
    await fireEvent.keyDown(rowFor('c'), { key: 'ArrowUp' });
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(rowFor('b'));
    await fireEvent.keyDown(rowFor('b'), { key: 'ArrowLeft' });
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(rowFor('a'));
  });

  it('left collapses an expanded parent and right expands it again', async () => {
    const { state } = setup([span('a', null, 0, 1000), span('b', 'a', 100, 200)]);
    await fireEvent.keyDown(rowFor('a'), { key: 'ArrowLeft' });
    expect(state.collapsed.has('a')).toBe(true);
    expect(rowEls()).toHaveLength(1);
    await fireEvent.keyDown(rowFor('a'), { key: 'ArrowRight' });
    expect(state.collapsed.has('a')).toBe(false);
    expect(rowEls()).toHaveLength(2);
  });

  it('renders a pinned column with the attrText of an object value and falls back to resource attributes', () => {
    const { state } = setup([
      span('a', null, 0, 1000, { attributes: { 'http.route': { path: '/x' } } }),
      span('b', 'a', 100, 200, { resource_attributes: { 'http.route': 'from-resource' } }),
    ]);
    expect(state.togglePin('http.route')).toBe(true);
    return Promise.resolve().then(async () => {
      expect(await screen.findByText('{"path":"/x"}')).toBeInTheDocument();
      expect(screen.getByText('from-resource')).toBeInTheDocument();
    });
  });

  it('dims rows that do not match the query and rows of other services', async () => {
    const { state } = setup([
      span('a', null, 0, 1000, { operation_name: 'checkout' }),
      span('b', 'a', 100, 200, { operation_name: 'other', service_name: 'db' }),
    ]);
    expect(document.querySelectorAll('[data-dim]')).toHaveLength(0);
    state.setQuery('checkout');
    await new Promise((r) => setTimeout(r, 0));
    const dimmed = document.querySelectorAll('[data-dim]');
    expect(dimmed).toHaveLength(1);
    expect(dimmed[0]).toBe(rowEls()[1]);
    state.setQuery('');
    state.serviceFilter = 'api';
    await new Promise((r) => setTimeout(r, 0));
    expect(document.querySelectorAll('[data-dim]')).toHaveLength(1);
  });

  it('marks a root whose parent is missing, unless told not to', () => {
    const spans = [span('a', 'ghost', 0, 1000)];
    const first = setup(spans);
    expect(screen.getByText('parent missing')).toBeInTheDocument();
    first.unmount();
    setup(spans, { showMissingParents: false });
    expect(screen.queryByText('parent missing')).toBeNull();
  });

  it('double click on a bar zooms to that span', async () => {
    const { state, container } = setup([span('a', null, 0, 1000), span('b', 'a', 200, 100)]);
    const bars = container.querySelectorAll<HTMLElement>('[data-span-bar]');
    await fireEvent.dblClick(bars[1]);
    expect(state.window.from).toBeCloseTo(200);
    expect(state.window.to).toBeCloseTo(300);
  });

  it('double click on the row lane zooms to the span of that row, bar or not', async () => {
    const { state } = setup([span('a', null, 0, 1000), span('b', 'a', 200, 100)]);
    const lanes = document.querySelectorAll<HTMLElement>('[data-span-row] [data-span-lane]');
    expect(lanes).toHaveLength(2);
    await fireEvent.dblClick(lanes[1]);
    expect(state.window.from).toBeCloseTo(200);
    expect(state.window.to).toBeCloseTo(300);
  });

  it('colors bars by service whatever the color mode, errors stay destructive', async () => {
    const { state, container } = setup([
      span('a', null, 0, 1000, { status_code: 'UNSET' }),
      span('e', 'a', 100, 400, { status_code: 'ERROR' }),
    ]);
    const bars = () => container.querySelectorAll<HTMLElement>('[data-span-bar]');
    expect(bars()[0].style.background).toContain('--trace-1');
    state.colorBy = 'kind';
    await Promise.resolve();
    expect(bars()[0].style.background).toContain('--trace-1');
    state.colorBy = 'status';
    await Promise.resolve();
    expect(bars()[0].style.background).toContain('--trace-1');
    expect(bars()[1].style.background).toContain('--destructive');
  });

  describe('pointer drag', () => {
    function lane() {
      const el = document.querySelector('[data-span-row] .cursor-crosshair') as HTMLElement;
      el.getBoundingClientRect = () => ({ left: 0, right: 400, width: 400, top: 0, bottom: 26, height: 26, x: 0, y: 0, toJSON() {} }) as DOMRect;
      return el;
    }
    const ptr = (type: string, init: Record<string, unknown>) =>
      new MouseEvent(type, { bubbles: true, button: 0, ...init }) as unknown as PointerEvent;

    it('drops the selection overlay on pointercancel without zooming', async () => {
      const { state } = setup([span('a', null, 0, 1000)]);
      const el = lane();
      const down = ptr('pointerdown', { clientX: 40 });
      Object.defineProperty(down, 'pointerType', { value: 'mouse' });
      await fireEvent(el, down);
      await fireEvent(window, ptr('pointermove', { clientX: 200 }));
      expect(screen.queryByTestId('zoom-selection')).not.toBeNull();
      await fireEvent(window, new Event('pointercancel'));
      expect(screen.queryByTestId('zoom-selection')).toBeNull();
      await fireEvent(window, ptr('pointerup', { clientX: 300 }));
      expect(state.window).toEqual({ from: 0, to: 1000 });
    });

    it('does not start a drag for touch', async () => {
      setup([span('a', null, 0, 1000)]);
      const down = ptr('pointerdown', { clientX: 40 });
      Object.defineProperty(down, 'pointerType', { value: 'touch' });
      await fireEvent(lane(), down);
      expect(screen.queryByTestId('zoom-selection')).toBeNull();
    });

    it('zooms on a mouse drag release', async () => {
      const { state } = setup([span('a', null, 0, 1000)]);
      const down = ptr('pointerdown', { clientX: 40 });
      Object.defineProperty(down, 'pointerType', { value: 'mouse' });
      await fireEvent(lane(), down);
      await fireEvent(window, ptr('pointerup', { clientX: 200 }));
      expect(state.window.from).toBeCloseTo(100);
      expect(state.window.to).toBeCloseTo(500);
    });
  });

  it('keeps a rendered row tabbable when the focused row scrolled out of the window', async () => {
    const spans = [span('root', null, 0, 5000)];
    for (let i = 0; i < 300; i++) spans.push(span(`c${i}`, 'root', i, 1, { operation_name: `op-${i}` }));
    setup(spans);
    rowEls()[2].focus();
    const scroller = screen.getByTestId('waterfall-scroll');
    scroller.scrollTop = 26 * 200;
    await fireEvent.scroll(scroller);
    await new Promise((r) => setTimeout(r, 0));
    const tabbable = rowEls().filter((r) => r.tabIndex === 0);
    expect(tabbable).toHaveLength(1);
  });
});
