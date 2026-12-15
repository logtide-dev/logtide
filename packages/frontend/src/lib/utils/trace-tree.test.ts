import { describe, it, expect } from 'vitest';
import {
  buildSpanTree,
  flattenTree,
  serviceColorVar,
  serviceColorToken,
  getSpanLeft,
  getSpanWidth,
  type SpanNode,
} from './trace-tree';
import type { SpanRecord } from '$lib/api/traces';

// Minimal SpanRecord factory
function makeSpan(
  overrides: Partial<SpanRecord> & { span_id: string; service_name: string }
): SpanRecord {
  return {
    trace_id: 'trace-1',
    parent_span_id: null,
    operation_name: 'op',
    start_time: new Date(1000).toISOString(),
    end_time: new Date(2000).toISOString(),
    duration_ms: 1000,
    kind: 'INTERNAL',
    status_code: 'OK',
    status_message: null,
    attributes: null,
    events: null,
    links: null,
    resource_attributes: null,
    scope_name: null,
    scope_version: null,
    ...overrides,
  };
}

describe('buildSpanTree', () => {
  it('builds a parent-child tree', () => {
    const spans: SpanRecord[] = [
      makeSpan({ span_id: 'root', service_name: 'svc-a', start_time: new Date(1000).toISOString() }),
      makeSpan({ span_id: 'child1', parent_span_id: 'root', service_name: 'svc-b', start_time: new Date(1100).toISOString() }),
      makeSpan({ span_id: 'child2', parent_span_id: 'root', service_name: 'svc-c', start_time: new Date(1200).toISOString() }),
    ];
    const tree = buildSpanTree(spans);
    expect(tree).toHaveLength(1);
    expect(tree[0].span_id).toBe('root');
    expect(tree[0].depth).toBe(0);
    expect(tree[0].children).toHaveLength(2);
    expect(tree[0].children[0].span_id).toBe('child1');
    expect(tree[0].children[0].depth).toBe(1);
    expect(tree[0].children[1].span_id).toBe('child2');
    expect(tree[0].children[1].depth).toBe(1);
  });

  it('treats span with unknown parent_span_id as root (orphan-as-root)', () => {
    const spans: SpanRecord[] = [
      makeSpan({ span_id: 'orphan', parent_span_id: 'non-existent-parent', service_name: 'svc-a' }),
    ];
    const tree = buildSpanTree(spans);
    expect(tree).toHaveLength(1);
    expect(tree[0].span_id).toBe('orphan');
    expect(tree[0].depth).toBe(0);
  });

  it('sorts root spans by start time', () => {
    const spans: SpanRecord[] = [
      makeSpan({ span_id: 'b', service_name: 'svc', start_time: new Date(2000).toISOString() }),
      makeSpan({ span_id: 'a', service_name: 'svc', start_time: new Date(1000).toISOString() }),
    ];
    const tree = buildSpanTree(spans);
    expect(tree[0].span_id).toBe('a');
    expect(tree[1].span_id).toBe('b');
  });

  it('sorts children by start time', () => {
    const spans: SpanRecord[] = [
      makeSpan({ span_id: 'root', service_name: 'svc', start_time: new Date(1000).toISOString() }),
      makeSpan({ span_id: 'c2', parent_span_id: 'root', service_name: 'svc', start_time: new Date(1300).toISOString() }),
      makeSpan({ span_id: 'c1', parent_span_id: 'root', service_name: 'svc', start_time: new Date(1100).toISOString() }),
    ];
    const tree = buildSpanTree(spans);
    expect(tree[0].children[0].span_id).toBe('c1');
    expect(tree[0].children[1].span_id).toBe('c2');
  });

  it('computes depth for nested spans', () => {
    const spans: SpanRecord[] = [
      makeSpan({ span_id: 'root', service_name: 'svc', start_time: new Date(1000).toISOString() }),
      makeSpan({ span_id: 'child', parent_span_id: 'root', service_name: 'svc', start_time: new Date(1100).toISOString() }),
      makeSpan({ span_id: 'grandchild', parent_span_id: 'child', service_name: 'svc', start_time: new Date(1200).toISOString() }),
    ];
    const tree = buildSpanTree(spans);
    expect(tree[0].depth).toBe(0);
    expect(tree[0].children[0].depth).toBe(1);
    expect(tree[0].children[0].children[0].depth).toBe(2);
  });
});

describe('flattenTree', () => {
  function makeTree(): SpanNode[] {
    const child: SpanNode = {
      ...makeSpan({ span_id: 'child', parent_span_id: 'root', service_name: 'svc' }),
      children: [],
      depth: 1,
    };
    const root: SpanNode = {
      ...makeSpan({ span_id: 'root', service_name: 'svc' }),
      children: [child],
      depth: 0,
    };
    return [root];
  }

  it('includes all nodes when all are expanded', () => {
    const tree = makeTree();
    const expanded = new Set(['root', 'child']);
    const flat = flattenTree(tree, expanded);
    expect(flat.map(n => n.span_id)).toEqual(['root', 'child']);
  });

  it('excludes children of collapsed spans', () => {
    const tree = makeTree();
    const expanded = new Set<string>(); // root is collapsed
    const flat = flattenTree(tree, expanded);
    expect(flat.map(n => n.span_id)).toEqual(['root']);
  });

  it('always includes root-level spans regardless of expanded set', () => {
    const tree = makeTree();
    const expanded = new Set<string>();
    const flat = flattenTree(tree, expanded);
    expect(flat[0].span_id).toBe('root');
  });
});

