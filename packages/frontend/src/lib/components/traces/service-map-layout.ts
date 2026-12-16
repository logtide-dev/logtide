/**
 * Layered left to right layout of the service map: callers on the left, the
 * services they call to their right. Pure and deterministic, so a reload or a
 * different input order never reshuffles the picture.
 */

export const MAP_NODE_WIDTH = 192;
export const MAP_NODE_HEIGHT = 60;
const COLUMN_GAP = 64;
const ROW_GAP = 20;
/** Vertical room an edge takes when it passes through a column without stopping. */
const LANE_HEIGHT = 8;
const GROUP_GAP = 48;
const PADDING = 16;
const SHELF_WIDTH = 1100;
const SWEEPS = 8;

export interface MapEdge {
  source: string;
  target: string;
}

export interface PlacedEdge<E extends MapEdge> {
  edge: E;
  /** SVG path from the source card to the target card. */
  path: string;
  /** Where the call count goes. */
  labelX: number;
  labelY: number;
}

export interface ServiceMapLayout<E extends MapEdge> {
  width: number;
  height: number;
  nodes: Map<string, { x: number; y: number }>;
  edges: PlacedEdge<E>[];
}

interface Cell {
  key: string;
  height: number;
  column: number;
  y: number;
  left: Cell[];
  right: Cell[];
}

interface Chain<E> {
  edge: E;
  /** The edge closes a cycle, so it runs right to left. */
  reversed: boolean;
  cells: Cell[];
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function groupsOf(names: string[], edges: MapEdge[]): string[][] {
  const near = new Map<string, string[]>(names.map((n) => [n, []]));
  for (const e of edges) {
    near.get(e.source)!.push(e.target);
    near.get(e.target)!.push(e.source);
  }
  const seen = new Set<string>();
  const groups: string[][] = [];
  for (const start of names) {
    if (seen.has(start)) continue;
    seen.add(start);
    const group = [start];
    for (let i = 0; i < group.length; i++) {
      for (const next of near.get(group[i])!) {
        if (seen.has(next)) continue;
        seen.add(next);
        group.push(next);
      }
    }
    groups.push(group.sort(compare));
  }
  return groups.sort((a, b) => b.length - a.length || compare(a[0], b[0]));
}

/** Topological order of the group without the edges that close a cycle. */
function orderWithoutCycles(names: string[], edges: MapEdge[]): { order: string[]; back: Set<MapEdge> } {
  const out = new Map<string, MapEdge[]>(names.map((n) => [n, []]));
  const net = new Map<string, number>(names.map((n) => [n, 0]));
  const incoming = new Map<string, number>(names.map((n) => [n, 0]));
  for (const e of edges) {
    out.get(e.source)!.push(e);
    net.set(e.source, net.get(e.source)! + 1);
    net.set(e.target, net.get(e.target)! - 1);
    incoming.set(e.target, incoming.get(e.target)! + 1);
  }
  const entryFirst = (a: string, b: string) =>
    Number(incoming.get(a)! > 0) - Number(incoming.get(b)! > 0) || net.get(b)! - net.get(a)! || compare(a, b);
  for (const list of out.values()) list.sort((a, b) => entryFirst(a.target, b.target));

  const state = new Map<string, 'open' | 'done'>();
  const back = new Set<MapEdge>();
  const finished: string[] = [];
  for (const root of [...names].sort(entryFirst)) {
    if (state.has(root)) continue;
    state.set(root, 'open');
    const stack = [{ name: root, next: 0 }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const edge = out.get(top.name)![top.next++];
      if (!edge) {
        state.set(top.name, 'done');
        finished.push(top.name);
        stack.pop();
      } else if (state.get(edge.target) === 'open') {
        back.add(edge);
      } else if (!state.has(edge.target)) {
        state.set(edge.target, 'open');
        stack.push({ name: edge.target, next: 0 });
      }
    }
  }
  return { order: finished.reverse(), back };
}

function stack(column: Cell[]): number {
  let y = 0;
  for (const cell of column) {
    cell.y = y;
    y += cell.height + ROW_GAP;
  }
  return Math.max(0, y - ROW_GAP);
}

function layoutGroup<E extends MapEdge>(names: string[], edges: E[]) {
  const { order, back } = orderWithoutCycles(names, edges);
  const column = new Map<string, number>(names.map((n) => [n, 0]));
  const forward = new Map<string, string[]>(names.map((n) => [n, []]));
  for (const e of edges) {
    const reversed = back.has(e);
    forward.get(reversed ? e.target : e.source)!.push(reversed ? e.source : e.target);
  }
  for (const name of order) {
    for (const next of forward.get(name)!) {
      column.set(next, Math.max(column.get(next)!, column.get(name)! + 1));
    }
  }

  const columns: Cell[][] = Array.from({ length: Math.max(...column.values()) + 1 }, () => []);
  const add = (key: string, height: number, at: number): Cell => {
    const cell: Cell = { key, height, column: at, y: 0, left: [], right: [] };
    columns[at].push(cell);
    return cell;
  };
  const cells = new Map(order.map((n) => [n, add(n, MAP_NODE_HEIGHT, column.get(n)!)]));
  const chains: Chain<E>[] = edges.map((edge, i) => {
    const reversed = back.has(edge);
    const from = cells.get(reversed ? edge.target : edge.source)!;
    const to = cells.get(reversed ? edge.source : edge.target)!;
    const chain = [from];
    for (let at = from.column + 1; at < to.column; at++) chain.push(add(`lane ${i}`, LANE_HEIGHT, at));
    chain.push(to);
    for (let k = 1; k < chain.length; k++) {
      chain[k - 1].right.push(chain[k]);
      chain[k].left.push(chain[k - 1]);
    }
    return { edge, reversed, cells: chain };
  });

  // Put every cell near the cells it connects to, one column at a time.
  const heights = columns.map(stack);
  const settle = (cellsOf: Cell[], side: 'left' | 'right') => {
    const middle = (c: Cell) => c.y + c.height / 2;
    const wanted = new Map(
      cellsOf.map((c) => [c, c[side].length ? c[side].reduce((s, n) => s + middle(n), 0) / c[side].length : middle(c)]),
    );
    cellsOf.sort((a, b) => wanted.get(a)! - wanted.get(b)!);
    const height = stack(cellsOf);
    const shift = (Math.max(...heights) - height) / 2;
    for (const c of cellsOf) c.y += shift;
  };
  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    if (sweep % 2 === 0) for (let i = 0; i < columns.length; i++) settle(columns[i], 'left');
    else for (let i = columns.length - 1; i >= 0; i--) settle(columns[i], 'right');
  }

