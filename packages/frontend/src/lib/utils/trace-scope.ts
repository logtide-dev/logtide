// The projects a Traces page works on. The scope bar can hold none (= every project), one or several;
// the pages ask the API for the resolved list and give each row its own project.

export type ProjectScope = string | string[] | null | undefined;

/** The selected ids that exist in the organization, or every project when none does. Empty until the projects load. */
export function resolveScopeIds(selected: string[], available: { id: string }[]): string[] {
  const valid = new Set(available.map((p) => p.id));
  const inOrg = selected.filter((id) => valid.has(id));
  return inOrg.length > 0 ? inOrg : available.map((p) => p.id);
}

/** The scope as a list (an id becomes a one item list, nothing an empty one). */
export function scopeList(scope: ProjectScope): string[] {
  if (!scope) return [];
  return Array.isArray(scope) ? scope : [scope];
}

/** Order independent identity of a scope, for cache keys and freshness checks. */
export function scopeKey(scope: ProjectScope): string {
  return [...new Set(scopeList(scope))].sort().join(',');
}

export function sameScope(a: ProjectScope, b: ProjectScope): boolean {
  return scopeKey(a) === scopeKey(b);
}

/** One id for the API when the scope is a single project (the same request as before), the list otherwise. */
export function scopeParam(scope: string[]): string | string[] {
  return scope.length === 1 ? scope[0] : scope;
}

/**
 * The project a row's links use: its own, or the scope's only project for a row that carries none.
 * Null when it cannot be known (several projects in scope and no project on the row).
 */
export function rowProject(row: { project_id?: string | null } | undefined, scope: string[]): string | null {
  if (row?.project_id) return row.project_id;
  return scope.length === 1 ? scope[0] : null;
}