describe('getSpanLeft', () => {
  it('returns correct left percentage for span at 25% of window', () => {
    const traceStart = 1000;
    const traceDuration = 1000;
    const span = makeSpan({ span_id: 'x', service_name: 'svc', start_time: new Date(1250).toISOString() });
    const left = getSpanLeft(span, traceStart, traceDuration);
    expect(left).toBeCloseTo(25);
  });

  it('returns 0 when traceDuration is 0 (zero-duration safety)', () => {
    const span = makeSpan({ span_id: 'x', service_name: 'svc', start_time: new Date(1000).toISOString() });
    expect(getSpanLeft(span, 1000, 0)).toBe(0);
  });
});

describe('getSpanWidth', () => {
  it('returns correct width percentage for span covering 50% of window', () => {
    const traceDuration = 1000;
    const span = makeSpan({ span_id: 'x', service_name: 'svc', duration_ms: 500 });
    const width = getSpanWidth(span, traceDuration);
    expect(width).toBeCloseTo(50);
  });

  it('returns 100 when traceDuration is 0 (zero-duration safety)', () => {
    const span = makeSpan({ span_id: 'x', service_name: 'svc', duration_ms: 0 });
    expect(getSpanWidth(span, 0)).toBe(100);
  });

  it('returns at least 0.5 for very short spans', () => {
    const span = makeSpan({ span_id: 'x', service_name: 'svc', duration_ms: 1 });
    const width = getSpanWidth(span, 1000000);
    expect(width).toBeGreaterThanOrEqual(0.5);
  });

  it('returns correct width for span at 25%-75% of window', () => {
    // span starts at 25% and ends at 75%: duration = 50% of total
    const traceDuration = 1000;
    const span = makeSpan({ span_id: 'x', service_name: 'svc', duration_ms: 500 });
    const width = getSpanWidth(span, traceDuration);
    expect(width).toBeCloseTo(50);
  });
});

describe('serviceColorVar', () => {
  const services = ['a', 'b', 'c'];

  it('returns a token based hsl colour', () => {
    expect(serviceColorVar('a', services)).toMatch(/^hsl\(var\(--[a-z-]+\)\)$/);
  });

  it('is stable per service and distinct for the first services', () => {
    expect(serviceColorVar('b', services)).toBe(serviceColorVar('b', services));
    expect(new Set(services.map((s) => serviceColorVar(s, services))).size).toBe(3);
  });

  it('gives the first eight services distinct colors and keeps one violet', () => {
    const eight = Array.from({ length: 8 }, (_, i) => `s${i}`);
    const colors = eight.map((s) => serviceColorVar(s, eight));
    expect(new Set(colors).size).toBe(8);
    for (const c of colors) expect(c).toMatch(/^hsl\(var\(--[a-z-]+\)( \/ 0\.6)?\)$/);
    const tokens = eight.map((s) => serviceColorToken(s, eight));
    expect(tokens.includes('--primary') && tokens.includes('--critical')).toBe(false);
    expect(colors.slice(0, 4).every((c) => !c.includes('/'))).toBe(true);
    expect(colors.slice(4).every((c) => c.includes('/ 0.6'))).toBe(true);
  });

  it('cycles when there are more services than tokens', () => {
    const many = Array.from({ length: 12 }, (_, i) => `svc-${i}`);
    const colors = many.map((s) => serviceColorVar(s, many));
    expect(colors[0]).toBe(colors[8]);
    expect(serviceColorVar('unknown', many)).toMatch(/^hsl\(var\(--/);
  });
});

describe('buildSpanTree cyclic parents', () => {
  it('turns a two span cycle into roots instead of looping', () => {
    const tree = buildSpanTree([
      makeSpan({ span_id: 'a', parent_span_id: 'b', service_name: 's' }),
      makeSpan({ span_id: 'b', parent_span_id: 'a', service_name: 's' }),
    ]);
    expect(tree.map((n) => n.span_id).sort()).toEqual(['a', 'b']);
    expect(tree.every((n) => n.children.length === 0 && n.depth === 0)).toBe(true);
  });

  it('turns a self parent into a root', () => {
    const tree = buildSpanTree([makeSpan({ span_id: 'a', parent_span_id: 'a', service_name: 's' })]);
    expect(tree).toHaveLength(1);
    expect(tree[0].depth).toBe(0);
  });

  it('keeps a span hanging off a cycle as a child with the right depth', () => {
    const tree = buildSpanTree([
      makeSpan({ span_id: 'c', parent_span_id: 'a', service_name: 's' }),
      makeSpan({ span_id: 'a', parent_span_id: 'b', service_name: 's' }),
      makeSpan({ span_id: 'b', parent_span_id: 'a', service_name: 's' }),
    ]);
    const a = tree.find((n) => n.span_id === 'a')!;
    expect(a.children.map((n) => n.span_id)).toEqual(['c']);
    expect(a.children[0].depth).toBe(1);
  });

  it('sets depth correctly when a child is listed before its parent', () => {
    const tree = buildSpanTree([
      makeSpan({ span_id: 'g', parent_span_id: 'p', service_name: 's' }),
      makeSpan({ span_id: 'p', parent_span_id: 'r', service_name: 's' }),
      makeSpan({ span_id: 'r', service_name: 's' }),
    ]);
    expect(tree[0].children[0].children[0].depth).toBe(2);
  });
});
