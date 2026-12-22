// ECharts does not make room for a legend that wraps: the grid has to.
// The widths are estimates for the 12px legend text, on the generous side.
const MARKER = 30;
const CHAR = 6.5;
const GAP = 10;
const PADDING = 10;
const ROW = 24;

/** Bottom space in pixels for a legend with these labels in a chart this wide. */
export function legendSpace(labels: string[], width: number): number {
  let rows = 1;
  let used = 0;
  for (const label of labels) {
    const item = MARKER + label.length * CHAR;
    if (width > 0 && used > 0 && used + GAP + item > width - PADDING) {
      rows += 1;
      used = item;
    } else {
      used += (used > 0 ? GAP : 0) + item;
    }
  }
  return 8 + rows * ROW;
}
