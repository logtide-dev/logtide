import { metricAlertTarget } from '@logtide/shared';
import type { AlertHistoryRowWithOrg, AlertRule } from '../alerts/service.js';
import type { McpAccessContext } from './access-context.js';
import type { McpChannelView } from './views/channels.js';

// Views are built field by field: alert delivery settings (webhookUrl,
// emailRecipients), metadata filters, baseline/metric metadata and delivery
// errors are never copied, so adding a column to a source type cannot leak it.

export interface McpAlertRuleView {
  id: string;
  name: string;
  enabled: boolean;
  alertType: string;
  scope: 'project' | 'organization';
  projectId: string | null;
  projectName: string | null;
  condition: {
    service: string | null;
    level: string[] | null;
    threshold: number | null;
    timeWindowMinutes: number | null;
    query: string | null;
    metric: {
      metricName: string | null;
      aggregation: string | null;
      operator: string;
      threshold: number;
    } | null;
    span: {
      measure: string;
      operator: string;
      threshold: number;
      window: string;
      groupBy: string[];
      minSpans: number;
    } | null;
  };
  channels: McpChannelView[];
  state: string;
  lastTriggeredAt: string | null;
  snoozedUntil: string | null;
  /** Last evaluation that worked: `state` is as of then. */
  lastEvaluatedAt: string | null;
  /** Why the last evaluation failed, null when it worked. Written for people, never engine text. */
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface McpAlertHistoryView {
  id: string;
  ruleId: string;
  ruleName: string;
  alertType: string;
  scope: 'project' | 'organization';
  projectId: string | null;
  triggeredAt: string;
  threshold: number | null;
  value: number | null;
  valueRedacted: boolean;
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function metricCondition(rule: AlertRule): McpAlertRuleView['condition']['metric'] {
  const config = rule.metricConfig;
  if (!config) return null;
  const target = metricAlertTarget(config.query);
  let metricName: string | null = null;
  let aggregation: string | null = null;
  if (target?.kind === 'query') {
    const spec = config.query.queries.find((q) => q.id === target.id);
    metricName = spec?.metricName ?? null;
    aggregation = spec?.aggregation ?? null;
  } else if (target?.kind === 'formula') {
    metricName = config.query.formulas.find((f) => f.id === target.id)?.expression ?? null;
  }
  return { metricName, aggregation, operator: config.condition, threshold: config.threshold };
}

function spanCondition(rule: AlertRule): McpAlertRuleView['condition']['span'] {
  const config = rule.spanConfig;
  if (!config) return null;
  // Filters are not copied: their values (operation names, attribute clauses) are the owner's data.
  return {
    measure: config.measure,
    operator: config.condition,
    threshold: config.threshold,
    window: config.window,
    groupBy: [...config.groupBy],
    minSpans: config.minSpans,
  };
}

export function toAlertRuleView(
  rule: AlertRule,
  ctx: McpAccessContext,
  channels: McpChannelView[] = [],
): McpAlertRuleView {
  const metric = metricCondition(rule);
  const span = spanCondition(rule);
  const projectName = rule.projectId
    ? (ctx.projects.find((p) => p.id === rule.projectId)?.name ?? null)
    : null;
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    alertType: rule.alertType,
    scope: rule.projectId ? 'project' : 'organization',
    projectId: rule.projectId,
    projectName,
    condition: {
      service: rule.service ?? null,
      level: rule.level?.length ? [...rule.level] : null,
      threshold: metric || span ? null : rule.threshold,
      timeWindowMinutes: metric || span ? null : rule.timeWindow,
      query: rule.query ?? null,
      metric,
      span,
    },
    channels,
    state: rule.state,
    lastTriggeredAt: iso(rule.lastTriggeredAt),
    snoozedUntil: iso(rule.snoozedUntil),
    lastEvaluatedAt: iso(rule.lastEvaluatedAt),
    lastError: rule.lastError ?? null,
    lastErrorAt: iso(rule.lastErrorAt),
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function toAlertHistoryView(row: AlertHistoryRowWithOrg, ctx: McpAccessContext): McpAlertHistoryView {
  const orgWide = row.projectId === null;
  // An org-wide count aggregates logs of every project of the organization,
  // so it is only shown to a context that reaches all of them.
  // A metric rule can carry a project_id yet aggregate over the whole
  // organization (its query projectIds are not tied to the column), so a metric
  // row counts as organization-wide unless its query lists only reachable projects.
  const reachable = new Set(ctx.projects.map((p) => p.id));
  const queryIds = row.metricQueryProjectIds;
  const metricWithinContext =
    Array.isArray(queryIds) && queryIds.length > 0 && queryIds.every((id) => reachable.has(id));
  const aggregatesOrganization = orgWide || (row.alertType === 'metric' && !metricWithinContext);
  const redacted = aggregatesOrganization && !ctx.fullOrganizations.has(row.organizationId);
  // Metric and span rows store log_count 0 and the rule threshold column is
  // neutral: the observed value and the real threshold live in metricMetadata.
  // Only those two numbers are read from it (no labels, no group key). A span
  // rule belongs to one project, so its row is never organization-wide.
  const isMetric = row.alertType === 'metric' || row.alertType === 'span';
  const meta =
    isMetric && row.metricMetadata && typeof row.metricMetadata === 'object'
      ? (row.metricMetadata as unknown as Record<string, unknown>)
      : null;
  const rawValue = isMetric ? finiteNumber(meta?.value) : row.logCount;
  return {
    id: row.id,
    ruleId: row.ruleId,
    ruleName: row.ruleName,
    alertType: row.alertType,
    scope: orgWide ? 'organization' : 'project',
    projectId: row.projectId,
    triggeredAt: iso(row.triggeredAt) as string,
    threshold: isMetric ? finiteNumber(meta?.threshold) : (row.threshold ?? null),
    value: redacted ? null : rawValue,
    valueRedacted: redacted,
  };
}
