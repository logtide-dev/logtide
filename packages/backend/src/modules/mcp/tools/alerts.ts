import { z } from 'zod';
import { LOG_LEVELS, metadataFilterSchema, type MetricAlertConfig } from '@logtide/shared';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { alertsService, type AlertRule } from '../../alerts/service.js';
import { metricAlertConfigSchema } from '../../alerts/metric-config.js';
import { spanAlertConfigSchema } from '../../alerts/span-config.js';
import {
  createAlertRuleChecked,
  snoozeAlertRuleChecked,
  updateAlertRuleChecked,
  type CreateAlertRuleCommandInput,
  type UpdateAlertRuleCommandInput,
} from '../../alerts/rule-commands.js';
import { notificationChannelsService } from '../../notification-channels/service.js';
import {
  McpToolError,
  assertItemReachable,
  pickOrganization,
  pickProject,
  reachableProjectIds,
  requireFullOrganization,
  requireScope,
  requireWrite,
  type McpAccessContext,
} from '../access-context.js';
import { checkWriteRate, recordMcpWrite, requireAdmin, resolveActor } from '../write.js';
import { toAlertHistoryView, toAlertRuleView } from '../alert-views.js';
import { asToolError, inOrganization, runTool } from '../output.js';
import { toChannelView } from '../views/channels.js';
import { projectIdArg } from './logs.js';
import { MAX_CHANNEL_IDS } from '../../../utils/input-limits.js';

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
        const rules: { rule: Awaited<ReturnType<typeof alertsService.getAlertRules>>[number]; channels: ReturnType<typeof toChannelView>[] }[] = [];
        for (const organizationId of projectsByOrganization(scoped).keys()) {
          const orgRules = await inOrganization(base, organizationId, () =>
            alertsService.getAlertRules(organizationId, { enabledOnly: args.enabledOnly }),
          );
          // getAlertRules returns every rule of the organization: keep reachable and organization-wide ones.
          const kept = orgRules.filter((r) => r.projectId === null || reachable.has(r.projectId));
          // One batched, organization-scoped read for the channels of every kept rule.
          const channelsByRule = await inOrganization(base, organizationId, () =>
            notificationChannelsService.getChannelsForAlertRules(kept.map((r) => r.id), organizationId),
          );
          for (const rule of kept) {
            rules.push({ rule, channels: (channelsByRule.get(rule.id) ?? []).map(toChannelView) });
          }
        }
        return { rules: rules.map(({ rule, channels }) => toAlertRuleView(rule, ctx, channels)) };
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

  registerAlertWriteTools(server, ctx, base);
}

// ---------------------------------------------------------------------------
// Write tools (write scope `alerts`)
//
// Pattern for every write tool: requireWrite -> resolve and check the target
// (reachability) -> resolveActor -> checkWriteRate -> checked command ->
// recordMcpWrite (awaited, like the REST routes) -> return a view.
// Nothing is written before every check has passed.
// ---------------------------------------------------------------------------

