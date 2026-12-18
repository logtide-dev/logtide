import { describe, it, expect } from 'vitest';
import { MAP_NODE_HEIGHT, MAP_NODE_WIDTH, layoutServiceMap } from './service-map-layout';

const edge = (source: string, target: string) => ({ source, target });

describe('layoutServiceMap', () => {
  it('puts callers to the left of what they call', () => {
    const { nodes } = layoutServiceMap(['db', 'api', 'web'], [edge('web', 'api'), edge('api', 'db'), edge('web', 'db')]);
    expect(nodes.get('web')!.x).toBeLessThan(nodes.get('api')!.x);
    expect(nodes.get('api')!.x).toBeLessThan(nodes.get('db')!.x);
  });

  it('does not depend on the input order', () => {
    const edges = [edge('web', 'api'), edge('api', 'db'), edge('api', 'cache'), edge('db', 'api')];
    const a = layoutServiceMap(['web', 'api', 'db', 'cache'], edges);
    const b = layoutServiceMap(['cache', 'db', 'web', 'api'], [...edges].reverse());
    expect([...a.nodes].sort()).toEqual([...b.nodes].sort());
    expect(a.edges).toEqual(b.edges);
  });

  it('keeps every card inside the box and off the others, with cycles and separate groups', () => {
    const names = Array.from({ length: 14 }, (_, i) => `svc ${i} "q" ü`);
    const edges = names.slice(0, 8).flatMap((n, i) => [edge(n, names[(i + 1) % 8]), edge(n, names[(i + 3) % 8])]);
    const { nodes, edges: placed, width, height } = layoutServiceMap(names, edges);
    expect(nodes.size).toBe(14);
    expect(placed).toHaveLength(16);
    const boxes = [...nodes.values()];
    boxes.forEach((a, i) => {
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.y).toBeGreaterThanOrEqual(0);
      expect(a.x + MAP_NODE_WIDTH).toBeLessThanOrEqual(width);
      expect(a.y + MAP_NODE_HEIGHT).toBeLessThanOrEqual(height);
      for (const b of boxes.slice(i + 1)) {
        expect(Math.abs(a.x - b.x) >= MAP_NODE_WIDTH || Math.abs(a.y - b.y) >= MAP_NODE_HEIGHT).toBe(true);
      }
    });
    for (const e of placed) expect(e.path).not.toMatch(/NaN|undefined/);
  });

  it('draws a call back from the callee to the caller, starting at the callee', () => {
    const { nodes, edges } = layoutServiceMap(['a', 'b', 'root'], [edge('root', 'a'), edge('a', 'b'), edge('b', 'a')]);
    const back = edges.find((e) => e.edge.source === 'b')!;
    expect(back.path.startsWith(`M${nodes.get('b')!.x},`)).toBe(true);
    expect(back.path).toContain(` ${nodes.get('a')!.x + MAP_NODE_WIDTH},`);
  });

  it('ignores self calls and edges to unknown services, and takes an empty map', () => {
    expect(layoutServiceMap(['a'], [edge('a', 'a'), edge('a', 'ghost')]).edges).toEqual([]);
    expect(layoutServiceMap([], []).nodes.size).toBe(0);
  });
});
