import { sql, type Expression, type ExpressionBuilder, type SqlBool, type Selectable, type Transaction } from 'kysely';
import { db } from '../../database/connection.js';
import { writeCompressed } from '../../database/compressed-writes.js';
import type {
  LogLevel,
  MetadataFilter,
  MetricAlertConfig,
  MetricAlertInstancePayload,
  SpanAlertConfig,
  SpanAlertInstanceContext,
} from '@logtide/shared';
import { METRIC_ALERT_WINDOW_MINUTES } from '@logtide/shared';
import type {
  AlertRulesTable,
  AlertType,
  AlertRuleState,
  BaselineType,
  BaselineMetadata,
  Database,
} from '../../database/types.js';
import { baselineCalculator } from './baseline-calculator.js';
import {
  compileAlertQuery,
  filterToReservoirParams,
  normalizeAlertQuery,
  type AlertLogFilter,
} from './alert-query.js';
import { AlertRuleInputError } from './validation.js';
import {
  decideRateOfChange,
  decideThreshold,
  type LifecycleDecision,
  type LifecycleSnapshot,
  type RateOfChangeSignal,
} from './lifecycle.js';
import { openAlertIncident, resolveAlertIncident } from './incident-sync.js';
import {
  evaluateMetricRule,
  forgetBreaches,
  metricInstancePayload,
  metricWindowFromConfig,
  takeMetricInstances,
  usesInstances,
  type MetricInstanceRow,
} from './metric-evaluator.js';
import { runLogAlertPass } from './log-pass.js';
import { withinReadLimit } from './query-limit.js';
import { gapOf, NOT_EVALUATED_WHILE_OFF, type CheckGap } from './minute-windows.js';
import { checksStopped, keepSustainedChecks, sustainedChecks, WITHOUT_EVALUATION_STATE, WITHOUT_SUSTAINED } from './rule-health.js';
import { runSpanAlertPass, type DeliverAlertResults } from './span-pass.js';
import { spanAlertSource, spanInstanceContext } from './span-evaluator.js';
import type { AlertEvaluationResult, AlertNotificationJobData, AlertNotificationKind } from './types.js';
import { notificationChannelsService } from '../notification-channels/index.js';
import { reservoir } from '../../database/reservoir.js';
import { hooks } from '../../hooks/index.js';

// Preview types
export type { LogLevel } from '@logtide/shared';
export type PreviewRange = '1d' | '7d' | '14d' | '30d';

export interface PreviewAlertRuleInput {
  organizationId: string;
  projectId?: string | null;
  service?: string | null;
  level: LogLevel[];
  threshold: number;
  timeWindow: number; // minutes
  previewRange: PreviewRange;
  /** Logs query (threshold rules); blank means none. */
  query?: string | null;
  metadataFilters?: MetadataFilter[];
}

export interface PreviewIncident {
  id: string;
  startTime: Date;
  endTime: Date;
  durationMinutes: number;
  triggerCount: number;
  peakValue: number;
  averageValue: number;
  sampleLogs: Array<{
    time: Date;
    service: string;
    level: string;
    message: string;
    traceId?: string;
  }>;
}

export interface PreviewStatistics {
  incidents: {
    averageDuration: number;
    maxDuration: number;
    minDuration: number;
  };
  temporalPatterns: {
    byDayOfWeek: Array<{ day: string; count: number }>;
    byHourOfDay: Array<{ hour: number; count: number }>;
  };
  thresholdAnalysis: {
    percentAboveThreshold: number;
    p50Value: number;
    p95Value: number;
    p99Value: number;
  };
}

export interface PreviewSuggestion {
  type: 'threshold_too_low' | 'threshold_too_high' | 'time_based_pattern' | 'no_data';
  severity: 'info' | 'warning';
  message: string;
  detail?: string;
  recommendedValue?: number;
}

export interface PreviewAlertRuleOutput {
  summary: {
    totalTriggers: number;
    totalIncidents: number;
    affectedServices: string[];
    timeRange: {
      from: Date;
      to: Date;
    };
  };
  incidents: PreviewIncident[];
  statistics: PreviewStatistics;
  suggestions: PreviewSuggestion[];
}