const ruleFields = {
  name: z.string().min(1).max(200),
  enabled: z.boolean().optional(),
  service: z.string().max(100).nullable().optional(),
  level: z.array(z.enum(LOG_LEVELS)).min(1).max(LOG_LEVELS.length).optional().describe('Log rules: levels to count. Required unless alertType is metric or span.'),
  threshold: z.number().int().min(1).optional().describe('Log rules: count that fires the alert. Required unless alertType is metric or span.'),
  timeWindow: z.number().int().min(1).optional().describe('Log rules: window in minutes. Required unless alertType is metric or span.'),
  alertType: z.enum(['threshold', 'rate_of_change', 'metric', 'span']).optional().describe('Default threshold. A metric rule needs metricConfig, a span rule needs spanConfig and a projectId.'),
  baselineType: z.enum(['same_time_yesterday', 'same_day_last_week', 'rolling_7d_avg', 'percentile_p95']).nullable().optional(),
  deviationMultiplier: z.number().min(1.5).max(20).nullable().optional(),
  minBaselineValue: z.number().int().min(0).nullable().optional(),
  cooldownMinutes: z.number().int().min(5).max(1440).nullable().optional(),
  sustainedMinutes: z.number().int().min(1).max(60).nullable().optional(),
  channelIds: z.array(z.string().uuid()).max(MAX_CHANNEL_IDS).optional().describe('Notification channel ids from list_notification_channels. Replaces the current set on update.'),
  // Not metadataFiltersSchema: its default([]) would make a partial update wipe the stored filters.
  metadataFilters: z.array(metadataFilterSchema).max(10).optional(),
  query: z.string().max(2000).nullable().optional(),
  renotifyMinutes: z.number().int().min(5).max(1440).nullable().optional(),
  metricConfig: metricAlertConfigSchema.optional().describe('Metric rules only.'),
  spanConfig: spanAlertConfigSchema.optional().describe('Span rules only: measure, filters, groupBy, condition, threshold, window, forEvaluations, severity, minSpans.'),
};

// Strict: webhookUrl, emailRecipients and any other unknown key are rejected, not ignored.
const createRuleInput = z
  .object({
    projectId: z.string().optional().describe('Project id from list_projects. Omit for an organization-wide rule (needs a credential that reaches every project).'),
    organizationId: z.string().optional().describe('Organization id, only for an organization-wide rule when the credential reaches several organizations.'),
    ...ruleFields,
  })
  .strict();

const { name: _name, ...patchFields } = ruleFields;
const updateRuleInput = z
  .object({
    ruleId: z.string().uuid({ message: 'ruleId must be a UUID' }).describe('Alert rule id from list_alert_rules.'),
    name: ruleFields.name.optional(),
    ...patchFields,
  })
  .strict();

const snoozeRuleInput = z
  .object({
    ruleId: z.string().uuid({ message: 'ruleId must be a UUID' }).describe('Alert rule id from list_alert_rules.'),
    until: z.string().datetime({ offset: true }).nullable().describe('ISO 8601 date with offset, in the future and within 365 days. null ends the snooze.'),
  })
  .strict();

/** A rule never gives access to a data kind the credential lacks: metric rules need metrics, span rules traces, log based rules logs. */
function requireRuleKind(ctx: McpAccessContext, alertType: string | undefined): void {
  const kind = alertType === 'metric' ? 'metrics' : alertType === 'span' ? 'traces' : 'logs';
  if (!ctx.scopes.has(kind)) {
    throw new McpToolError(`This credential needs the ${kind} data kind to manage this type of alert rule`);
  }
}

/** Mirrors the REST body refinements that a strict tool schema cannot express. */
function assertRuleShape(
  input: {
    alertType?: string;
    level?: unknown[];
    threshold?: number;
    timeWindow?: number;
    baselineType?: unknown;
    deviationMultiplier?: unknown;
    metricConfig?: unknown;
    spanConfig?: unknown;
  },
  creating: boolean,
): void {
  if (input.alertType === 'rate_of_change' && (!input.baselineType || input.deviationMultiplier == null)) {
    throw new McpToolError('Rate-of-change alerts require baselineType and deviationMultiplier');
  }
  if (!creating) return;
  if (input.alertType === 'metric') {
    if (!input.metricConfig) throw new McpToolError('Metric alerts require metricConfig');
    return;
  }
  if (input.alertType === 'span') {
    if (!input.spanConfig) throw new McpToolError('Span alerts require spanConfig');
    if (input.metricConfig !== undefined) throw new McpToolError('metricConfig is only supported on metric alerts');
    return;
  }
  if (input.spanConfig !== undefined) throw new McpToolError('spanConfig is only supported on span alerts');
  if (input.metricConfig !== undefined) throw new McpToolError('metricConfig is only supported on metric alerts');
  if (!input.level || input.level.length === 0) throw new McpToolError('At least one level is required');
  if (input.threshold === undefined) throw new McpToolError('threshold is required');
  if (input.timeWindow === undefined) throw new McpToolError('timeWindow is required');
}

