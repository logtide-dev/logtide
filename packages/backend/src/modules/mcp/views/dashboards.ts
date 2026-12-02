import { isProjectVariable, type CustomDashboard, type DashboardVariable, type PanelInstance, type SavedSearch } from '@logtide/shared';
import { reachableProjectIds, type McpAccessContext } from '../access-context.js';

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

/** Project ids a panel config points at: its projectId and the projectIds of a metrics query. */
export function panelProjectIds(config: unknown): string[] {
  const c = (config ?? {}) as { projectId?: unknown; query?: { projectIds?: unknown } };
  const ids: string[] = [];
  if (typeof c.projectId === 'string') ids.push(c.projectId);
  if (Array.isArray(c.query?.projectIds)) {
    for (const id of c.query.projectIds) if (typeof id === 'string') ids.push(id);
  }
  return ids;
}

/**
 * Whether a panel may be shown: every project it names is reachable, and a
 * panel that names none (it reads the whole organization) needs full reach.
 */
export function isPanelVisible(ctx: McpAccessContext, organizationId: string, config: unknown): boolean {
  const ids = panelProjectIds(config);
  if (ids.length === 0) return ctx.fullOrganizations.has(organizationId);
  const reachable = reachableProjectIds(ctx, organizationId);
  return ids.every((id) => typeof id === 'string' && reachable.has(id));
}

/** A panel as stored, or a bare placeholder when it reads projects this credential cannot reach. */
export function viewPanel(ctx: McpAccessContext, organizationId: string, panel: PanelInstance) {
  if (isPanelVisible(ctx, organizationId, panel.config)) return panel;
  const config = panel.config as unknown as { type?: unknown; title?: unknown };
  return {
    id: panel.id,
    type: typeof config.type === 'string' ? config.type : null,
    title: typeof config.title === 'string' ? config.title : null,
    hidden: true as const,
  };
}

/**
 * Project ids that the panels of a dashboard point at, limited to projects of
 * this context. Other projects are neither named nor listed.
 */
export function referencedProjectIds(ctx: McpAccessContext, d: CustomDashboard): string[] {
  const found = new Set<string>();
  for (const panel of d.panels) panelProjectIds(panel.config).forEach((id) => found.add(id));
  const reachable = reachableProjectIds(ctx, d.organizationId);
  return [...found].filter((id) => reachable.has(id));
}

/** A project variable keeps its default only when that project is reachable. */
function viewVariable(ctx: McpAccessContext, organizationId: string, v: DashboardVariable): DashboardVariable {
  if (isProjectVariable(v) && v.default !== null && !reachableProjectIds(ctx, organizationId).has(v.default)) {
    return { ...v, default: null };
  }
  return v;
}

/** The dashboard definition as stored: panels with config and layout, and variables. No panel data. */
export function viewDashboardDetail(ctx: McpAccessContext, d: CustomDashboard, creatorName: string | null) {
  const { panelCount: _panelCount, ...summary } = viewDashboardSummary(d, creatorName);
  const panels = d.panels.map((p) => viewPanel(ctx, d.organizationId, p));
  return {
    ...summary,
    schemaVersion: d.schemaVersion,
    createdAt: d.createdAt,
    panels,
    hiddenPanels: panels.filter((p) => 'hidden' in p).length,
    variables: d.variables.map((v) => viewVariable(ctx, d.organizationId, v)),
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
  const ids: unknown = s.state?.projectIds;
  // A stored state that does not hold a project list is hidden rather than guessed at.
  if (!Array.isArray(ids)) return false;
  if (ids.length === 0) return ctx.fullOrganizations.has(s.organizationId);
  const reachable = reachableProjectIds(ctx, s.organizationId);
  return ids.every((id) => typeof id === 'string' && reachable.has(id));
}
