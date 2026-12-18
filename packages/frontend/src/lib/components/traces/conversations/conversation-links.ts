const BASE = '/dashboard/traces/conversations';
/** What a conversation started before, or went on after, the trace it is opened from. */
const AROUND_MS = 7 * 24 * 60 * 60 * 1000;

/** The list with the scope and the search of the page it is opened from. */
export function conversationsListUrl(from: URL): string {
  const params = new URLSearchParams(from.searchParams);
  params.delete('id');
  const query = params.toString();
  return query ? `${BASE}?${query}` : BASE;
}

/** One conversation, keeping the scope of the list so that going back finds it as it was. */
export function conversationUrl(from: URL, id: string): string {
  const params = new URLSearchParams(from.searchParams);
  params.set('id', id);
  return `${BASE}?${params.toString()}`;
}

/** A week on each side of a trace, never past now. */
export function rangeAround(start: string): { from: string; to: string } {
  const at = Date.parse(start);
  return {
    from: new Date(at - AROUND_MS).toISOString(),
    to: new Date(Math.max(at + 1000, Math.min(at + AROUND_MS, Date.now()))).toISOString(),
  };
}

export function conversationFromTraceUrl(projectId: string, id: string, start: string): string {
  return `${BASE}?${new URLSearchParams({ project: projectId, ...rangeAround(start), id }).toString()}`;
}

/** 1-based place of a trace in its conversation; `traceIds` holds the last turns when there are more than it can list. */
export function turnPosition(
  traceId: string,
  data: { total: number; traceIds: string[] },
): { index: number; total: number; previous: string | null; next: string | null } | null {
  const at = data.traceIds.indexOf(traceId);
  if (at === -1) return null;
  return {
    index: data.total - data.traceIds.length + at + 1,
    total: data.total,
    previous: data.traceIds[at - 1] ?? null,
    next: data.traceIds[at + 1] ?? null,
  };
}
