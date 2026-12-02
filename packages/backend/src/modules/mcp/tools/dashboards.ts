import { z } from 'zod';
import { savedSearchStateSchema, type CustomDashboard, type PanelInstance } from '@logtide/shared';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { customDashboardsService } from '../../custom-dashboards/service.js';
import { savedSearchesService } from '../../saved-searches/service.js';
import { SavedSearchStateError, createSavedSearchChecked } from '../../saved-searches/commands.js';
import { createWithinLimit } from '../../custom-dashboards/create-limit.js';
import { panelConfigSchema, panelRegistry } from '../../custom-dashboards/panel-registry.js';
import { CapabilityError } from '../../../capabilities/errors.js';
import {
  McpToolError,
  assertItemReachable,
  pickOrganization,
  requireFullOrganization,
  requireScope,
  requireWrite,
  type McpAccessContext,
} from '../access-context.js';
import { checkWriteRate, recordMcpWrite, requireUser, resolveActor } from '../write.js';
import { inOrganization, runTool } from '../output.js';
import {
  isSavedSearchReachable,
  viewDashboardDetail,
  viewDashboardSummary,
  viewSavedSearch,
} from '../views/dashboards.js';

const orgArg = z
  .string()
  .uuid({ message: 'organizationId must be a UUID' })
  .optional()
  .describe('Organization to read. Optional when the credential reaches a single organization.');

/**
 * Dashboards of an organization as this credential may see them: a personal
 * token reads as its user, an organization token has no user and sees shared
 * dashboards only. No stand-in user id is ever passed.
 */
function listForOwner(ctx: McpAccessContext, organizationId: string, projectId?: string) {
  return ctx.owner.type === 'user'
    ? customDashboardsService.list(organizationId, ctx.owner.userId, projectId)
    : customDashboardsService.listShared(organizationId, projectId);
}

function getForOwner(ctx: McpAccessContext, id: string, organizationId: string) {
  return ctx.owner.type === 'user'
    ? customDashboardsService.getById(id, organizationId, ctx.owner.userId)
    : customDashboardsService.getSharedById(id, organizationId);
}

function isReachable(ctx: McpAccessContext, d: CustomDashboard): boolean {
  try {
    assertItemReachable(ctx, { organizationId: d.organizationId, projectId: d.projectId }, 'Dashboard');
    return true;
  } catch {
    return false;
  }
}

/**
 * A dashboard this credential may read (a personal one only for its creator,
 * through a personal token), inside what it reaches. Missing, hidden and out
 * of reach all answer the same. Reused by other dashboard tools.
 */
export async function loadReachableDashboard(ctx: McpAccessContext, id: string): Promise<CustomDashboard> {
  const orgs = [...new Set(ctx.projects.map((p) => p.organizationId))];
  for (const organizationId of orgs) {
    const dashboard = await getForOwner(ctx, id, organizationId);
    if (dashboard) {
      if (!isReachable(ctx, dashboard)) break;
      return dashboard;
    }
  }
  throw new McpToolError('Dashboard not found or not accessible');
}

async function creatorNames(dashboards: CustomDashboard[]): Promise<Map<string, string>> {
  return customDashboardsService.getUserNames(
    dashboards.map((d) => d.createdBy).filter((id): id is string => id !== null),
  );
}