  return {
    cells,
    chains,
    width: columns.length * MAP_NODE_WIDTH + (columns.length - 1) * COLUMN_GAP,
    height: Math.max(...heights),
  };
}

/** Spreads the edges of one side of a card along its height, in the order of the cards they reach. */
function ports<E>(chains: Chain<E>[], side: 'left' | 'right'): Map<Chain<E>, number> {
  const byCard = new Map<Cell, { chain: Chain<E>; towards: Cell }[]>();
  for (const chain of chains) {
    const n = chain.cells.length;
    const card = side === 'right' ? chain.cells[0] : chain.cells[n - 1];
    const towards = side === 'right' ? chain.cells[1] : chain.cells[n - 2];
    byCard.set(card, [...(byCard.get(card) ?? []), { chain, towards }]);
  }
  const result = new Map<Chain<E>, number>();
  for (const [card, list] of byCard) {
    list.sort((a, b) => a.towards.y - b.towards.y);
    list.forEach(({ chain }, i) => result.set(chain, card.y + (card.height * (i + 1)) / (list.length + 1)));
  }
  return result;
}

export function layoutServiceMap<E extends MapEdge>(serviceNames: string[], allEdges: E[]): ServiceMapLayout<E> {
  const names = [...new Set(serviceNames)].sort(compare);
  const known = new Set(names);
  const edges = allEdges
    .filter((e) => e.source !== e.target && known.has(e.source) && known.has(e.target))
    .sort((a, b) => compare(a.source, b.source) || compare(a.target, b.target));
  const result: ServiceMapLayout<E> = { width: 0, height: 0, nodes: new Map(), edges: [] };

  // Groups that never call each other fill rows, the largest first.
  let x = PADDING;
  let y = PADDING;
  let rowHeight = 0;
  for (const group of groupsOf(names, edges)) {
    const members = new Set(group);
    const g = layoutGroup(group, edges.filter((e) => members.has(e.source)));
    if (x > PADDING && x + g.width > SHELF_WIDTH) {
      x = PADDING;
      y += rowHeight + GROUP_GAP;
      rowHeight = 0;
    }
    const columnX = (column: number) => x + column * (MAP_NODE_WIDTH + COLUMN_GAP);
    for (const [name, cell] of g.cells) result.nodes.set(name, { x: columnX(cell.column), y: y + cell.y });

    const leaving = ports(g.chains, 'right');
    const arriving = ports(g.chains, 'left');
    for (const chain of g.chains) {
      const last = chain.cells.length - 1;
      // Each card or lane the edge touches, as the two ends of a horizontal piece.
      const points: { x: number; y: number }[] = [];
      chain.cells.forEach((cell, i) => {
        const left = columnX(cell.column);
        const at = y + (i === 0 ? leaving.get(chain)! : i === last ? arriving.get(chain)! : cell.y + cell.height / 2);
        if (i > 0) points.push({ x: left, y: at });
        if (i < last) points.push({ x: left + MAP_NODE_WIDTH, y: at });
      });
      if (chain.reversed) points.reverse();
      let path = `M${points[0].x},${points[0].y}`;
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        const bend = (b.x - a.x) / 2;
        path += i % 2 === 1 ? ` C${a.x + bend},${a.y} ${b.x - bend},${b.y} ${b.x},${b.y}` : ` L${b.x},${b.y}`;
      }
      result.edges.push({
        edge: chain.edge,
        path,
        labelX: (points[0].x + points[1].x) / 2,
        labelY: (points[0].y + points[1].y) / 2,
      });
    }
    result.width = Math.max(result.width, x + g.width + PADDING);
    result.height = Math.max(result.height, y + g.height + PADDING);
    x += g.width + GROUP_GAP;
    rowHeight = Math.max(rowHeight, g.height);
  }
  return result;
}
