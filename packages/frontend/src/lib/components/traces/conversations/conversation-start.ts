/**
 * When a conversation started, as the list showed it. Finding the turns reads
 * the spans of the whole range, so opening a conversation from the list starts
 * from its own beginning instead. Only the start is kept: turns that arrive
 * after the list was read still show.
 */
const starts = new Map<string, { listFrom: string; firstAt: string }>();
const MAX_STARTS = 500;

/**
 * A conversation is one per id across the projects read: the key is the id
 * with the projects it spans (the row's `projectIds`, which the detail link
 * carries), so the same id read over other projects never borrows this start.
 */
const keyOf = (projectIds: string[], id: string) => JSON.stringify([[...new Set(projectIds)].sort(), id]);

export function rememberStarts(listFrom: string, rows: { id: string; firstAt: string; projectIds: string[] }[]): void {
  if (starts.size + rows.length > MAX_STARTS) starts.clear();
  for (const row of rows) starts.set(keyOf(row.projectIds, row.id), { listFrom, firstAt: row.firstAt });
}

/** The range narrowed to the start of the conversation, when the list that told it covered this range. */
export function fromStart(projectIds: string[], id: string, range: { from: string; to: string }): { from: string; to: string } {
  const known = starts.get(keyOf(projectIds, id));
  if (!known) return range;
  const from = Date.parse(range.from);
  const firstAt = Date.parse(known.firstAt);
  if (!(Date.parse(known.listFrom) <= from && firstAt > from && firstAt <= Date.parse(range.to))) return range;
  return { from: known.firstAt, to: range.to };
}
