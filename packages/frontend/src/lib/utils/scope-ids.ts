/**
 * Project ids a multi-project page queries: the selected ones that exist in the
 * organization, or every project when none is selected (empty = all).
 */
export function resolveScopeIds(selected: string[], all: { id: string }[]): string[] {
  const valid = new Set(all.map((p) => p.id));
  const inOrg = selected.filter((id) => valid.has(id));
  return inOrg.length > 0 ? inOrg : all.map((p) => p.id);
}

/** The `project` query value of the explore pages: ids joined by commas. */
export function projectIdsParam(ids: string | string[]): string {
  return Array.isArray(ids) ? ids.join(',') : ids;
}
