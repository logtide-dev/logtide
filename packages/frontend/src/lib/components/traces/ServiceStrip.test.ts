import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import type { SpanRecord } from '$lib/api/traces';
import ServiceStrip from './ServiceStrip.svelte';
import { createTraceViewState } from './trace-view-state.svelte';

const T0 = Date.parse('2026-10-22T10:00:00.000Z');

function span(id: string, parent: string | null, offsetMs: number, durMs: number, service: string): SpanRecord {
  return {
    span_id: id,
    trace_id: 't1',
    parent_span_id: parent,
    service_name: service,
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
  };
}

// api self 250 (1000 - 750), db 750 -> 25% / 75%
function setup() {
  const spans = [span('a', null, 0, 1000, 'api'), span('b', 'a', 100, 750, 'db')];
  const state = createTraceViewState({
    spans: () => spans,
    trace: () => null,
    total: () => spans.length,
    projectId: () => 'p1',
  });
  render(ServiceStrip, { state });
  return state;
}

beforeEach(() => localStorage.clear());

describe('ServiceStrip', () => {
  it('sizes each segment by its share', () => {
    const state = setup();
    const segs = screen.getAllByTestId('strip-segment');
    expect(segs).toHaveLength(2);
    state.shares.forEach((share, i) => {
      expect(segs[i].style.width).toBe(`${share.percent}%`);
    });
    expect(state.shares.map((s) => s.service)).toEqual(['db', 'api']);
  });

  it('lists service, time and percent in the legend', () => {
    setup();
    const db = screen.getByRole('button', { name: /^db 750ms 75\.0%/ });
    expect(db).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^api 250ms 25\.0%/ })).toBeInTheDocument();
  });

  it('keeps the segments out of the tab order, the legend entries are the keyboard path', () => {
    setup();
    for (const seg of screen.getAllByTestId('strip-segment')) expect(seg).toHaveAttribute('tabindex', '-1');
    expect(screen.getByRole('button', { name: /^api 250ms/ })).not.toHaveAttribute('tabindex', '-1');
  });

  it('sets and clears the service filter from a segment or a legend entry', async () => {
    const state = setup();
    const seg = screen.getAllByTestId('strip-segment')[0];
    await fireEvent.click(seg);
    expect(state.serviceFilter).toBe('db');
    expect(seg).toHaveAttribute('aria-pressed', 'true');
    await fireEvent.click(seg);
    expect(state.serviceFilter).toBeNull();

    await fireEvent.click(screen.getByRole('button', { name: /^api 250ms/ }));
    expect(state.serviceFilter).toBe('api');
    await fireEvent.click(screen.getByRole('button', { name: /^db 750ms/ }));
    expect(state.serviceFilter).toBe('db');
  });
});

describe('project-wide colors', () => {
  function colorOf(spans: SpanRecord[], service: string): string {
    const state = createTraceViewState({
      spans: () => spans,
      trace: () => null,
      total: () => spans.length,
      projectId: () => 'p1',
      projectServices: () => ['api', 'cache', 'db'],
    });
    const { container, unmount } = render(ServiceStrip, { state });
    const dot = Array.from(container.querySelectorAll<HTMLElement>('i[style]')).find((el) =>
      (el.parentElement?.textContent ?? '').includes(service)
    );
    const color = dot?.style.background ?? '';
    unmount();
    return color;
  }

  it('colors a service the same in two traces with different service sets', () => {
    const one = [span('a', null, 0, 1000, 'api'), span('b', 'a', 100, 750, 'db')];
    const two = [span('a', null, 0, 1000, 'cache'), span('b', 'a', 100, 750, 'db')];
    const first = colorOf(one, 'db');
    expect(first).toContain('--trace-3');
    expect(colorOf(two, 'db')).toBe(first);
  });
});
