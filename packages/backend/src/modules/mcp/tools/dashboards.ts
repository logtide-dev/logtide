import { z } from 'zod';
import type { CustomDashboard } from '@logtide/shared';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { customDashboardsService } from '../../custom-dashboards/service.js';
import { savedSearchesService } from '../../saved-searches/service.js';
import {
  McpToolError,
  assertItemReachable,
  pickOrganization,
  requireScope,
  type McpAccessContext,
} from '../access-context.js';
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
}
