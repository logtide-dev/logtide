/**
 * The projects a multi scope covers: the scope ids that exist in the
 * organization, or every project when none is selected (empty = all).
 */
export function resolveScopeProjectIds(scopeIds: string[], projects: { id: string }[]): string[] {
  const valid = new Set(projects.map((p) => p.id));
  const inOrg = scopeIds.filter((id) => valid.has(id));
  return inOrg.length > 0 ? inOrg : projects.map((p) => p.id);
}

/** Name of a project for a row label; a removed project falls back to a neutral word. */
export function projectLabel(projects: { id: string; name: string }[], id: string): string {
  return projects.find((p) => p.id === id)?.name ?? 'Unknown project';
}