export interface AlertRule {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  enabled: boolean;
  service: string | null;
  level: ('debug' | 'info' | 'warn' | 'error' | 'critical')[];
  threshold: number;
  timeWindow: number;
  alertType: AlertType;
  baselineType: BaselineType | null;
  deviationMultiplier: number | null;
  minBaselineValue: number | null;
  cooldownMinutes: number | null;
  sustainedMinutes: number | null;
  emailRecipients: string[];
  webhookUrl: string | null;
  metadataFilters: MetadataFilter[];
  // 1.6 lifecycle (migration 065)
  query: string | null;
  state: AlertRuleState;
  lastTriggeredAt: Date | null;
  lastEvaluatedAt: Date | null;
  lastNotifiedAt: Date | null;
  snoozedUntil: Date | null;
  renotifyMinutes: number | null;
  /** 1.8 metric rules (alertType 'metric'): the rule definition; null on log rules. */
  metricConfig: MetricAlertConfig | null;
  /** 1.9 span rules (alertType 'span'): the rule definition; null on other rules. */
  spanConfig: SpanAlertConfig | null;
  /** Why the last evaluation failed; null when it succeeded. */
  lastError: string | null;
  lastErrorAt: string | null;
  /** The last time nobody checked the rule for (the worker was down, or it failed for long); null when never. */
  lastGap: CheckGap | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateAlertRuleInput {
  organizationId: string;
  projectId?: string | null;
  name: string;
  enabled?: boolean;
  service?: string | null;
  level: ('debug' | 'info' | 'warn' | 'error' | 'critical')[];
  threshold: number;
  timeWindow: number;
  alertType?: AlertType;
  baselineType?: BaselineType | null;
  deviationMultiplier?: number | null;
  minBaselineValue?: number | null;
  cooldownMinutes?: number | null;
  sustainedMinutes?: number | null;
  emailRecipients: string[];
  webhookUrl?: string | null;
  metadataFilters?: MetadataFilter[] | null;
  /** Grammar query (threshold rules only); blank is stored as null. */
  query?: string | null;
  /** Threshold and metric rules, 5 to 1440. */
  renotifyMinutes?: number | null;
  /** Metric rules only (alertType 'metric'). */
  metricConfig?: MetricAlertConfig | null;
  /** Span rules only (alertType 'span'); projectId is required there. */
  spanConfig?: SpanAlertConfig | null;
}

export interface UpdateAlertRuleInput {
  name?: string;
  enabled?: boolean;
  service?: string | null;
  level?: ('debug' | 'info' | 'warn' | 'error' | 'critical')[];
  threshold?: number;
  timeWindow?: number;
  alertType?: AlertType;
  baselineType?: BaselineType | null;
  deviationMultiplier?: number | null;
  minBaselineValue?: number | null;
  cooldownMinutes?: number | null;
  sustainedMinutes?: number | null;
  emailRecipients?: string[];
  webhookUrl?: string | null;
  metadataFilters?: MetadataFilter[] | null;
  query?: string | null;
  renotifyMinutes?: number | null;
  metricConfig?: MetricAlertConfig | null;
  spanConfig?: SpanAlertConfig | null;
}

function toDateOrNull(value: Date | string | null | undefined): Date | null {
  return value == null ? null : new Date(value);
}

/** The lifecycle columns of a stored rule, as the state machine reads them. */
function lifecycleSnapshot(rule: Selectable<AlertRulesTable>): LifecycleSnapshot {
  return {
    state: rule.state ?? 'ok',
    lastTriggeredAt: toDateOrNull(rule.last_triggered_at),
    lastNotifiedAt: toDateOrNull(rule.last_notified_at),
    snoozedUntil: toDateOrNull(rule.snoozed_until),
    renotifyMinutes: rule.renotify_minutes != null ? Number(rule.renotify_minutes) : null,
  };
}

/**
 * Log threshold stored on span rules, whose real one is in span_config. A worker
 * older than 1.9 takes a span rule for a log rule and fires it at
 * `count >= threshold`: this one (the largest INTEGER) is never reached. The API
 * returns 0.
 */
const SPAN_RULE_LOG_THRESHOLD = 2_147_483_647;

function logThreshold(row: { alert_type?: string | null; threshold: number }): number {
  return row.alert_type === 'span' ? 0 : row.threshold;
}

/** What a rule was when it was switched off, to close what it left open. */
export interface StoppedAlertRule {
  previous: Pick<
    Selectable<AlertRulesTable>,
    'id' | 'organization_id' | 'project_id' | 'name' | 'alert_type' | 'threshold' | 'time_window' | 'state' | 'last_triggered_at' | 'last_notified_at' | 'metric_config' | 'span_config' | 'metadata'
  >;
  firingInstances: MetricInstanceRow[];
  row: Selectable<AlertRulesTable>;
}

/** The projects a log rule reads. Only projects of the organization count. */
function projectsOfRule(rule: Pick<Selectable<AlertRulesTable>, 'project_id'>, orgProjectIds: string[]): string[] {
  return rule.project_id ? orgProjectIds.filter((id) => id === rule.project_id) : orgProjectIds;
}

export class AlertsService {
  /**
   * Create a new alert rule
   */
  async createAlertRule(input: CreateAlertRuleInput): Promise<AlertRule> {
    if (input.alertType === 'metric') return this.createMetricAlertRule(input);
    if (input.alertType === 'span') return this.createSpanAlertRule(input);
    const alertRule = await db
      .insertInto('alert_rules')
      .values({
        organization_id: input.organizationId,
        project_id: input.projectId || null,
        name: input.name,
        enabled: input.enabled ?? true,
        service: input.service || null,
        level: input.level,
        threshold: input.threshold,
        time_window: input.timeWindow,
        alert_type: input.alertType || 'threshold',
        baseline_type: input.baselineType || null,
        deviation_multiplier: input.deviationMultiplier || null,
        min_baseline_value: input.minBaselineValue ?? null,
        cooldown_minutes: input.cooldownMinutes || null,
        sustained_minutes: input.sustainedMinutes || null,
        email_recipients: input.emailRecipients,
        webhook_url: input.webhookUrl || null,
        metadata_filters: sql`${JSON.stringify(input.metadataFilters ?? [])}::jsonb`,
        query: normalizeAlertQuery(input.query),
        renotify_minutes: input.renotifyMinutes ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return this.mapAlertRule(alertRule);
  }

  /**
   * Create a metric rule: the definition lives in metric_config; the log
   * columns get neutral values (no levels, threshold 0, time_window = the
   * evaluation window in minutes). project_id is the query's project when it
   * reads exactly one, else null (org-wide).
   */
  private async createMetricAlertRule(input: CreateAlertRuleInput): Promise<AlertRule> {
    const config = input.metricConfig;
    if (!config) throw new AlertRuleInputError('Metric alerts require a metric configuration');
    const projectIds = config.query.projectIds;
    const alertRule = await db
      .insertInto('alert_rules')
      .values({
        organization_id: input.organizationId,
        project_id: projectIds && projectIds.length === 1 ? projectIds[0] : null,
        name: input.name,
        enabled: input.enabled ?? true,
        service: null,
        level: [],
        threshold: 0,
        time_window: METRIC_ALERT_WINDOW_MINUTES[config.window],
        alert_type: 'metric',
        email_recipients: input.emailRecipients,
        webhook_url: input.webhookUrl || null,
        metadata_filters: sql`'[]'::jsonb`,
        renotify_minutes: input.renotifyMinutes ?? null,
        metric_config: JSON.stringify(config),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return this.mapAlertRule(alertRule);
  }

  /**
   * Create a span rule: the definition lives in span_config and the rule
   * belongs to its project (NOT NULL by CHECK); the log columns get neutral
   * values (no levels, SPAN_RULE_LOG_THRESHOLD, time_window = the evaluation
   * window in minutes).
   */
  private async createSpanAlertRule(input: CreateAlertRuleInput): Promise<AlertRule> {
    const config = input.spanConfig;
    if (!config) throw new AlertRuleInputError('Span alerts require a span configuration');
    if (!input.projectId) throw new AlertRuleInputError('A span alert belongs to one project');
    const alertRule = await db
      .insertInto('alert_rules')
      .values({
        organization_id: input.organizationId,
        project_id: input.projectId,
        name: input.name,
        enabled: input.enabled ?? true,
        service: null,
        level: [],
        threshold: SPAN_RULE_LOG_THRESHOLD,
        time_window: METRIC_ALERT_WINDOW_MINUTES[config.window],
        alert_type: 'span',
        email_recipients: input.emailRecipients,
        webhook_url: input.webhookUrl || null,
        metadata_filters: sql`'[]'::jsonb`,
        renotify_minutes: input.renotifyMinutes ?? null,
        span_config: JSON.stringify(config),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return this.mapAlertRule(alertRule);
  }

  /**
   * Count alert rules for an org (used for the alerts.max_rules capability check).
   * Counts ALL rules, including disabled ones: the cap is on configured rules.
   */
  async countAlertRules(organizationId: string): Promise<number> {
    const row = await db
      .selectFrom('alert_rules')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /**
   * Get all alert rules for an organization
   */
  async getAlertRules(
    organizationId: string,
    options?: { projectId?: string | null; enabledOnly?: boolean }
  ): Promise<AlertRule[]> {
    let query = db
      .selectFrom('alert_rules')
      .selectAll()
      .where('organization_id', '=', organizationId);

    if (options?.projectId !== undefined) {
      if (options.projectId === null) {
        // Get only org-level alerts (projectId is null)
        query = query.where('project_id', 'is', null);
      } else {
        // Get alerts for specific project OR org-level alerts
        query = query.where((eb) =>
          eb.or([
            eb('project_id', '=', options.projectId!),
            eb('project_id', 'is', null),
          ])
        );
      }
    }

    if (options?.enabledOnly) {
      query = query.where('enabled', '=', true);
    }

    const rules = await query.orderBy('created_at', 'desc').execute();

    return rules.map(this.mapAlertRule);
  }

  /**
   * Get alert rule by ID
   */
  async getAlertRule(id: string, organizationId: string): Promise<AlertRule | null> {
    const rule = await db
      .selectFrom('alert_rules')
      .selectAll()
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    return rule ? this.mapAlertRule(rule) : null;
  }

  /**
   * Update alert rule
   */
  async updateAlertRule(
    id: string,
    organizationId: string,
    input: UpdateAlertRuleInput
  ): Promise<AlertRule | null> {
    const updateData: any = {
      updated_at: new Date(),
    };

    if (input.name !== undefined) updateData.name = input.name;
    if (input.enabled !== undefined) updateData.enabled = input.enabled;
    if (input.service !== undefined) updateData.service = input.service;
    if (input.level !== undefined) updateData.level = input.level;
    if (input.threshold !== undefined) updateData.threshold = input.threshold;
    if (input.timeWindow !== undefined) updateData.time_window = input.timeWindow;
    if (input.alertType !== undefined) updateData.alert_type = input.alertType;
    if (input.baselineType !== undefined) updateData.baseline_type = input.baselineType;
    if (input.deviationMultiplier !== undefined) updateData.deviation_multiplier = input.deviationMultiplier;
    if (input.minBaselineValue !== undefined) updateData.min_baseline_value = input.minBaselineValue;
    if (input.cooldownMinutes !== undefined) updateData.cooldown_minutes = input.cooldownMinutes;
    if (input.sustainedMinutes !== undefined) updateData.sustained_minutes = input.sustainedMinutes;
    if (input.emailRecipients !== undefined) updateData.email_recipients = input.emailRecipients;
    if (input.webhookUrl !== undefined) updateData.webhook_url = input.webhookUrl;
    if (input.metadataFilters !== undefined) updateData.metadata_filters = sql`${JSON.stringify(input.metadataFilters ?? [])}::jsonb`;
    if (input.query !== undefined) updateData.query = normalizeAlertQuery(input.query);
    if (input.renotifyMinutes !== undefined) updateData.renotify_minutes = input.renotifyMinutes;
    if (input.metricConfig !== undefined && input.metricConfig !== null) {
      updateData.metric_config = JSON.stringify(input.metricConfig);
      updateData.time_window = METRIC_ALERT_WINDOW_MINUTES[input.metricConfig.window];
      const ids = input.metricConfig.query.projectIds;
      updateData.project_id = ids && ids.length === 1 ? ids[0] : null;
    }
    if (input.spanConfig !== undefined && input.spanConfig !== null) {
      // The project never changes: only the definition and its window do.
      updateData.span_config = JSON.stringify(input.spanConfig);
      updateData.threshold = SPAN_RULE_LOG_THRESHOLD;
      updateData.time_window = METRIC_ALERT_WINDOW_MINUTES[input.spanConfig.window];
    }

    const redefined = [
      input.service, input.level, input.timeWindow, input.alertType, input.baselineType, input.metadataFilters,
      input.query, input.metricConfig, input.spanConfig, input.enabled, input.deviationMultiplier, input.minBaselineValue,
      input.sustainedMinutes,
    ].some((value) => value !== undefined);
    if (redefined) {
      // The recorded error and its pause belong to the earlier definition.
      updateData.last_error = null;
      updateData.last_error_at = null;
      updateData.consecutive_timeouts = 0;
      updateData.metadata = WITHOUT_SUSTAINED;
    }

    if (input.enabled === true) updateData.last_evaluated_at = NOT_EVALUATED_WHILE_OFF;

    if (input.enabled === false) {
      // A disabled rule is no longer evaluated (row A1): it is flipped to
      // disabled and ok under the rule row lock, then its incident is
      // resolved as manual and the resolve notifications are queued.
      const stopped = await this.stopRule(id, organizationId, updateData);
      if (!stopped) return null;
      await this.closeStopped(stopped);
      return this.mapAlertRule(stopped.row);
    }

    const definition = input.metricConfig ?? input.spanConfig;
    const rule = await db.transaction().execute(async (trx) => {
      if (definition) {
        const stored = await trx
          .selectFrom('alert_rules')
          .select(sql<boolean>`COALESCE(metric_config, span_config) IS DISTINCT FROM ${JSON.stringify(definition)}::jsonb`.as('changed'))
          .where('id', '=', id)
          .where('organization_id', '=', organizationId)
          .forUpdate()
          .executeTakeFirst();
        if (stored?.changed) await forgetBreaches(trx, { id, organization_id: organizationId });
      }
      return trx
        .updateTable('alert_rules')
        .set(updateData)
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .returningAll()
        .executeTakeFirst();
    });

    return rule ? this.mapAlertRule(rule) : null;
  }

  /**
   * Delete alert rule. A firing rule's incident is resolved as manual BEFORE
   * the delete (row A2): incidents.alert_rule_id is ON DELETE SET NULL, so
   * afterwards the incident could no longer be found by its rule.
   */
  async deleteAlertRule(id: string, organizationId: string): Promise<boolean> {
    // Disabled first under the rule row lock, so a running evaluation can no
    // longer apply a run or (re)open the incident; then the incident is
    // resolved while the rule still exists, then the row goes.
    const stopped = await this.stopRule(id, organizationId, { updated_at: new Date() });
    if (!stopped) return false;
    await this.closeStopped(stopped);

    const result = await db
      .deleteFrom('alert_rules')
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    return Number(result.numDeletedRows || 0) > 0;
  }

  /**
   * Set (or clear, with null) the snooze end of a rule. The lifecycle state
   * is not touched: the next evaluation applies T3/T6/T7/T10.
   */
  async snoozeAlertRule(id: string, organizationId: string, until: Date | null): Promise<AlertRule | null> {
    const rule = await db
      .updateTable('alert_rules')
      .set({ snoozed_until: until, updated_at: new Date() })
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .returningAll()
      .executeTakeFirst();

    return rule ? this.mapAlertRule(rule) : null;
  }

  /**
   * A user disabled or deleted a firing rule: resolve its incident as manual
   * and, when the episode had notified anyone, queue the same `resolved` job
   * the evaluator sends on recovery (webhook alert.resolved, PagerDuty
   * resolve). The rule's channels are snapshotted into the job because a
   * delete removes the links before the job runs. Queue failures are logged
   * and never block the disable or delete.
   */
  private async resolveFiringRule(
    rule: Pick<
      Selectable<AlertRulesTable>,
      'id' | 'organization_id' | 'project_id' | 'name' | 'alert_type' | 'threshold' | 'time_window' | 'last_triggered_at' | 'last_notified_at' | 'metric_config' | 'span_config'
    >,
    firingInstances: MetricInstanceRow[]
  ): Promise<void> {
    const now = new Date();
    const incidentId = await resolveAlertIncident(rule, 'manual', now);
    // A delete unlinks the incidents from the rule: remember which one spoke for it.
    const latest = await db
      .selectFrom('incidents')
      .select('id')
      .where('organization_id', '=', rule.organization_id)
      .where('alert_rule_id', '=', rule.id)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    const about = incidentId ?? latest?.id;
    if (usesInstances(rule.alert_type)) {
      await this.resolveFiringMetricInstances(rule, firingInstances, incidentId, now, about);
      return;
    }

    const lastTriggeredAt = toDateOrNull(rule.last_triggered_at);
    const lastNotifiedAt = toDateOrNull(rule.last_notified_at);
    const notified =
      lastNotifiedAt !== null && (lastTriggeredAt === null || lastNotifiedAt.getTime() >= lastTriggeredAt.getTime());
    if (!notified) return;

    try {
      const channels = await notificationChannelsService.getAlertRuleChannels(rule.id, rule.organization_id);
      const result: AlertEvaluationResult = {
        kind: 'resolved',
        rule_id: rule.id,
        rule_name: rule.name,
        organization_id: rule.organization_id,
        project_id: rule.project_id ?? null,
        alert_type: rule.alert_type,
        log_count: 0,
        threshold: rule.threshold,
        time_window: rule.time_window,
        firing_since: (lastTriggeredAt ?? now).toISOString(),
        resolved_at: now.toISOString(),
        incident_id: incidentId,
        ...(about && { about_incident_id: about }),
        ...(channels.length > 0 ? { channel_ids: channels.map((c) => c.id) } : {}),
      };
      const { createQueue } = await import('../../queue/connection.js');
      const { enqueueAlertNotifications } = await import('../../queue/jobs/alert-evaluation.js');
      await enqueueAlertNotifications([result], createQueue<AlertNotificationJobData>('alert-notifications'));
    } catch (error) {
      console.error(`[Alerts] Failed to queue the resolve of rule ${rule.id}:`, error);
    }
  }

  /**
   * A rule people were told is failing was turned off or deleted: queue what closes it
   * for them. A failure is logged and never blocks the disable or delete.
   */
  private async closeFailingChecks(
    rule: Pick<Selectable<AlertRulesTable>, 'id' | 'organization_id' | 'project_id' | 'name' | 'alert_type' | 'state' | 'metadata'>
  ): Promise<void> {
    try {
      const message = await checksStopped(rule, new Date());
      if (!message) return;
      const { createQueue } = await import('../../queue/connection.js');
      const { enqueueAlertResults } = await import('../../queue/jobs/alert-evaluation.js');
      await enqueueAlertResults([message], (name) => createQueue<AlertNotificationJobData>(name));
    } catch (error) {
      console.error(`[Alerts] Failed to close the failing checks of rule ${rule.id}:`, error);
    }
  }

  /**
   * Metric rule disabled or deleted while firing: one `resolved` job per
   * firing instance whose episode notified anyone (same as a recovery). The
   * instances were already forgotten by stopRule (a re-enabled rule starts
   * from scratch).
   */
  private async resolveFiringMetricInstances(
    rule: Pick<Selectable<AlertRulesTable>, 'id' | 'organization_id' | 'project_id' | 'name' | 'alert_type' | 'metric_config' | 'span_config'>,
    firing: MetricInstanceRow[],
    incidentId: string | null,
    now: Date,
    about?: string
  ): Promise<void> {
    const alertType = rule.alert_type === 'span' ? 'span' : 'metric';
    const spanConfig = alertType === 'span' ? (rule.span_config as SpanAlertConfig | null) : null;
    const config: Pick<MetricAlertConfig, 'condition' | 'threshold' | 'window' | 'forEvaluations'> | null =
      alertType === 'span' ? spanConfig : (rule.metric_config as MetricAlertConfig | null);
    try {
      const notified = firing.filter(
        (i) =>
          i.last_notified_at !== null &&
          (i.last_triggered_at === null || i.last_notified_at.getTime() >= i.last_triggered_at.getTime())
      );
      if (config && notified.length > 0) {
        const channels = await notificationChannelsService.getAlertRuleChannels(rule.id, rule.organization_id);
        // A span rule has no query to describe: the watched item is its measure.
        const window = spanConfig
          ? spanAlertSource(spanConfig)
          : metricWindowFromConfig(rule.metric_config as MetricAlertConfig);
        const spanContexts = spanConfig ? await this.lastSpanContexts(rule, notified) : null;
        const results: AlertEvaluationResult[] = notified.map((i) => ({
          kind: 'resolved',
          rule_id: rule.id,
          rule_name: rule.name,
          organization_id: rule.organization_id,
          project_id: rule.project_id ?? null,
          alert_type: alertType,
          log_count: 0,
          threshold: config.threshold,
          time_window: METRIC_ALERT_WINDOW_MINUTES[config.window],
          firing_since: (i.last_triggered_at ?? now).toISOString(),
          resolved_at: now.toISOString(),
          incident_id: incidentId,
          ...(about && { about_incident_id: about }),
          ...(channels.length > 0 ? { channel_ids: channels.map((c) => c.id) } : {}),
          metric: {
            ...metricInstancePayload(config, window, { groupKey: i.group_key, labels: i.labels, value: i.last_value }, 'recovered'),
            ...(spanConfig && rule.project_id
              ? {
                  span:
                    spanContexts?.get(i.group_key) ??
                    spanInstanceContext(spanConfig, rule.project_id, i.last_notified_at ?? now, {
                      stored: 0,
                      estimated: false,
                      groupsCapped: false,
                    }),
                }
              : {}),
          },
        }));
        const { createQueue } = await import('../../queue/connection.js');
        const { enqueueAlertNotifications } = await import('../../queue/jobs/alert-evaluation.js');
        await enqueueAlertNotifications(results, createQueue<AlertNotificationJobData>('alert-notifications'));
      }
    } catch (error) {
      console.error(`[Alerts] Failed to queue the resolve of metric rule ${rule.id}:`, error);
    }
  }

  /**
   * Span context of the last notification of every given instance (the window
   * that breached), from the rule's history. No query runs on disable or delete.
   */
  private async lastSpanContexts(
    rule: { id: string; organization_id: string },
    instances: MetricInstanceRow[]
  ): Promise<Map<string, SpanAlertInstanceContext>> {
    const rows = await db
      .selectFrom('alert_history')
      .innerJoin('alert_rules', 'alert_rules.id', 'alert_history.rule_id')
      .select('alert_history.metric_metadata')
      .distinctOn(sql`alert_history.metric_metadata->>'group_key'`)
      .where('alert_history.rule_id', '=', rule.id)
      .where('alert_rules.organization_id', '=', rule.organization_id)
      .where(sql<string>`alert_history.metric_metadata->>'group_key'`, 'in', instances.map((i) => i.group_key))
      .orderBy(sql`alert_history.metric_metadata->>'group_key'`)
      .orderBy('alert_history.triggered_at', 'desc')
      .execute();
    const contexts = new Map<string, SpanAlertInstanceContext>();
    for (const row of rows) {
      const metric = row.metric_metadata as MetricAlertInstancePayload | null;
      if (metric?.span) contexts.set(metric.group_key, metric.span);
    }
    return contexts;
  }

  /**
   * Disable a rule under its row lock (SELECT ... FOR UPDATE, the lock the
   * evaluation takes before applying a run): `enabled = false`, state ok,
   * plus `set`, and the metric instances are forgotten in the same
   * transaction. An evaluation that already holds the lock finishes first; one
   * that comes later finds the rule disabled and applies nothing. Returns the
   * lifecycle state before the change, the firing metric instances and the
   * updated row, or null when the rule is not in the organization.
   */
  private async stopRule(
    id: string,
    organizationId: string,
    set: Record<string, unknown>,
    within?: Transaction<Database>
  ): Promise<StoppedAlertRule | null> {
    const stop = async (trx: Transaction<Database>): Promise<StoppedAlertRule | null> => {
      const previous = await trx
        .selectFrom('alert_rules')
        .select(['id', 'organization_id', 'project_id', 'name', 'alert_type', 'threshold', 'time_window', 'state', 'last_triggered_at', 'last_notified_at', 'metric_config', 'span_config', 'metadata'])
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .forUpdate()
        .executeTakeFirst();
      if (!previous) return null;

      // Pending breach counters of a disabled rule start over when re-enabled.
      const firingInstances = usesInstances(previous.alert_type) ? await takeMetricInstances(trx, previous) : [];

      const row = await trx
        .updateTable('alert_rules')
        .set({ ...set, enabled: false, state: 'ok', metadata: WITHOUT_EVALUATION_STATE })
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .returningAll()
        .executeTakeFirstOrThrow();
      return { previous, firingInstances, row };
    };
    return within ? stop(within) : db.transaction().execute(stop);
  }

  /**
   * Switch a rule on or off inside the transaction of the caller, for what must
   * change together with it. What comes back after switching off a rule goes to
   * `closeStopped` once the transaction has committed.
   */
  async switchWithin(
    trx: Transaction<Database>,
    id: string,
    organizationId: string,
    enabled: boolean
  ): Promise<StoppedAlertRule | null> {
    const set = { updated_at: new Date(), last_error: null, last_error_at: null, consecutive_timeouts: 0 };
    if (!enabled) return this.stopRule(id, organizationId, set, trx);
    await trx
      .updateTable('alert_rules')
      .set({ ...set, enabled: true, last_evaluated_at: NOT_EVALUATED_WHILE_OFF })
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .execute();
    return null;
  }

  /** Closes what a rule left open when it was switched off: its incident, and the messages about its checks failing. */
  async closeStopped(stopped: StoppedAlertRule): Promise<void> {
    if (stopped.previous.state === 'firing') {
      await this.resolveFiringRule(stopped.previous, stopped.firingInstances);
    }
    await this.closeFailingChecks(stopped.previous);
  }

  /**
   * Evaluate the enabled log and metric rules that are due once and apply the lifecycle
   * state machine (`lifecycle.ts`), organization by organization (see log-pass.ts).
   * Returns the notifications to enqueue: `triggered` and `renotify` (one alert_history
   * row each), `resolved`, and the messages about rules that keep failing. Steady firing,
   * snoozed transitions and lost compare-and-sets return nothing. With `deliver` they are
   * also handed over rule by rule, without waiting for the slower organizations.
   *
   * `now` fixes the clock (tests); otherwise each rule uses the time it starts at.
   *
   * A rule whose evaluation fails (stored query no longer parses, time limit, engine
   * error) keeps its state and `last_evaluated_at`, shows the reason in `last_error` and
   * never blocks the other rules.
   */
  async checkAlertRules(options: { now?: Date; deliver?: DeliverAlertResults } = {}): Promise<AlertEvaluationResult[]> {
    return runLogAlertPass({
      ...options,
      evaluate: async (rule, projectIds, now, worked) => {
        if (rule.alert_type === 'metric') return evaluateMetricRule(rule, now, worked);
        const result = await this.checkRule(rule, projectIds, now, worked);
        return result ? [result] : [];
      },
    });
  }

  /**
   * Evaluate the enabled span rules that are due (see span-pass.ts). A run that finds
   * another worker's pass in progress evaluates nothing.
   */
  async checkSpanAlertRules(
    options: { now?: Date; deliver?: DeliverAlertResults } = {}
  ): Promise<AlertEvaluationResult[]> {
    return runSpanAlertPass(options);
  }

  /**
   * Evaluate a single log rule and apply its lifecycle decision. `orgProjectIds` are the
   * projects of its organization, all an organization-wide rule covers; `worked` is called when the storage answered.
   */
  private async checkRule(
    rule: Selectable<AlertRulesTable>,
    orgProjectIds: string[],
    now: Date,
    worked: () => void = () => {}
  ): Promise<AlertEvaluationResult | null> {
    // Dispatch to rate-of-change logic if applicable
    if (rule.alert_type === 'rate_of_change') {
      return this.checkRateOfChangeRule(rule, orgProjectIds, now, worked);
    }

    const compiled = compileAlertQuery({
      query: rule.query,
      level: rule.level,
      service: rule.service,
      metadataFilters: (rule.metadata_filters ?? []) as MetadataFilter[],
    });
    if (!compiled.ok) {
      // A stored query that a newer grammar rejects: skip the rule (state kept).
      throw new RangeError(
        `The stored query is no longer valid at position ${compiled.error.position}: ${compiled.error.message}`
      );
    }

    // Sliding window [now - time_window, now]: the lifecycle state, not a
    // "logs since the last trigger" exclusion, prevents duplicate notifications.
    // An org-wide rule of an organization without projects counts 0 (so a
    // firing rule resolves).
    const projectIds = projectsOfRule(rule, orgProjectIds);
    let count = 0;
    if (projectIds.length > 0) {
      const countResult = await withinReadLimit(() => reservoir.count({
        projectId: rule.project_id ? projectIds[0] : projectIds,
        from: new Date(now.getTime() - rule.time_window * 60_000),
        to: now,
        ...filterToReservoirParams(compiled.filter),
      }));
      worked();
      count = countResult.count;
    }

    const decision = decideThreshold(lifecycleSnapshot(rule), count >= rule.threshold, now);
    return this.applyDecision(rule, decision, { now, logCount: count, baselineMetadata: null });
  }

  /**
   * Apply a lifecycle decision with a compare-and-set: the UPDATE only
   * matches when the rule is still enabled and its lifecycle columns are the
   * ones this evaluation read, so of two concurrent evaluators exactly one
   * wins a transition or a notification. The alert_history row (one per
   * notification) is written in the same transaction. Only the winner fires
   * the hook, syncs the incident and returns a result.
   */
  private async applyDecision(
    rule: Selectable<AlertRulesTable>,
    decision: LifecycleDecision,
    ctx: { now: Date; logCount: number; baselineMetadata: BaselineMetadata | null }
  ): Promise<AlertEvaluationResult | null> {
    if (decision.type === 'none') return null;
    const { now } = ctx;

    const set: { last_evaluated_at: Date; state?: AlertRuleState; last_triggered_at?: Date; last_notified_at?: Date } = {
      last_evaluated_at: now,
    };
    if (decision.type === 'fire') {
      set.state = 'firing';
      set.last_triggered_at = now;
      if (decision.notification) set.last_notified_at = now;
    } else if (decision.type === 'notify') {
      set.last_notified_at = now;
    } else {
      set.state = 'ok'; // last_triggered_at is kept (start of the last episode)
    }

    const historyKind: AlertNotificationKind | null =
      decision.notification === 'triggered' || decision.notification === 'renotify' ? decision.notification : null;

    const won = await db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable('alert_rules')
        .set(set)
        .where('id', '=', rule.id)
        .where('organization_id', '=', rule.organization_id)
        .where('enabled', '=', true)
        .where('state', '=', rule.state)
        .where(sql`date_trunc('milliseconds', last_triggered_at)`, 'is not distinct from', rule.last_triggered_at)
        .where(sql`date_trunc('milliseconds', last_notified_at)`, 'is not distinct from', rule.last_notified_at)
        .where(sql`date_trunc('milliseconds', snoozed_until)`, 'is not distinct from', rule.snoozed_until)
        .returning('id')
        .executeTakeFirst();
      if (!updated) return null;
      if (!historyKind) return { historyId: null as string | null };

      const history = await trx
        .insertInto('alert_history')
        .values({
          rule_id: rule.id,
          triggered_at: now,
          log_count: ctx.logCount,
          baseline_metadata: ctx.baselineMetadata,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      return { historyId: history.id as string | null };
    });
    if (!won) return null;

    const historyId = won.historyId;
    if (historyId && hooks.hasHandlers('afterAlertTriggered')) {
      void hooks.runAfter('afterAlertTriggered', {
        organizationId: rule.organization_id,
        projectId: rule.project_id ?? null,
        ruleId: rule.id,
        ruleName: rule.name,
        historyId,
        logCount: ctx.logCount,
        baselineMetadata: ctx.baselineMetadata as unknown as Record<string, unknown> | null,
      });
    }

    // Start of the firing episode: this run for a transition, else the stored one.
    const firingSince = (decision.type === 'fire' ? now : (toDateOrNull(rule.last_triggered_at) ?? now)).toISOString();

    if (decision.type === 'resolve') {
      const incidentId = await resolveAlertIncident(rule, 'recovered', now);
      if (decision.notification !== 'resolved') return null;
      return {
        kind: 'resolved',
        rule_id: rule.id,
        rule_name: rule.name,
        organization_id: rule.organization_id,
        project_id: rule.project_id ?? null,
        alert_type: rule.alert_type,
        log_count: ctx.logCount,
        threshold: rule.threshold,
        time_window: rule.time_window,
        firing_since: firingSince,
        resolved_at: now.toISOString(),
        incident_id: incidentId,
      };
    }

    const incidentId = await openAlertIncident(rule, {
      now,
      logCount: ctx.logCount,
      historyId,
      notification: historyKind,
      baselineMetadata: ctx.baselineMetadata,
    });
    if (!historyKind || !historyId) return null;

    return {
      historyId,
      rule_id: rule.id,
      rule_name: rule.name,
      organization_id: rule.organization_id,
      project_id: rule.project_id ?? null,
      log_count: ctx.logCount,
      threshold: rule.threshold,
      time_window: rule.time_window,
      email_recipients: rule.email_recipients,
      webhook_url: rule.webhook_url,
      ...(ctx.baselineMetadata ? { baseline_metadata: ctx.baselineMetadata } : {}),
      kind: historyKind,
      firing_since: firingSince,
      incident_id: incidentId,
    };
  }

  /**
   * Evaluate a rate-of-change rule: compute its signal, decide with the
   * state machine (rows R1-R8) and apply the decision. Notifications keep
   * the cooldown semantics: a still-anomalous firing rule notifies again
   * only after the cooldown.
   */
  private async checkRateOfChangeRule(
    rule: Selectable<AlertRulesTable>,
    orgProjectIds: string[],
    now: Date,
    worked: () => void
  ): Promise<AlertEvaluationResult | null> {
    const projectIds = projectsOfRule(rule, orgProjectIds);
    const { signal, currentValue, baselineMetadata } = await withinReadLimit((signal) =>
      this.rateOfChangeSignal(rule, projectIds, now, signal, worked)
    );
    const decision = decideRateOfChange(lifecycleSnapshot(rule), signal, now);
    return this.applyDecision(rule, decision, {
      now,
      logCount: currentValue,
      baselineMetadata: signal === 'anomaly' ? baselineMetadata : null,
    });
  }

  /**
   * Rate-of-change signal for one rule at `now`:
   * - in cooldown while ok: `skipped`, without baseline queries;
   * - in cooldown while firing: baseline and current rate only, to tell
   *   `recovered` from `pending` (sustained counters untouched);
   * - outside the cooldown: the baseline, deviation and sustained pipeline,
   *   `anomaly`, `pending` or `recovered`.
   * No projects, no baseline, a baseline below `min_baseline_value` or an
   * incomplete rule configuration all count as `recovered`.
   */
  private async rateOfChangeSignal(
    rule: Selectable<AlertRulesTable>,
    projectIds: string[],
    now: Date,
    abort: AbortSignal,
    worked: () => void
  ): Promise<{ signal: RateOfChangeSignal; currentValue: number; baselineMetadata: BaselineMetadata | null }> {
    const recovered = (currentValue = 0, baselineMetadata: BaselineMetadata | null = null) => ({
      signal: 'recovered' as const,
      currentValue,
      baselineMetadata,
    });
    if (!rule.baseline_type || !rule.deviation_multiplier) return recovered();

    const deviationMultiplier = Number(rule.deviation_multiplier);
    const minBaseline = rule.min_baseline_value != null ? Number(rule.min_baseline_value) : 10;
    const cooldownMin = Number(rule.cooldown_minutes || 60);
    const sustainedMin = Number(rule.sustained_minutes || 5);
    const ruleMetadataFilters = (rule.metadata_filters ?? []) as MetadataFilter[];
    const metadataFilters = ruleMetadataFilters.length > 0 ? ruleMetadataFilters : undefined;

    // Cooldown: the last notification (alert_history row) of this rule.
    const lastTrigger = await db
      .selectFrom('alert_history')
      .select(['triggered_at'])
      .where('rule_id', '=', rule.id)
      .orderBy('triggered_at', 'desc')
      .executeTakeFirst();
    const inCooldown = lastTrigger
      ? now.getTime() < new Date(lastTrigger.triggered_at).getTime() + cooldownMin * 60 * 1000
      : false;

    if (inCooldown && rule.state !== 'firing') {
      return { signal: 'skipped', currentValue: 0, baselineMetadata: null };
    }

    // Calculate baseline. Pass the rule's metadata filters so the baseline is
    // computed over the same filtered population as the current rate; otherwise
    // the deviation ratio is deflated when filters are present.
    const baseline = await baselineCalculator.calculate(
      rule.baseline_type,
      projectIds,
      rule.level,
      rule.service || null,
      metadataFilters,
      abort,
    );
    // Given up meanwhile: a late answer must not touch the sustained counters.
    abort.throwIfAborted();
    worked();

    if (!baseline || baseline.value < minBaseline) {
      // Reset sustained state - baseline too low or no data
      if (!inCooldown) await keepSustainedChecks(rule, null);
      return recovered();
    }

    // Get current hourly rate
    const currentValue = await baselineCalculator.getCurrentHourlyRate(
      projectIds,
      rule.level,
      rule.service || null,
      metadataFilters,
    );
    abort.throwIfAborted();

    const deviationRatio = baseline.value > 0 ? currentValue / baseline.value : 0;
    const baselineMetadata: BaselineMetadata = {
      baseline_value: baseline.value,
      current_value: currentValue,
      deviation_ratio: Math.round(deviationRatio * 100) / 100,
      baseline_type: rule.baseline_type,
      evaluation_time: now.toISOString(),
    };

    // Check if deviation exceeds multiplier
    if (deviationRatio < deviationMultiplier) {
      // Reset sustained state - not exceeding threshold
      if (!inCooldown) await keepSustainedChecks(rule, null);
      return recovered(currentValue, baselineMetadata);
    }

    // Still deviating inside the cooldown: no new notification yet.
    if (inCooldown) return { signal: 'pending', currentValue, baselineMetadata };

    // Sustained check: anomaly must persist for sustained_minutes
    // We track consecutive checks (each ~60s apart)
    const requiredChecks = Math.max(1, Math.ceil(sustainedMin / 1)); // 1 check per minute
    const state = sustainedChecks(rule);
    const nowMs = now.getTime();

    if (state && (nowMs - state.lastCheck) < 3 * 60 * 1000) {
      // Within 3 minutes of last check - increment counter
      const newCount = state.count + 1;
      if (newCount < requiredChecks) {
        await keepSustainedChecks(rule, { count: newCount, lastCheck: nowMs });
        return { signal: 'pending', currentValue, baselineMetadata }; // Not yet sustained enough
      }
    } else {
      // First check or gap too large - start counting
      if (requiredChecks > 1) {
        await keepSustainedChecks(rule, { count: 1, lastCheck: nowMs });
        return { signal: 'pending', currentValue, baselineMetadata }; // Need more checks
      }
    }

    // Reset sustained state after an anomaly
    await keepSustainedChecks(rule, null);

    return { signal: 'anomaly', currentValue, baselineMetadata };
  }

  /**
   * Notifications (alert_history rows) per rule since `since`, for the rules
   * of one organization. Rules without any row are absent from the map.
   */
  async countTriggersSince(organizationId: string, since: Date): Promise<Map<string, number>> {
    const rows = await db
      .selectFrom('alert_history')
      .innerJoin('alert_rules', 'alert_rules.id', 'alert_history.rule_id')
      .select(['alert_history.rule_id', (eb) => eb.fn.count('alert_history.id').as('count')])
      .where('alert_rules.organization_id', '=', organizationId)
      .where('alert_history.triggered_at', '>=', since)
      .groupBy('alert_history.rule_id')
      .execute();

    return new Map(rows.map((row) => [row.rule_id, Number(row.count)]));
  }

  /**
   * Get alert history for an organization
   */
  async getAlertHistory(
    organizationId: string,
    options?: { projectId?: string; limit?: number; offset?: number }
  ) {
    let query = db
      .selectFrom('alert_history')
      .innerJoin('alert_rules', 'alert_rules.id', 'alert_history.rule_id')
      .leftJoin('projects', (join) =>
        join
          .onRef('projects.id', '=', 'alert_rules.project_id')
          .onRef('projects.organization_id', '=', 'alert_rules.organization_id')
      )
      .select([
        'alert_history.id',
        'alert_history.rule_id',
        'alert_rules.name as rule_name',
        'alert_rules.project_id',
        'projects.name as project_name',
        'alert_history.triggered_at',
        'alert_history.log_count',
        'alert_history.baseline_metadata',
        'alert_history.metric_metadata',
        'alert_history.notified',
        'alert_history.error',
        // Alert rule details
        'alert_rules.threshold',
        'alert_rules.time_window',
        'alert_rules.service',
        'alert_rules.level',
        'alert_rules.alert_type',
        'alert_rules.query',
        'alert_rules.metadata_filters',
      ])
      .where('alert_rules.organization_id', '=', organizationId);

    if (options?.projectId) {
      query = query.where((eb) =>
        eb.or([
          eb('alert_rules.project_id', '=', options.projectId!),
          eb('alert_rules.project_id', 'is', null),
        ])
      );
    }

    const results = await query
      .orderBy('alert_history.triggered_at', 'desc')
      .limit(options?.limit ?? 100)
      .offset(options?.offset ?? 0)
      .execute();

    let totalQuery = db
      .selectFrom('alert_history')
      .innerJoin('alert_rules', 'alert_rules.id', 'alert_history.rule_id')
      .select((eb) => eb.fn.count('alert_history.id').as('count'))
      .where('alert_rules.organization_id', '=', organizationId);

    if (options?.projectId) {
      totalQuery = totalQuery.where((eb) =>
        eb.or([
          eb('alert_rules.project_id', '=', options.projectId!),
          eb('alert_rules.project_id', 'is', null),
        ])
      );
    }

    const total = await totalQuery.executeTakeFirst();

    return {
      history: results.map((row) => ({
        id: row.id,
        ruleId: row.rule_id,
        ruleName: row.rule_name,
        projectId: row.project_id,
        projectName: row.project_name,
        triggeredAt: row.triggered_at,
        logCount: row.log_count,
        baselineMetadata: (row as any).baseline_metadata || null,
        notified: row.notified,
        error: row.error,
        threshold: logThreshold(row),
        timeWindow: row.time_window,
        service: row.service,
        level: row.level,
        alertType: (row as any).alert_type || 'threshold',
        metricMetadata: row.metric_metadata ?? null,
        query: row.query ?? null,
        metadataFilters: (row.metadata_filters ?? []) as MetadataFilter[],
      })),
      total: Number(total?.count || 0),
      limit: options?.limit ?? 100,
      offset: options?.offset ?? 0,
    };
  }

  /**
   * Alert history restricted to a set of projects of one organization, plus
   * (optionally) org-wide rules. Rows carry the rule's organization id so
   * callers can decide what to redact.
   */
  async getAlertHistoryForProjects(params: {
    organizationId: string;
    projectIds: string[];
    includeOrgWide: boolean;
    ruleId?: string;
    limit: number;
    offset: number;
  }): Promise<{ history: AlertHistoryRowWithOrg[]; total: number }> {
    if (params.projectIds.length === 0 && !params.includeOrgWide) {
      return { history: [], total: 0 };
    }

    const scope = (eb: ExpressionBuilder<Database, 'alert_rules'>) => {
      const conditions: Expression<SqlBool>[] = [];
      if (params.projectIds.length > 0) {
        conditions.push(eb('alert_rules.project_id', 'in', params.projectIds));
      }
      if (params.includeOrgWide) conditions.push(eb('alert_rules.project_id', 'is', null));
      return eb.or(conditions);
    };

    let query = db
      .selectFrom('alert_history')
      .innerJoin('alert_rules', 'alert_rules.id', 'alert_history.rule_id')
      .leftJoin('projects', (join) =>
        join
          .onRef('projects.id', '=', 'alert_rules.project_id')
          .onRef('projects.organization_id', '=', 'alert_rules.organization_id')
      )
      .select([
        'alert_history.id',
        'alert_history.rule_id',
        'alert_rules.organization_id',
        'alert_rules.name as rule_name',
        'alert_rules.project_id',
        'projects.name as project_name',
        'alert_history.triggered_at',
        'alert_history.log_count',
        'alert_history.baseline_metadata',
        'alert_history.metric_metadata',
        'alert_history.notified',
        'alert_history.error',
        'alert_rules.threshold',
        'alert_rules.time_window',
        'alert_rules.service',
        'alert_rules.level',
        'alert_rules.alert_type',
        'alert_rules.query',
        'alert_rules.metadata_filters',
        'alert_rules.metric_config',
      ])
      .where('alert_rules.organization_id', '=', params.organizationId)
      .where(scope);

    let totalQuery = db
      .selectFrom('alert_history')
      .innerJoin('alert_rules', 'alert_rules.id', 'alert_history.rule_id')
      .select((eb) => eb.fn.count('alert_history.id').as('count'))
      .where('alert_rules.organization_id', '=', params.organizationId)
      .where(scope);

    if (params.ruleId) {
      query = query.where('alert_history.rule_id', '=', params.ruleId);
      totalQuery = totalQuery.where('alert_history.rule_id', '=', params.ruleId);
    }

    const results = await query
      .orderBy('alert_history.triggered_at', 'desc')
      .limit(params.limit)
      .offset(params.offset)
      .execute();
    const total = await totalQuery.executeTakeFirst();

    return {
      history: results.map((row) => ({
        id: row.id,
        ruleId: row.rule_id,
        organizationId: row.organization_id,
        ruleName: row.rule_name,
        projectId: row.project_id,
        projectName: row.project_name,
        triggeredAt: row.triggered_at,
        logCount: row.log_count,
        baselineMetadata: (row as any).baseline_metadata || null,
        notified: row.notified,
        error: row.error,
        threshold: logThreshold(row),
        timeWindow: row.time_window,
        service: row.service,
        level: row.level,
        alertType: (row as any).alert_type || 'threshold',
        metricMetadata: row.metric_metadata ?? null,
        query: row.query ?? null,
        metadataFilters: (row.metadata_filters ?? []) as MetadataFilter[],
        metricQueryProjectIds: row.metric_config?.query?.projectIds ?? null,
      })),
      total: Number(total?.count || 0),
    };
  }

  /**
   * Mark alert as notified
   */
  async markAsNotified(historyId: string, error?: string) {
    // No time filter: the statement also reaches the compressed chunks.
    await writeCompressed(db, (trx) =>
      trx
        .updateTable('alert_history')
        .set({
          notified: error ? false : true,
          error: error || null,
        })
        .where('id', '=', historyId)
        .execute()
    );
  }

  /**
   * Preview how an alert rule would have performed over historical data
   */
  async previewAlertRule(input: PreviewAlertRuleInput): Promise<PreviewAlertRuleOutput> {
    // 0. A query or metadata filters switch to the filtered path, which
    // compiles exactly what the saved rule would evaluate. An invalid query
    // throws AlertRuleInputError (400 { error, position }) before any read.
    const filter = this.previewFilter(input);

    // 1. Parse time range
    const rangeMs: Record<PreviewRange, number> = {
      '1d': 86400000,
      '7d': 604800000,
      '14d': 1209600000,
      '30d': 2592000000,
    };
    const to = new Date();
    const from = new Date(to.getTime() - rangeMs[input.previewRange]);

    // 2. Determine bucket interval based on time range (optimize for data volume)
    const bucketInterval =
      input.previewRange === '1d'
        ? '5 minutes'
        : input.previewRange === '7d'
          ? '15 minutes'
          : '1 hour';

    // 3. Get project IDs (single project or all org projects)
    const projectIds = await this.getProjectIds(input.organizationId, input.projectId);
    if (projectIds.length === 0) {
      return this.emptyPreviewResult(from, to);
    }

    // 4. Execute time-bucketed query
    const buckets = filter
      ? await this.getFilteredTimeBuckets(from, to, bucketInterval, projectIds, filter)
      : await this.getTimeBuckets(from, to, bucketInterval, projectIds, input.level, input.service);

    if (buckets.length === 0) {
      return this.emptyPreviewResult(from, to, [
        {
          type: 'no_data',
          severity: 'info',
          message: 'No logs found in the selected time range',
          detail: 'Try adjusting your filters or selecting a longer time range.',
        },
      ]);
    }

    // 5. Cluster consecutive triggers into incidents
    const bucketMs = this.getBucketMs(bucketInterval);
    const incidents = this.clusterIncidents(buckets, input.threshold, bucketMs);

    // 6. Fetch sample logs for top incidents (limit to avoid heavy queries)
    const topIncidents = incidents.slice(0, 10);
    for (const incident of topIncidents) {
      incident.sampleLogs = await this.fetchSampleLogs(
        incident.startTime,
        incident.endTime,
        projectIds,
        input.level,
        input.service,
        filter
      );
    }

    // 7. Get affected services
    const affectedServices = filter
      ? await this.getFilteredAffectedServices(from, to, projectIds, filter)
      : await this.getAffectedServices(from, to, projectIds, input.level, input.service);

    // 8. Compute statistics
    const statistics = this.computeStatistics(buckets, incidents, input.threshold);

    // 9. Generate suggestions
    const suggestions = this.generateSuggestions(
      statistics,
      incidents,
      input.threshold,
      input.previewRange
    );

    return {
      summary: {
        totalTriggers: incidents.reduce((sum, i) => sum + i.triggerCount, 0),
        totalIncidents: incidents.length,
        affectedServices,
        timeRange: { from, to },
      },
      incidents: topIncidents,
      statistics,
      suggestions,
    };
  }

  /**
   * The compiled filter of a preview with a query or metadata filters, or
   * null when it has neither (the pre-1.6 aggregate path then runs
   * unchanged). Same compiler as the evaluation, so the preview matches
   * exactly what the saved rule counts.
   */
  private previewFilter(input: PreviewAlertRuleInput): AlertLogFilter | null {
    const query = normalizeAlertQuery(input.query);
    const metadataFilters = input.metadataFilters ?? [];
    if (query === null && metadataFilters.length === 0) return null;

    const compiled = compileAlertQuery({
      query,
      level: input.level,
      service: input.service ?? null,
      metadataFilters,
    });
    if (!compiled.ok) {
      throw new AlertRuleInputError(compiled.error.message, compiled.error.position);
    }
    return filterToReservoirParams(compiled.filter);
  }

  /**
   * Time-bucketed counts of the logs matching a compiled filter (query,
   * levels, service, metadata), through the reservoir histogram on every
   * engine. Empty buckets are dropped so the statistics match the
   * aggregate path.
   */
  private async getFilteredTimeBuckets(
    from: Date,
    to: Date,
    bucketInterval: string,
    projectIds: string[],
    filter: AlertLogFilter
  ): Promise<Array<{ bucket: Date; count: number }>> {
    const bucketSeconds = this.getBucketMs(bucketInterval) / 1000;
    const result = await reservoir.histogram({
      projectId: projectIds,
      from,
      to,
      ...filter,
      bucketSeconds,
    });

    return result.buckets
      .filter((b) => b.total > 0)
      .map((b) => ({ bucket: b.time, count: b.total }))
      .sort((a, b) => a.bucket.getTime() - b.bucket.getTime());
  }

  /**
   * Services of the logs matching a compiled filter (top 50), without the
   * `unknown` placeholder. Read from the facets, so on big projects they
   * come from the newest matching logs (reservoir facet sampling) and a
   * service with only older matches in the window can be missing.
   */
  private async getFilteredAffectedServices(
    from: Date,
    to: Date,
    projectIds: string[],
    filter: AlertLogFilter
  ): Promise<string[]> {
    const result = await reservoir.facets({
      projectId: projectIds,
      from,
      to,
      ...filter,
      fields: [{ builtin: 'service' }],
      limit: 50,
    });

    const services = result.facets[0]?.values ?? [];
    return services.map((v) => v.value).filter((s) => s !== 'unknown');
  }

  /**
   * Get project IDs for the preview query
   */
  private async getProjectIds(
    organizationId: string,
    projectId?: string | null
  ): Promise<string[]> {
    const projects = await db
      .selectFrom('projects')
      .select('id')
      .where('organization_id', '=', organizationId)
      .$if(!!projectId, (qb) => qb.where('id', '=', projectId!))
      .execute();

    return projects.map((p) => p.id);
  }

  /**
   * Get time-bucketed log counts
   */
  private async getTimeBuckets(
    from: Date,
    to: Date,
    bucketInterval: string,
    projectIds: string[],
    levels: LogLevel[],
    service?: string | null
  ): Promise<Array<{ bucket: Date; count: number }>> {
    // Map bucket interval string to reservoir AggregationInterval
    const intervalMap: Record<string, '5m' | '15m' | '1h'> = {
      '5 minutes': '5m',
      '15 minutes': '15m',
      '1 hour': '1h',
    };
    const interval = intervalMap[bucketInterval] ?? '1h';
    const serviceFilter = service ? [service, 'unknown'] : undefined;

    const aggResult = await reservoir.aggregate({
      projectId: projectIds,
      from,
      to,
      interval,
      service: serviceFilter,
    });

    // Filter by level client-side (aggregate returns all levels)
    // and flatten to simple bucket+count
    const levelSet = new Set(levels);
    const bucketMap = new Map<string, number>();

    for (const bucket of aggResult.timeseries) {
      let count = 0;
      if (bucket.byLevel) {
        for (const [lvl, n] of Object.entries(bucket.byLevel) as [string, number][]) {
          if (levelSet.has(lvl as LogLevel)) count += n;
        }
      }
      if (count > 0) {
        const key = bucket.bucket.toISOString();
        bucketMap.set(key, (bucketMap.get(key) ?? 0) + count);
      }
    }

    return Array.from(bucketMap.entries())
      .map(([key, count]) => ({ bucket: new Date(key), count }))
      .sort((a, b) => a.bucket.getTime() - b.bucket.getTime());
  }

  /**
   * Get bucket size in milliseconds
   */
  private getBucketMs(bucketInterval: string): number {
    if (bucketInterval === '5 minutes') return 5 * 60 * 1000;
    if (bucketInterval === '15 minutes') return 15 * 60 * 1000;
    return 60 * 60 * 1000; // 1 hour
  }

  /**
   * Cluster consecutive buckets that exceed threshold into incidents
   */
  private clusterIncidents(
    buckets: Array<{ bucket: Date; count: number }>,
    threshold: number,
    bucketMs: number
  ): PreviewIncident[] {
    const incidents: PreviewIncident[] = [];
    let currentIncident: PreviewIncident | null = null;

    for (const bucket of buckets) {
      if (bucket.count >= threshold) {
        if (!currentIncident) {
          // Start new incident
          currentIncident = {
            id: crypto.randomUUID(),
            startTime: bucket.bucket,
            endTime: new Date(bucket.bucket.getTime() + bucketMs),
            durationMinutes: bucketMs / 60000,
            triggerCount: 1,
            peakValue: bucket.count,
            averageValue: bucket.count,
            sampleLogs: [],
          };
        } else {
          // Extend current incident
          currentIncident.endTime = new Date(bucket.bucket.getTime() + bucketMs);
          currentIncident.durationMinutes =
            (currentIncident.endTime.getTime() - currentIncident.startTime.getTime()) / 60000;
          currentIncident.triggerCount += 1;
          currentIncident.peakValue = Math.max(currentIncident.peakValue, bucket.count);
          // Running average
          currentIncident.averageValue = Math.round(
            (currentIncident.averageValue * (currentIncident.triggerCount - 1) + bucket.count) /
              currentIncident.triggerCount
          );
        }
      } else if (currentIncident) {
        // End current incident
        incidents.push(currentIncident);
        currentIncident = null;
      }
    }

    // Don't forget the last incident
    if (currentIncident) {
      incidents.push(currentIncident);
    }

    return incidents;
  }

  /**
   * Fetch sample logs for an incident
   */
  private async fetchSampleLogs(
    from: Date,
    to: Date,
    projectIds: string[],
    levels: LogLevel[],
    service?: string | null,
    filter?: AlertLogFilter | null
  ): Promise<PreviewIncident['sampleLogs']> {
    const serviceFilter = service ? [service, 'unknown'] : undefined;

    // With a compiled filter (query / metadata filters) the samples match
    // exactly the logs counted in the buckets.
    const criteria = filter ?? { level: levels, service: serviceFilter };
    const result = await reservoir.query({
      projectId: projectIds,
      from,
      to,
      ...criteria,
      limit: 5,
      sortOrder: 'desc',
    });

    return result.logs.map((log: { time: Date; service: string; level: string; message: string; traceId?: string }) => ({
      time: log.time,
      service: log.service,
      level: log.level,
      message: log.message,
      traceId: log.traceId || undefined,
    }));
  }

  /**
   * Get unique services affected in the time range
   */
  private async getAffectedServices(
    from: Date,
    to: Date,
    projectIds: string[],
    levels: LogLevel[],
    serviceFilter?: string | null
  ): Promise<string[]> {
    const svcFilter = serviceFilter ? [serviceFilter, 'unknown'] : undefined;

    const result = await reservoir.distinct({
      field: 'service',
      projectId: projectIds,
      from,
      to,
      level: levels,
      service: svcFilter,
    });

    return result.values.filter((s: string) => s !== 'unknown');
  }

  /**
   * Compute statistics from buckets and incidents
   */
  private computeStatistics(
    buckets: Array<{ bucket: Date; count: number }>,
    incidents: PreviewIncident[],
    threshold: number
  ): PreviewStatistics {
    // Duration stats
    const durations = incidents.map((i) => i.durationMinutes);
    const avgDuration =
      durations.length > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : 0;

    // Temporal patterns
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const byDayOfWeek = dayNames.map((day) => ({ day, count: 0 }));
    const byHourOfDay = Array.from({ length: 24 }, (_, i) => ({ hour: i, count: 0 }));

    for (const incident of incidents) {
      const day = incident.startTime.getUTCDay();
      const hour = incident.startTime.getUTCHours();
      byDayOfWeek[day].count += 1;
      byHourOfDay[hour].count += 1;
    }

    // Threshold analysis (percentiles)
    const counts = buckets.map((b) => b.count).sort((a, b) => a - b);
    const getPercentile = (arr: number[], p: number) => {
      if (arr.length === 0) return 0;
      const index = Math.min(Math.floor(arr.length * p), arr.length - 1);
      return arr[index];
    };

    const percentAbove =
      buckets.length > 0
        ? Math.round((buckets.filter((b) => b.count >= threshold).length / buckets.length) * 100)
        : 0;

    return {
      incidents: {
        averageDuration: avgDuration,
        maxDuration: Math.max(...durations, 0),
        minDuration: durations.length > 0 ? Math.min(...durations) : 0,
      },
      temporalPatterns: { byDayOfWeek, byHourOfDay },
      thresholdAnalysis: {
        percentAboveThreshold: percentAbove,
        p50Value: getPercentile(counts, 0.5),
        p95Value: getPercentile(counts, 0.95),
        p99Value: getPercentile(counts, 0.99),
      },
    };
  }

  /**
   * Generate suggestions based on preview analysis
   */
  private generateSuggestions(
    stats: PreviewStatistics,
    incidents: PreviewIncident[],
    threshold: number,
    range: PreviewRange
  ): PreviewSuggestion[] {
    const suggestions: PreviewSuggestion[] = [];
    const rangeDays = { '1d': 1, '7d': 7, '14d': 14, '30d': 30 }[range];

    // Too many triggers (alert fatigue)
    if (stats.thresholdAnalysis.percentAboveThreshold > 15) {
      suggestions.push({
        type: 'threshold_too_low',
        severity: 'warning',
        message: `Alert would trigger ${stats.thresholdAnalysis.percentAboveThreshold}% of time buckets`,
        detail: 'This may cause alert fatigue. Consider raising the threshold.',
        recommendedValue: stats.thresholdAnalysis.p95Value,
      });
    } else if (incidents.length > rangeDays * 5) {
      // More than 5 incidents per day average
      suggestions.push({
        type: 'threshold_too_low',
        severity: 'warning',
        message: `${incidents.length} incidents in ${rangeDays} days may be too noisy`,
        detail: 'Consider increasing the threshold to reduce noise.',
        recommendedValue: Math.ceil(threshold * 1.5),
      });
    }

    // No triggers at all
    if (incidents.length === 0 && stats.thresholdAnalysis.p99Value > 0) {
      suggestions.push({
        type: 'threshold_too_high',
        severity: 'info',
        message: `No triggers found in the last ${rangeDays} days`,
        detail: 'The threshold may be too high to catch real issues.',
        recommendedValue:
          stats.thresholdAnalysis.p95Value > 0 ? stats.thresholdAnalysis.p95Value : undefined,
      });
    }

    // Time-based pattern detection
    const maxDayCount = Math.max(...stats.temporalPatterns.byDayOfWeek.map((d) => d.count));
    const maxDay = stats.temporalPatterns.byDayOfWeek.find((d) => d.count === maxDayCount);
    if (maxDay && incidents.length > 3 && maxDayCount > incidents.length * 0.4) {
      suggestions.push({
        type: 'time_based_pattern',
        severity: 'info',
        message: `${Math.round((maxDayCount / incidents.length) * 100)}% of incidents occur on ${maxDay.day}`,
        detail: 'This might indicate scheduled jobs or recurring patterns.',
      });
    }

    // Hour-based pattern
    const maxHourCount = Math.max(...stats.temporalPatterns.byHourOfDay.map((h) => h.count));
    const maxHour = stats.temporalPatterns.byHourOfDay.find((h) => h.count === maxHourCount);
    if (maxHour && incidents.length > 3 && maxHourCount > incidents.length * 0.3) {
      suggestions.push({
        type: 'time_based_pattern',
        severity: 'info',
        message: `Peak activity at ${maxHour.hour}:00 UTC`,
        detail: 'Consider if this aligns with expected patterns (deployments, traffic peaks).',
      });
    }

    return suggestions;
  }

  /**
   * Return empty preview result
   */
  private emptyPreviewResult(
    from: Date,
    to: Date,
    suggestions: PreviewSuggestion[] = []
  ): PreviewAlertRuleOutput {
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return {
      summary: {
        totalTriggers: 0,
        totalIncidents: 0,
        affectedServices: [],
        timeRange: { from, to },
      },
      incidents: [],
      statistics: {
        incidents: { averageDuration: 0, maxDuration: 0, minDuration: 0 },
        temporalPatterns: {
          byDayOfWeek: dayNames.map((day) => ({ day, count: 0 })),
          byHourOfDay: Array.from({ length: 24 }, (_, i) => ({ hour: i, count: 0 })),
        },
        thresholdAnalysis: {
          percentAboveThreshold: 0,
          p50Value: 0,
          p95Value: 0,
          p99Value: 0,
        },
      },
      suggestions,
    };
  }

  private mapAlertRule(row: any): AlertRule {
    return {
      id: row.id,
      organizationId: row.organization_id,
      projectId: row.project_id,
      name: row.name,
      enabled: row.enabled,
      service: row.service,
      level: row.level,
      threshold: logThreshold(row),
      timeWindow: row.time_window,
      alertType: row.alert_type || 'threshold',
      baselineType: row.baseline_type || null,
      deviationMultiplier: row.deviation_multiplier != null ? Number(row.deviation_multiplier) : null,
      minBaselineValue: row.min_baseline_value != null ? Number(row.min_baseline_value) : null,
      cooldownMinutes: row.cooldown_minutes != null ? Number(row.cooldown_minutes) : null,
      sustainedMinutes: row.sustained_minutes != null ? Number(row.sustained_minutes) : null,
      emailRecipients: row.email_recipients,
      webhookUrl: row.webhook_url,
      metadataFilters: row.metadata_filters ?? [],
      query: row.query ?? null,
      state: row.state ?? 'ok',
      lastTriggeredAt: toDateOrNull(row.last_triggered_at),
      lastEvaluatedAt: toDateOrNull(row.last_evaluated_at),
      lastNotifiedAt: toDateOrNull(row.last_notified_at),
      snoozedUntil: toDateOrNull(row.snoozed_until),
      renotifyMinutes: row.renotify_minutes != null ? Number(row.renotify_minutes) : null,
      metricConfig: row.metric_config ?? null,
      spanConfig: row.span_config ?? null,
      lastError: row.last_error ?? null,
      lastErrorAt: row.last_error_at ? new Date(row.last_error_at).toISOString() : null,
      lastGap: gapOf(row.metadata),
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    };
  }
}

export const alertsService = new AlertsService();

/** One row of getAlertHistory. */
export type AlertHistoryRow = Awaited<ReturnType<AlertsService['getAlertHistory']>>['history'][number];

/** A history row plus the organization of its rule. */
export type AlertHistoryRowWithOrg = AlertHistoryRow & {
  organizationId: string;
  /** projectIds of the metric rule's query (null: organization-wide or not a metric rule). */
  metricQueryProjectIds?: string[] | null;
};
