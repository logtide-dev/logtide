/**
 * Project ids a panel config points at: its projectId and the projectIds of a
 * metrics query. Shared by the dashboard service (organization check on write)
 * and the MCP views and tools.
 */
export function panelProjectIds(config: unknown): string[] {
  const c = (config ?? {}) as { projectId?: unknown; query?: { projectIds?: unknown } };
  const ids: string[] = [];
  if (typeof c.projectId === 'string') ids.push(c.projectId);
  if (Array.isArray(c.query?.projectIds)) {
    for (const id of c.query.projectIds) if (typeof id === 'string') ids.push(id);
  }
  return ids;
}
