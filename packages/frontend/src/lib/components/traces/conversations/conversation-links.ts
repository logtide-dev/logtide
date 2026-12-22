const BASE = '/dashboard/traces/conversations';
/** What a conversation started before, or went on after, the trace it is opened from. */
const AROUND_MS = 7 * 24 * 60 * 60 * 1000;

/** The list with the scope and the search of the page it is opened from. */
export function conversationsListUrl(from: URL): string {
  const params = new URLSearchParams(from.searchParams);
  params.delete('id');
  // The projects of a row narrowed the scope to open it: the list goes back to its own.
  const listProject = params.get('listProject');
  if (listProject !== null) {
    params.set('project', listProject);
    params.delete('listProject');
  }
  const query = params.toString();
  return query ? `${BASE}?${query}` : BASE;
}

/**
 * One conversation, keeping the scope of the list so that going back finds it as it was.
 * With `projectIds` (the projects of the row) the link carries those, comma-separated.
 */
export function conversationUrl(from: URL, id: string, projectIds?: string[]): string {
  const params = new URLSearchParams(from.searchParams);
  params.set('id', id);
  const project = projectIds?.join(',');
  if (project && project !== params.get('project')) {
    params.set('listProject', params.get('project') ?? 'all');
    params.set('project', project);
  }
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

export function conversationFromTraceUrl(projectId: string | string[], id: string, start: string): string {
  const project = Array.isArray(projectId) ? projectId.join(',') : projectId;
  return `${BASE}?${new URLSearchParams({ project, ...rangeAround(start), id }).toString()}`;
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
