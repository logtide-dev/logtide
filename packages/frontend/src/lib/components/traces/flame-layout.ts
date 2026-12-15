import type { SpanNode } from '$lib/utils/trace-tree';
import type { SpanTiming } from '$lib/utils/trace-analysis';

export interface FlameBlock {
  id: string;
  depth: number;
  leftPct: number;
  widthPct: number;
  /** True when the block is wide enough to carry its own text. */
  label: boolean;
}

/** Blocks narrower than this are not rendered. */
export const MIN_BLOCK_PX = 2;
/** Blocks at least this wide get a text label. */
export const LABEL_MIN_PX = 60;

interface Candidate extends FlameBlock {
  start: number;
  px: number;
}

/** True when `a` should win a pixel over `b`: widest, then earliest start, then span id. */
function beats(a: Candidate, b: Candidate): boolean {
  if (a.px !== b.px) return a.px > b.px;
  if (a.start !== b.start) return a.start < b.start;
  return a.id < b.id;
}

/**
 * Blocks of the flame graph: one per span, laid out on the shared time window.
 * `win` is in ms offsets from `traceStart`; `timings` is the only source of span start and
 * end (a span missing from it is skipped); `depthRange.end` is exclusive.
 *
 * Only blocks that intersect the window, fall in the depth range and are at least 2px wide
 * at `widthPx` are returned. Within one depth at most one block starts at each integer
 * pixel (the widest wins, then earliest start, then id), so a row never holds more than
 * `widthPx` blocks. Ordered by depth then start. A zero-width window lays every span out
 * full width.
 */
export function flameBlocks(
  roots: SpanNode[],
  win: { from: number; to: number },
  traceStart: number,
  widthPx: number,
  depthRange: { start: number; end: number },
  timings: Map<string, SpanTiming>
): FlameBlock[] {
  if (!(widthPx > 0) || !(win.to >= win.from)) return [];
  const span = win.to - win.from;

  const best = new Map<number, Map<number, Candidate>>();
  const seen = new Set<string>();
  const go = (nodes: SpanNode[]) => {
    for (const node of nodes) {
      if (seen.has(node.span_id)) continue;
      seen.add(node.span_id);
      if (node.depth >= depthRange.end) continue;
      const timing = timings.get(node.span_id);
      if (timing && node.depth >= depthRange.start) {
        let candidate: Candidate | null = null;
        if (span === 0) {
          if (widthPx >= MIN_BLOCK_PX) {
            candidate = { id: node.span_id, depth: node.depth, leftPct: 0, widthPct: 100, label: widthPx >= LABEL_MIN_PX, start: timing.start, px: widthPx };
          }
        } else {
          const from = Math.max(timing.start - traceStart, win.from);
          const to = Math.min(timing.end - traceStart, win.to);
          const px = ((to - from) / span) * widthPx;
          if (to > from && px >= MIN_BLOCK_PX) {
            candidate = {
              id: node.span_id,
              depth: node.depth,
              leftPct: ((from - win.from) / span) * 100,
              widthPct: ((to - from) / span) * 100,
              label: px >= LABEL_MIN_PX,
              start: timing.start,
              px,
            };
          }
        }
        if (candidate) {
          let row = best.get(node.depth);
          if (!row) best.set(node.depth, (row = new Map()));
          const pixel = Math.floor((candidate.leftPct / 100) * widthPx);
          const current = row.get(pixel);
          if (!current || beats(candidate, current)) row.set(pixel, candidate);
        }
      }
      go(node.children);
    }
  };
  go(roots);

  const out: Candidate[] = [];
  for (const row of best.values()) for (const c of row.values()) out.push(c);
  out.sort((a, b) => a.depth - b.depth || a.start - b.start || (a.id < b.id ? -1 : 1));
  return out.map(({ start: _start, px: _px, ...block }) => block);
}
