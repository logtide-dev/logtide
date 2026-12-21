/**
 * Project ids a multi-project page queries: the selected ones that exist in the
 * organization, or every project when none is selected (empty = all).
 */
export function resolveScopeIds(selected: string[], all: { id: string }[]): string[] {
  const inOrg = explicitScopeIds(selected, all);
  return inOrg.length > 0 ? inOrg : all.map((p) => p.id);
}

/**
 * The selected ids that exist in the organization, nothing else: empty means
 * "all projects". Lists that the backend can resolve on its own send no
 * projectId for an empty result instead of every id (the API caps a list).
 */
export function explicitScopeIds(selected: string[], all: { id: string }[]): string[] {
  const valid = new Set(all.map((p) => p.id));
  return selected.filter((id) => valid.has(id));
}

/** The `project` query value of the explore pages: ids joined by commas. */
export function projectIdsParam(ids: string | string[]): string {
  return Array.isArray(ids) ? ids.join(',') : ids;
}