export function registerDashboardTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('dashboards')) return;

  server.registerTool(
    'list_dashboards',
    {
      description:
        "List custom dashboards (definitions only, no data). With projectId: that project's dashboards, plus organization-wide ones when the credential reaches every project. " +
        'A personal token also sees its own personal dashboards; an organization token sees shared dashboards only.',
      inputSchema: {
        projectId: z
          .string()
          .uuid({ message: 'projectId must be a UUID' })
          .optional()
          .describe('Only dashboards of this project (and organization-wide ones with full reach).'),
        organizationId: orgArg,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_dashboards', async () => {
        requireScope(ctx, 'dashboards');
        let organizationId: string;
        if (args.projectId !== undefined) {
          const project = ctx.projects.find((p) => p.id === args.projectId);
          if (!project) throw new McpToolError('Project not found or not accessible');
          organizationId = project.organizationId;
        } else {
          organizationId = pickOrganization(ctx, args.organizationId);
        }
        const all = await inOrganization(base, organizationId, () => listForOwner(ctx, organizationId, args.projectId));
        const reachable = all.filter((d) => isReachable(ctx, d));
        const names = await creatorNames(reachable);
        return {
          dashboards: reachable.map((d) =>
            viewDashboardSummary(d, d.createdBy ? (names.get(d.createdBy) ?? null) : null),
          ),
        };
      }),
  );

  server.registerTool(
    'get_dashboard',
    {
      description:
        'One dashboard definition: panels with their config and layout, and variables. It never runs a panel or returns data. ' +
        'referencedProjectIds lists the projects its panels point at that this credential reaches.',
      inputSchema: {
        dashboardId: z.string().uuid({ message: 'dashboardId must be a UUID' }).describe('Dashboard id from list_dashboards.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_dashboard', async () => {
        requireScope(ctx, 'dashboards');
        const dashboard = await loadReachableDashboard(ctx, args.dashboardId);
        const names = await creatorNames([dashboard]);
        return {
          dashboard: viewDashboardDetail(
            ctx,
            dashboard,
            dashboard.createdBy ? (names.get(dashboard.createdBy) ?? null) : null,
          ),
        };
      }),
  );

  server.registerTool(
    'list_saved_searches',
    {
      description:
        'List saved log searches (query text, time range, projects, columns). A search that points at a project this credential does not reach is hidden, ' +
        "and one that is not limited to projects needs a credential that reaches every project. A personal token also sees its owner's private searches; an organization token sees organization searches only.",
      inputSchema: { organizationId: orgArg },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_saved_searches', async () => {
        requireScope(ctx, 'dashboards');
        const organizationId = pickOrganization(ctx, args.organizationId);
        const all = await inOrganization(base, organizationId, async () => {
          if (ctx.owner.type !== 'user') return savedSearchesService.listShared(organizationId);
          const role = await savedSearchesService.getMemberRole(organizationId, ctx.owner.userId);
          return role === null
            ? savedSearchesService.listShared(organizationId)
            : savedSearchesService.list(organizationId, ctx.owner.userId, role);
        });
        return { savedSearches: all.filter((s) => isSavedSearchReachable(ctx, s)).map(viewSavedSearch) };
      }),
  );

  registerDashboardWriteTools(server, ctx, base);
}

// ---------------------------------------------------------------------------
// Write tools (write scope `dashboards`). Same order as every write tool:
// requireWrite -> reach checks for the scope the item WILL have -> resolveActor
// -> requireUser -> checkWriteRate -> command -> recordMcpWrite -> view.
// ---------------------------------------------------------------------------

const panelConfigArg = z
  .record(z.string(), z.unknown())
  .describe(
    'Panel config as an object with a "type" (metrics, time_series, single_stat, top_n_table, log_table, live_log_stream, alert_status, ' +
      'trace_latency, trace_volume, detection_events, monitor_status, system_status, activity_overview, geo_map) and the fields of that type. ' +
      'Copy the shape from an existing panel returned by get_dashboard. A config that names projects (projectId, or projectIds in a metrics query) can only name projects this credential reaches.',
  );

const layoutArg = z
  .object({
    w: z.number().int().min(1).max(12).optional(),
    h: z.number().int().min(1).max(20).optional(),
  })
  .strict()
  .optional()
  .describe('Panel size in grid cells (width 1 to 12, height 1 to 20). Defaults to the default of the panel type.');

const createDashboardInput = z
  .object({
    projectId: z
      .string()
      .optional()
      .describe('Project id from list_projects. Omit for an organization-wide dashboard (needs a credential that reaches every project).'),
    organizationId: z
      .string()
      .optional()
      .describe('Organization id, only for an organization-wide dashboard when the credential reaches several organizations.'),
    name: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    panels: z
      .array(z.object({ config: panelConfigArg, layout: layoutArg }).strict())
      .max(20)
      .optional()
      .describe('Panels to start with, placed top to bottom.'),
  })
  .strict();

const addPanelInput = z
  .object({
    dashboardId: z.string().uuid({ message: 'dashboardId must be a UUID' }).describe('Dashboard id from list_dashboards.'),
    config: panelConfigArg,
    layout: layoutArg,
  })
  .strict();