/**
 * The project a metric rule is stored under, by the same rule as the alerts
 * service: the query's project when it names exactly one, else none (organization-wide).
 */
function storedMetricProject(config: MetricAlertConfig): string | null {
  const ids = config.query.projectIds;
  return ids && ids.length === 1 ? ids[0] : null;
}

/** Stored organization-wide means full reach is needed; a single project must be reachable. */
function assertMetricStorageReachable(ctx: McpAccessContext, organizationId: string, config: MetricAlertConfig): void {
  const projectId = storedMetricProject(config);
  if (projectId === null) {
    requireFullOrganization(ctx, organizationId, 'A metric alert over several projects or every project');
    return;
  }
  if (!reachableProjectIds(ctx, organizationId).has(projectId)) {
    throw new McpToolError('Project not found or not accessible');
  }
}

async function ruleView(ctx: McpAccessContext, base: RequestContext, organizationId: string, rule: AlertRule) {
  const channels = await inOrganization(base, organizationId, () =>
    notificationChannelsService.getChannelsForAlertRules([rule.id], organizationId),
  );
  return { rule: toAlertRuleView(rule, ctx, (channels.get(rule.id) ?? []).map(toChannelView)) };
}

/** The rule and its organization, only when it exists and this credential reaches it. */
async function loadWritableRule(ctx: McpAccessContext, base: RequestContext, ruleId: string) {
  for (const organizationId of new Set(ctx.projects.map((p) => p.organizationId))) {
    const rule = await inOrganization(base, organizationId, () => alertsService.getAlertRule(ruleId, organizationId));
    if (!rule) continue;
    assertItemReachable(ctx, { organizationId, projectId: rule.projectId }, 'Alert rule');
    return { rule, organizationId };
  }
  throw new McpToolError('Alert rule not found or not accessible');
}

function registerAlertWriteTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.writeScopes.has('alerts')) return;
  const annotations = { readOnlyHint: false, destructiveHint: false };

  server.registerTool(
    'create_alert_rule',
    {
      description:
        'Create an alert rule in a project, or an organization-wide rule when projectId is omitted. ' +
        'Notification goes to channels only (channelIds from list_notification_channels); ' +
        'webhook URLs and email recipients cannot be set here.',
      inputSchema: createRuleInput,
      annotations,
    },
    (args) =>
      runTool('create_alert_rule', async () => {
        requireWrite(ctx, 'alerts');
        assertRuleShape(args, true);
        requireRuleKind(ctx, args.alertType ?? 'threshold');
        const metric = args.metricConfig as MetricAlertConfig | undefined;
        // The project the rule will be stored under: a metric rule follows its query, not projectId.
        let projectId: string | undefined = args.projectId;
        if (args.alertType === 'span' && projectId === undefined) {
          // A span rule belongs to one project: it is never organization-wide.
          throw new McpToolError('Project not found or not accessible');
        }
        if (metric) {
          const stored = storedMetricProject(metric) ?? undefined;
          if (args.projectId !== undefined && args.projectId !== stored) {
            throw new McpToolError(
              'projectId must be the single project named in the metric query; omit it for a query over several projects or every project (organization-wide)',
            );
          }
          projectId = stored;
        }
        let organizationId: string;
        if (projectId !== undefined) {
          const project = pickProject(ctx, projectId);
          if (args.organizationId !== undefined && args.organizationId !== project.organizationId) {
            throw new McpToolError('Organization not found or not accessible');
          }
          organizationId = project.organizationId;
        } else {
          organizationId = pickOrganization(ctx, args.organizationId);
          requireFullOrganization(ctx, organizationId, 'An organization-wide alert rule');
        }
        const actor = await resolveActor(ctx, organizationId);
        requireAdmin(actor, 'Changing alert rules');
        checkWriteRate(ctx); // counts attempts, including ones refused below by the command

        const { organizationId: _org, projectId: _project, ...fields } = args;
        const rule = await asToolError(() =>
          inOrganization(base, organizationId, () =>
            createAlertRuleChecked({
              ...fields,
              organizationId,
              projectId: projectId ?? null,
            } as CreateAlertRuleCommandInput),
          ),
        );
        await recordMcpWrite(ctx, actor, {
          organizationId,
          action: 'rule.created',
          resourceType: 'alert_rule',
          resourceId: rule.id,
          metadata: {
            name: rule.name,
            threshold: (rule.metricConfig ?? rule.spanConfig)?.threshold ?? rule.threshold,
            alertType: rule.alertType,
          },
        });
        return ruleView(ctx, base, organizationId, rule);
      }),
  );

  server.registerTool(
    'update_alert_rule',
    {
      description:
        'Change an alert rule: only the fields you send are changed. Includes enabled and channelIds ' +
        "(channelIds replaces the rule's channels). Disabling a rule (enabled false) resolves its open incident and sends the resolve notifications. " +
        'Webhook URLs and email recipients cannot be set here. Metric rules need the metrics data kind, span rules the traces data kind, log based rules the logs data kind.',
      inputSchema: updateRuleInput,
      annotations,
    },
    (args) =>
      runTool('update_alert_rule', async () => {
        requireWrite(ctx, 'alerts');
        const { rule: existing, organizationId } = await loadWritableRule(ctx, base, args.ruleId);
        assertRuleShape(args, false);
        requireRuleKind(ctx, existing.alertType);
        if (args.alertType !== undefined && args.alertType !== existing.alertType) requireRuleKind(ctx, args.alertType);
        if (args.metricConfig) assertMetricStorageReachable(ctx, organizationId, args.metricConfig as MetricAlertConfig);
        const actor = await resolveActor(ctx, organizationId);
        requireAdmin(actor, 'Changing alert rules');
        checkWriteRate(ctx); // counts attempts, including ones refused below by the command

        const { ruleId, ...patch } = args;
        const rule = await asToolError(() =>
          inOrganization(base, organizationId, () =>
            updateAlertRuleChecked(existing.id, organizationId, patch as UpdateAlertRuleCommandInput),
          ),
        );
        if (!rule) throw new McpToolError('Alert rule not found or not accessible');
        await recordMcpWrite(ctx, actor, {
          organizationId,
          action: 'rule.updated',
          resourceType: 'alert_rule',
          resourceId: ruleId,
          metadata: { updatedFields: Object.keys(patch) },
        });
        return ruleView(ctx, base, organizationId, rule);
      }),
  );

  server.registerTool(
    'snooze_alert_rule',
    {
      description: 'Snooze an alert rule until a date (at most 365 days ahead), or pass until null to end the snooze.',
      inputSchema: snoozeRuleInput,
      annotations,
    },
    (args) =>
      runTool('snooze_alert_rule', async () => {
        requireWrite(ctx, 'alerts');
        const { rule: existing, organizationId } = await loadWritableRule(ctx, base, args.ruleId);
        const actor = await resolveActor(ctx, organizationId);
        requireAdmin(actor, 'Changing alert rules');
        checkWriteRate(ctx); // counts attempts, including ones refused below by the command

        const until = args.until === null ? null : new Date(args.until);
        const rule = await asToolError(() =>
          inOrganization(base, organizationId, () => snoozeAlertRuleChecked(existing.id, organizationId, until)),
        );
        if (!rule) throw new McpToolError('Alert rule not found or not accessible');
        await recordMcpWrite(ctx, actor, {
          organizationId,
          action: 'rule.updated',
          resourceType: 'alert_rule',
          resourceId: args.ruleId,
          metadata: { updatedFields: ['snoozedUntil'], snoozedUntil: until ? until.toISOString() : null },
        });
        return ruleView(ctx, base, organizationId, rule);
      }),
  );
}
