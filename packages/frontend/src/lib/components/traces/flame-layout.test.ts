import { describe, it, expect } from 'vitest';
import type { SpanNode } from '$lib/utils/trace-tree';
import { flameBlocks } from './flame-layout';

const T0 = Date.parse('2026-10-22T10:00:00.000Z');
const ALL = { start: 0, end: 1000 };

function node(id: string, depth: number, offsetMs: number, durMs: number, children: SpanNode[] = []): SpanNode {
  return {
    span_id: id,
    trace_id: 't1',
    parent_span_id: null,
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
    children,
    depth,
  };
}

describe('flameBlocks', () => {
  it('positions a block as a percentage of the window', () => {
    const roots = [node('a', 0, 100, 200)];
    const [b] = flameBlocks(roots, { from: 0, to: 1000 }, T0, 1000, ALL);
    expect(b).toMatchObject({ id: 'a', depth: 0, leftPct: 10, widthPct: 20, label: true });
  });

  it('skips blocks under 2px wide and keeps 2px ones', () => {
    const roots = [node('thin', 0, 0, 1), node('ok', 0, 10, 2)];
    const ids = flameBlocks(roots, { from: 0, to: 1000 }, T0, 1000, ALL).map((b) => b.id);
    expect(ids).toEqual(['ok']);
  });

  it('labels only blocks at least 60px wide', () => {
    const roots = [node('a', 0, 0, 59), node('b', 0, 100, 60)];
    const out = flameBlocks(roots, { from: 0, to: 1000 }, T0, 1000, ALL);
    expect(out.find((b) => b.id === 'a')!.label).toBe(false);
    expect(out.find((b) => b.id === 'b')!.label).toBe(true);
  });

  it('skips spans outside the window and clips the ones that cross it', () => {
    const roots = [node('before', 0, 0, 100), node('cross', 0, 400, 300), node('after', 0, 900, 100)];
    const out = flameBlocks(roots, { from: 500, to: 800 }, T0, 1000, ALL);
    expect(out.map((b) => b.id)).toEqual(['cross']);
    expect(out[0].leftPct).toBe(0);
    expect(out[0].widthPct).toBeCloseTo(66.667, 2);
  });

  it('widens blocks when zoomed in', () => {
    const roots = [node('a', 0, 0, 1)];
    expect(flameBlocks(roots, { from: 0, to: 1000 }, T0, 1000, ALL)).toHaveLength(0);
    expect(flameBlocks(roots, { from: 0, to: 10 }, T0, 1000, ALL)).toHaveLength(1);
  });

  it('filters by depth range, end exclusive', () => {
    const roots = [node('a', 0, 0, 500, [node('b', 1, 0, 400, [node('c', 2, 0, 300)])])];
    const ids = (r: { start: number; end: number }) =>
      flameBlocks(roots, { from: 0, to: 1000 }, T0, 1000, r).map((b) => b.id);
    expect(ids({ start: 1, end: 2 })).toEqual(['b']);
    expect(ids({ start: 0, end: 3 })).toEqual(['a', 'b', 'c']);
  });

  it('orders by depth, then start', () => {
    const roots = [node('a', 0, 0, 900, [node('late', 1, 500, 100), node('early', 1, 100, 100)]), node('r2', 0, 0, 800)];
    const ids = flameBlocks(roots, { from: 0, to: 1000 }, T0, 1000, ALL).map((b) => b.id);
    expect(ids).toEqual(['a', 'r2', 'early', 'late']);
  });

  it('returns nothing for an empty window or zero width', () => {
    const roots = [node('a', 0, 0, 500)];
    expect(flameBlocks(roots, { from: 100, to: 100 }, T0, 1000, ALL)).toEqual([]);
    expect(flameBlocks(roots, { from: 0, to: 1000 }, T0, 0, ALL)).toEqual([]);
  });

  it('survives a cyclic tree', () => {
    const a = node('a', 0, 0, 500);
    a.children.push(a);
    expect(flameBlocks([a], { from: 0, to: 1000 }, T0, 1000, ALL)).toHaveLength(1);
  });

  it('keeps 20000 spans at fit zoom under 5000 blocks', () => {
    const kids: SpanNode[] = [];
    for (let i = 0; i < 20000; i++) kids.push(node(`s${i}`, 1, (i * 100000) / 20000, i % 10 === 0 ? 40 : 1));
    const roots = [node('root', 0, 0, 100000, kids)];
    const out = flameBlocks(roots, { from: 0, to: 100000 }, T0, 1000, { start: 0, end: 50 });
    expect(out.length).toBeLessThan(5000);
    expect(out.length).toBeGreaterThan(0);
  });
});
