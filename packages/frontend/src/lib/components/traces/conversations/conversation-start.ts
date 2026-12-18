/**
 * When a conversation started, as the list showed it. Finding the turns reads
 * the spans of the whole range, so opening a conversation from the list starts
 * from its own beginning instead. Only the start is kept: turns that arrive
 * after the list was read still show.
 */
const starts = new Map<string, { listFrom: string; firstAt: string }>();
const MAX_STARTS = 500;

const keyOf = (projectId: string, id: string) => JSON.stringify([projectId, id]);

export function rememberStarts(projectId: string, listFrom: string, rows: { id: string; firstAt: string }[]): void {
  if (starts.size + rows.length > MAX_STARTS) starts.clear();
  for (const row of rows) starts.set(keyOf(projectId, row.id), { listFrom, firstAt: row.firstAt });
}

/** The range narrowed to the start of the conversation, when the list that told it covered this range. */
export function fromStart(projectId: string, id: string, range: { from: string; to: string }): { from: string; to: string } {
  const known = starts.get(keyOf(projectId, id));
  if (!known) return range;
  const from = Date.parse(range.from);
  const firstAt = Date.parse(known.firstAt);
  if (!(Date.parse(known.listFrom) <= from && firstAt > from && firstAt <= Date.parse(range.to))) return range;
  return { from: known.firstAt, to: range.to };
}
