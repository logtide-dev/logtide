import { describe, it, expect, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import type { SpanRecord } from '$lib/api/traces';
import TraceMinimap from './TraceMinimap.svelte';
import { createTraceViewState } from './trace-view-state.svelte';

if (typeof PointerEvent === 'undefined') {
  (globalThis as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = class extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
    }
  } as unknown as typeof MouseEvent;
}

const T0 = Date.parse('2026-10-22T10:00:00.000Z');

function span(id: string, offsetMs: number, durMs: number, extra: Partial<SpanRecord> = {}): SpanRecord {
  return {
    span_id: id,
    trace_id: 't1',
    parent_span_id: id === 'root' ? null : 'root',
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
  const result = render(TraceMinimap, { state });
  const track = result.container.querySelector<HTMLElement>('[data-minimap]')!;
  track.getBoundingClientRect = () => ({ width: 400, height: 34, left: 0, top: 0, right: 400, bottom: 34, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const win = result.container.querySelector<HTMLElement>('[data-minimap-window]')!;
  const handle = (side: string) => result.container.querySelector<HTMLElement>(`[data-minimap-handle="${side}"]`)!;
  return { state, container: result.container, win, handle };
}

const SMALL = [span('root', 0, 1000), span('a', 100, 200), span('b', 400, 200)];
const ptr = (type: string, x: number) => new PointerEvent(type, { clientX: x, pointerId: 1, bubbles: true });

beforeEach(() => {
  localStorage.clear();
});

describe('TraceMinimap', () => {
  it('window left and width reflect the state window', async () => {
    const { state, win } = setup(SMALL);
    expect(win.style.left).toBe('0%');
    expect(win.style.width).toBe('100%');
    state.zoomTo(250, 750);
    await Promise.resolve();
    expect(win.style.left).toBe('25%');
    expect(win.style.width).toBe('50%');
  });

  it('dragging the window by half the track shifts from by half the duration', async () => {
    const { state, win } = setup(SMALL);
    state.zoomTo(0, 250);
    await Promise.resolve();
    await fireEvent(win, ptr('pointerdown', 10));
    await fireEvent(win, ptr('pointermove', 210));
    expect(state.window.from).toBeCloseTo(500);
    expect(state.window.to).toBeCloseTo(750);
    await fireEvent(win, ptr('pointerup', 210));
    await fireEvent(win, ptr('pointermove', 10));
    expect(state.window.from).toBeCloseTo(500);
  });

  it('resizing by a handle never inverts the window', async () => {
    const { state, handle } = setup(SMALL);
    state.zoomTo(200, 400);
    await Promise.resolve();
    const left = handle('left');
    await fireEvent(left, ptr('pointerdown', 80));
    await fireEvent(left, ptr('pointermove', 380));
    expect(state.window.from).toBeLessThan(state.window.to);
    expect(state.window.to).toBeCloseTo(400);
    await fireEvent(left, ptr('pointerup', 380));
    const right = handle('right');
    await fireEvent(right, ptr('pointerdown', 160));
    await fireEvent(right, ptr('pointermove', 0));
    expect(state.window.from).toBeLessThan(state.window.to);
  });

  it('arrow keys pan by 10 percent of the window width', async () => {
    const { state, win } = setup(SMALL);
    state.zoomTo(200, 600);
    await Promise.resolve();
    await fireEvent.keyDown(win, { key: 'ArrowRight' });
    expect(state.window.from).toBeCloseTo(240);
    await fireEvent.keyDown(win, { key: 'ArrowLeft' });
    expect(state.window.from).toBeCloseTo(200);
  });

  it('renders at most 2000 lines for 5000 spans and keeps error spans', () => {
    const spans = [span('root', 0, 5000)];
    for (let i = 0; i < 4999; i++) {
      spans.push(span(`s${i}`, i, 1, i % 500 === 0 ? { status_code: 'ERROR' } : {}));
    }
    const { container } = setup(spans);
    const lines = container.querySelectorAll('[data-minimap-line]');
    expect(lines.length).toBeLessThanOrEqual(2000);
    expect(lines.length).toBeGreaterThan(1900);
    const errors = spans.filter((s) => s.status_code === 'ERROR').length;
    const red = Array.from(lines).filter((l) => (l as HTMLElement).style.background.includes('destructive')).length;
    expect(red).toBe(errors);
  });

  it('renders one line per span below the cap', () => {
    const { container } = setup(SMALL);
    expect(container.querySelectorAll('[data-minimap-line]')).toHaveLength(3);
  });
  it('draws a 20,000 deep chain without overflowing the stack', () => {
    const spans: SpanRecord[] = [];
    for (let i = 0; i < 20_000; i++) {
      spans.push(span(`d${i}`, i, 1, { parent_span_id: i === 0 ? null : `d${i - 1}` }));
    }
    const { container } = setup(spans);
    const lines = container.querySelectorAll('[data-minimap-line]');
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(2000);
  });
});
