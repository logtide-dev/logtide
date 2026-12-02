import type { CustomDashboard, SavedSearch } from '@logtide/shared';
import type { McpAccessContext } from '../access-context.js';

/** Dashboard without its definition (list responses). */
export function viewDashboardSummary(d: CustomDashboard, creatorName: string | null) {
  return {
    id: d.id,
    name: d.name,
    description: d.description,
    projectId: d.projectId,
    isDefault: d.isDefault,
    isPersonal: d.isPersonal,
    createdByName: creatorName,
    panelCount: d.panels.length,
    updatedAt: d.updatedAt,
  };
}

/**
 * Project ids that the panels of a dashboard point at, limited to projects of
 * this context. Other projects are neither named nor listed.
 */
export function referencedProjectIds(ctx: McpAccessContext, d: CustomDashboard): string[] {
  const found = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === 'string') found.add(v);
  };
  for (const panel of d.panels) {
    const config = panel.config as unknown as Record<string, unknown>;
    add(config.projectId);
    const query = config.query as { projectIds?: unknown } | undefined;
    if (Array.isArray(query?.projectIds)) query.projectIds.forEach(add);
  }
  const reachable = new Set(ctx.projects.filter((p) => p.organizationId === d.organizationId).map((p) => p.id));
  return [...found].filter((id) => reachable.has(id));
}

/** The dashboard definition as stored: panels with config and layout, and variables. No panel data. */
export function viewDashboardDetail(ctx: McpAccessContext, d: CustomDashboard, creatorName: string | null) {
  const { panelCount: _panelCount, ...summary } = viewDashboardSummary(d, creatorName);
  return {
    ...summary,
    schemaVersion: d.schemaVersion,
    createdAt: d.createdAt,
    panels: d.panels,
    variables: d.variables,
    referencedProjectIds: referencedProjectIds(ctx, d),
  };
}

export function viewSavedSearch(s: SavedSearch) {
  return {
    id: s.id,
    name: s.name,
    visibility: s.visibility,
    createdByName: s.createdByName,
    state: s.state,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

/** Whether every project a saved search points at is in this context; a search with none needs full reach. */
export function isSavedSearchReachable(ctx: McpAccessContext, s: SavedSearch): boolean {
  const ids = s.state.projectIds;
  if (ids.length === 0) return ctx.fullOrganizations.has(s.organizationId);
  const reachable = new Set(ctx.projects.filter((p) => p.organizationId === s.organizationId).map((p) => p.id));
  return ids.every((id) => reachable.has(id));
}