const createSavedSearchInput = z
  .object({
    organizationId: z.string().optional().describe('Organization id. Optional when the credential reaches a single organization.'),
    name: z.string().trim().min(1).max(200),
    visibility: z
      .enum(['private', 'organization'])
      .default('organization')
      .describe('organization (default) is visible to every member, private only to the token owner.'),
    state: savedSearchStateSchema.describe(
      'The search: q (query text), projectIds (empty means every project, which needs a credential that reaches every project), and optional range or from and to, view, columns.',
    ),
  })
  .strict();

/** Project ids a panel config points at: its projectId and the projectIds of a metrics query. */
function configProjectIds(config: unknown): string[] {
  const c = config as { projectId?: unknown; query?: { projectIds?: unknown } };
  const ids: string[] = [];
  if (typeof c.projectId === 'string') ids.push(c.projectId);
  if (Array.isArray(c.query?.projectIds)) {
    for (const id of c.query.projectIds) if (typeof id === 'string') ids.push(id);
  }
  return ids;
}

/** Validates a config like the REST routes do and requires every project it names to be in the context. */
function checkPanelConfig(ctx: McpAccessContext, organizationId: string, config: unknown): void {
  const parsed = panelConfigSchema.safeParse(config);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    throw new McpToolError(`Invalid panel config: ${where}${issue.message}`);
  }
  const reachable = new Set(ctx.projects.filter((p) => p.organizationId === organizationId).map((p) => p.id));
  for (const id of configProjectIds(parsed.data)) {
    if (!reachable.has(id)) throw new McpToolError('Project not found or not accessible');
  }
}

/** Failures the agent can act on become normal tool failures. */
async function asToolError<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof SavedSearchStateError) {
      throw new McpToolError(err.position !== undefined ? `${err.message} (at position ${err.position})` : err.message);
    }
    if (err instanceof CapabilityError) throw new McpToolError(err.message);
    if (err instanceof z.ZodError) {
      throw new McpToolError(`Invalid input: ${err.issues[0]?.message ?? 'validation failed'}`);
    }
    if (err instanceof Error && err.message === 'Project does not belong to the organization') {
      throw new McpToolError('Project not found or not accessible');
    }
    if (err instanceof Error && err.message === 'Dashboard not found') {
      throw new McpToolError('Dashboard not found or not accessible');
    }
    throw err;
  }
}

function registerDashboardWriteTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.writeScopes.has('dashboards')) return;
  const annotations = { readOnlyHint: false, destructiveHint: false };

  server.registerTool(
    'create_dashboard',
    {
      description:
        'Create a shared dashboard in a project, or an organization-wide one when projectId is omitted. ' +
        'Dashboards created here are never personal. Needs a personal access token (the dashboard records its creator).',
      inputSchema: createDashboardInput,
      annotations,
    },
    (args) =>
      runTool('create_dashboard', async () => {
        requireWrite(ctx, 'dashboards');
        let organizationId: string;
        if (args.projectId !== undefined) {
          const project = ctx.projects.find((p) => p.id === args.projectId);
          if (!project) throw new McpToolError('Project not found or not accessible');
          if (args.organizationId !== undefined && args.organizationId !== project.organizationId) {
            throw new McpToolError('Organization not found or not accessible');
          }
          organizationId = project.organizationId;
        } else {
          organizationId = pickOrganization(ctx, args.organizationId);
          requireFullOrganization(ctx, organizationId, 'An organization-wide dashboard');
        }
        for (const panel of args.panels ?? []) checkPanelConfig(ctx, organizationId, panel.config);
        const actor = await resolveActor(ctx, organizationId);
        // created_by is nullable (migration 039), but the service takes a user id and lists are
        // per user, so a creator is required.
        const userId = requireUser(actor, 'Creating a dashboard');
        checkWriteRate(ctx); // counts attempts, including ones refused below by the command

        let y = 0;
        const panels: PanelInstance[] = (args.panels ?? []).map((p) => {
          const type = (p.config as { type?: string }).type as keyof typeof panelRegistry;
          const defaults = panelRegistry[type]?.defaultLayout ?? { w: 6, h: 4 };
          const layout = { x: 0, y, w: p.layout?.w ?? defaults.w, h: p.layout?.h ?? defaults.h };
          y += layout.h;
          return { id: customDashboardsService.generatePanelId(), layout, config: p.config } as unknown as PanelInstance;
        });

        const dashboard = await asToolError(() =>
          inOrganization(base, organizationId, () =>
            createWithinLimit(organizationId, () =>
              customDashboardsService.create(
                {
                  organizationId,
                  projectId: args.projectId ?? null,
                  name: args.name,
                  description: args.description ?? null,
                  isPersonal: false,
                  panels,
                },
                userId,
              ),
            ),
          ),
        );
        await recordMcpWrite(ctx, actor, {
          organizationId,
          action: 'dashboard.created',
          resourceType: 'custom_dashboard',
          resourceId: dashboard.id,
          metadata: { name: dashboard.name },
        });
        const names = await creatorNames([dashboard]);
        return { dashboard: viewDashboardDetail(ctx, dashboard, names.get(userId) ?? null) };
      }),
  );

  server.registerTool(
    'add_dashboard_panel',
    {
      description:
        'Append a panel to the bottom of a dashboard. The panel config is validated like in the dashboard editor. ' +
        'Needs a personal access token.',
      inputSchema: addPanelInput,
      annotations,
    },
    (args) =>
      runTool('add_dashboard_panel', async () => {
        requireWrite(ctx, 'dashboards');
        const existing = await loadReachableDashboard(ctx, args.dashboardId);
        checkPanelConfig(ctx, existing.organizationId, args.config);
        const actor = await resolveActor(ctx, existing.organizationId);
        const userId = requireUser(actor, 'Adding a dashboard panel');
        checkWriteRate(ctx); // counts attempts, including ones refused below by the command

        const { dashboard, panel } = await asToolError(() =>
          inOrganization(base, existing.organizationId, () =>
            customDashboardsService.addPanel(existing.id, existing.organizationId, userId, {
              config: args.config,
              layout: args.layout,
            }),
          ),
        );
        await recordMcpWrite(ctx, actor, {
          organizationId: existing.organizationId,
          action: 'dashboard.updated',
          resourceType: 'custom_dashboard',
          resourceId: dashboard.id,
          metadata: { name: dashboard.name, addedPanelType: panel.config.type },
        });
        const names = await creatorNames([dashboard]);
        return {
          dashboard: viewDashboardDetail(ctx, dashboard, dashboard.createdBy ? (names.get(dashboard.createdBy) ?? null) : null),
          panel,
        };
      }),
  );

  server.registerTool(
    'create_saved_search',
    {
      description:
        'Save a log search (query text, projects, time range, columns) for the organization or, with visibility private, for the token owner. ' +
        'Every project in state.projectIds must be reachable; a search for all projects needs a credential that reaches every project. Needs a personal access token.',
      inputSchema: createSavedSearchInput,
      annotations,
    },
    (args) =>
      runTool('create_saved_search', async () => {
        requireWrite(ctx, 'dashboards');
        const organizationId = pickOrganization(ctx, args.organizationId);
        const ids = args.state.projectIds;
        if (ids.length === 0) {
          requireFullOrganization(ctx, organizationId, 'A saved search over every project');
        } else {
          const reachable = new Set(ctx.projects.filter((p) => p.organizationId === organizationId).map((p) => p.id));
          if (!ids.every((id) => reachable.has(id))) throw new McpToolError('Project not found or not accessible');
        }
        const actor = await resolveActor(ctx, organizationId);
        const userId = requireUser(actor, 'Saving a search');
        checkWriteRate(ctx); // counts attempts, including ones refused below by the command

        const savedSearch = await asToolError(() =>
          inOrganization(base, organizationId, () =>
            createSavedSearchChecked({
              organizationId,
              userId,
              name: args.name,
              visibility: args.visibility,
              state: args.state,
            }),
          ),
        );
        await recordMcpWrite(ctx, actor, {
          organizationId,
          action: 'search.created',
          resourceType: 'saved_search',
          resourceId: savedSearch.id,
          metadata: { name: savedSearch.name, visibility: savedSearch.visibility },
        });
        return { savedSearch: viewSavedSearch(savedSearch) };
      }),
  );
}
