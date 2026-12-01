import { z } from 'zod';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { alertsService } from '../../alerts/service.js';
import { pickProject, requireScope, type McpAccessContext } from '../access-context.js';
import { toAlertHistoryView, toAlertRuleView } from '../alert-views.js';
import { inOrganization, runTool } from '../output.js';
import { projectIdArg } from './logs.js';

/** Reachable project ids grouped by organization. */
function projectsByOrganization(projects: { id: string; organizationId: string }[]): Map<string, string[]> {
  const byOrg = new Map<string, string[]>();
  for (const p of projects) byOrg.set(p.organizationId, [...(byOrg.get(p.organizationId) ?? []), p.id]);
  return byOrg;
}

export function registerAlertTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('alerts')) return;

  server.registerTool(
    'list_alert_rules',
    {
      description:
        'List alert rules: the rules of the project, plus organization-wide rules of its organization. ' +
        'Without projectId, the rules of every reachable project are listed. ' +
        'Notification targets (webhooks, email recipients) are never shown.',
      inputSchema: {
        projectId: projectIdArg,
        enabledOnly: z.boolean().optional().describe('When true, only enabled rules.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_alert_rules', async () => {
        requireScope(ctx, 'alerts');
        const scoped = args.projectId !== undefined ? [pickProject(ctx, args.projectId)] : ctx.projects;
        const reachable = new Set(scoped.map((p) => p.id));
        const rules = [];
        for (const organizationId of projectsByOrganization(scoped).keys()) {
          const orgRules = await inOrganization(base, organizationId, () =>
            alertsService.getAlertRules(organizationId, { enabledOnly: args.enabledOnly }),
          );
          // getAlertRules returns every rule of the organization: keep reachable and organization-wide ones.
          rules.push(...orgRules.filter((r) => r.projectId === null || reachable.has(r.projectId)));
        }
        return { rules: rules.map((r) => toAlertRuleView(r, ctx)) };
      }),
  );

  server.registerTool(
    'get_alert_history',
    {
      description:
        'Alert firings, newest first, for the rules of the project (plus organization-wide rules). ' +
        'Without projectId, every reachable project is included. Page with offset.',
      inputSchema: {
        projectId: projectIdArg,
        ruleId: z.string().uuid({ message: 'ruleId must be a UUID' }).optional().describe('Only firings of this alert rule id (from list_alert_rules).'),
        limit: z.number().int().min(1).max(100).default(20).describe('Maximum firings returned, 1 to 100. Default 20.'),
        offset: z.number().int().min(0).max(1000).default(0).describe('Firings to skip, for paging, 0 to 1000. Default 0.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_alert_history', async () => {
        requireScope(ctx, 'alerts');
        const scoped = args.projectId !== undefined ? [pickProject(ctx, args.projectId)] : ctx.projects;
        const byOrg = projectsByOrganization(scoped);
        const single = byOrg.size === 1;
        const rows = [];
        let total = 0;
        for (const [organizationId, projectIds] of byOrg) {
          const page = await inOrganization(base, organizationId, () =>
            alertsService.getAlertHistoryForProjects({
              organizationId,
              projectIds,
              includeOrgWide: true,
              ruleId: args.ruleId,
              // With several organizations the merge happens here, so each one is read from the start.
              limit: single ? args.limit : args.offset + args.limit,
              offset: single ? args.offset : 0,
            }),
          );
          rows.push(...page.history);
          total += page.total;
        }
        rows.sort((a, b) => new Date(b.triggeredAt).getTime() - new Date(a.triggeredAt).getTime());
        const paged = single ? rows : rows.slice(args.offset, args.offset + args.limit);
        return { history: paged.map((r) => toAlertHistoryView(r, ctx)), total };
      }),
  );
}
