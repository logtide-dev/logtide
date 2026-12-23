import type { MetricAlertConfig } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { alertsService, type AlertRule, type CreateAlertRuleInput, type UpdateAlertRuleInput } from './service.js';
import { AlertRuleInputError, assertValidRuleCriteria } from './validation.js';
import { storedRegexProblem } from '../query/regex-probe.js';
import { assertValidMetricConfig } from './metric-config.js';
import { assertValidSpanConfig } from './span-config.js';
import { projectsService } from '../projects/service.js';
import { notificationChannelsService } from '../notification-channels/index.js';
import { hub } from '@logtide/core';
import { isInternalLoggingEnabled } from '../../utils/internal-logger.js';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';

// Shared by the REST routes and the MCP write tools: every check that guards an
// alert rule write lives here, so both entry points enforce the same rules.
// Callers authorize the organization (membership or token reach) first.

/** A project the rule or its metric query names is not a project of the organization (REST 403). */
export class AlertRuleProjectError extends Error {
  constructor() {
    super('Project does not belong to this organization');
    this.name = 'AlertRuleProjectError';
  }
}

/** A channel id is not a channel of the organization (REST answers 500 today, as before). */
export class AlertRuleChannelError extends Error {
  constructor() {
    super('One or more destinations do not belong to this organization');
    this.name = 'AlertRuleChannelError';
  }
}

export type CreateAlertRuleCommandInput = Omit<
  CreateAlertRuleInput,
  'level' | 'threshold' | 'timeWindow' | 'emailRecipients'
> &
  Partial<Pick<CreateAlertRuleInput, 'level' | 'threshold' | 'timeWindow' | 'emailRecipients'>> & {
    channelIds?: string[];
  };

export type UpdateAlertRuleCommandInput = UpdateAlertRuleInput & { channelIds?: string[] };

/**
 * Every explicit project of a metric alert query must be a project of the
 * organization (null = every project of it, resolved at evaluation).
 */
async function metricProjectsBelongToOrg(config: MetricAlertConfig, organizationId: string): Promise<boolean> {
  for (const projectId of config.query.projectIds ?? []) {
    if (!(await projectsService.projectBelongsToOrg(projectId, organizationId))) return false;
  }
  return true;
}

/** Checked before anything is written, so a foreign channel id never leaves a rule behind. */
async function assertChannelsInOrg(channelIds: string[] | undefined, organizationId: string): Promise<void> {
  if (channelIds && channelIds.length > 0) {
    if (!(await notificationChannelsService.channelsBelongToOrg(channelIds, organizationId))) {
      throw new AlertRuleChannelError();
    }
  }
}

/** Fields that only exist on log rules: a span rule refuses them instead of ignoring them. */
const LOG_RULE_FIELDS = ['level', 'threshold', 'timeWindow', 'service', 'baselineType', 'deviationMultiplier', 'minBaselineValue', 'cooldownMinutes', 'sustainedMinutes'] as const;

function assertNoLogFields(input: Record<string, unknown>): void {
  const found = LOG_RULE_FIELDS.find((key) => {
    const value = input[key];
    return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
  });
  if (found) throw new AlertRuleInputError(`${found} is not supported on span alerts`);
  const filters = input.metadataFilters;
  if (Array.isArray(filters) && filters.length > 0) {
    throw new AlertRuleInputError('metadataFilters is not supported on span alerts');
  }
}

export async function createAlertRuleChecked(input: CreateAlertRuleCommandInput): Promise<AlertRule> {
  const { channelIds, alertType, baselineType, deviationMultiplier, minBaselineValue, cooldownMinutes, sustainedMinutes, metadataFilters, metricConfig, spanConfig, level, threshold, timeWindow, ...alertData } = input;
  const organizationId = input.organizationId;

  // Org membership alone does not authorize an arbitrary projectId.
  if (input.projectId && !(await projectsService.projectBelongsToOrg(input.projectId, organizationId))) {
    throw new AlertRuleProjectError();
  }

  if (metricConfig) {
    assertValidMetricConfig(metricConfig);
    if (!(await metricProjectsBelongToOrg(metricConfig, organizationId))) throw new AlertRuleProjectError();
  }

  if (alertType === 'span') {
    // A span rule belongs to exactly one project of the organization (checked above).
    if (!input.projectId) throw new AlertRuleInputError('A span alert belongs to one project');
    if (!spanConfig) throw new AlertRuleInputError('Span alerts require spanConfig');
    assertNoLogFields({ ...input });
    assertValidSpanConfig(spanConfig);
  } else if (spanConfig) {
    throw new AlertRuleInputError('spanConfig is only supported on span alerts');
  }

  // Lifecycle criteria: query on threshold rules only, renotify on threshold
  // and metric rules, and the query must parse (AlertRuleInputError).
  assertValidRuleCriteria({
    alertType: alertType ?? 'threshold',
    query: input.query ?? null,
    renotifyMinutes: input.renotifyMinutes ?? null,
    level: level ?? [],
    service: input.service ?? null,
    metadataFilters: metadataFilters ?? [],
  });
  await assertServerRunsQuery(input.query);

  await assertChannelsInOrg(channelIds, organizationId);

  // alerts.max_rules static cap. Session and token requests don't populate
  // request.organizationId in the ALS context, so a scoped system context with
  // the validated organization is established. The count -> insert is
  // serialized per org via withLimitLock so concurrent creates can't race past the cap.
  const alertRule = await withLimitLock(organizationId, 'alerts.max_rules', async () => {
    await context.runAsSystem('alerts:create-limit-check', async () => {
      await context.with({ organizationId }, async () => {
        const currentRuleCount = await alertsService.countAlertRules(organizationId);
        await assertWithinLimit('alerts.max_rules', currentRuleCount);
      });
    });
    return alertsService.createAlertRule({
      ...alertData,
      level: level ?? [],
      threshold: threshold ?? 0,
      timeWindow: timeWindow ?? 0,
      metricConfig: metricConfig ?? null,
      spanConfig: spanConfig ?? null,
      alertType: alertType || 'threshold',
      baselineType: baselineType || null,
      deviationMultiplier: deviationMultiplier ?? null,
      minBaselineValue: minBaselineValue ?? null,
      cooldownMinutes: cooldownMinutes ?? null,
      sustainedMinutes: sustainedMinutes ?? null,
      emailRecipients: alertData.emailRecipients || [],
      metadataFilters: metadataFilters ?? [],
    });
  });

  if (channelIds && channelIds.length > 0) {
    try {
      await notificationChannelsService.setAlertRuleChannels(alertRule.id, channelIds, organizationId);
    } catch (err) {
      // The services share no transaction: do not leave a rule without its channels behind.
      await alertsService.deleteAlertRule(alertRule.id, organizationId).catch((deleteErr: unknown) => {
        // The rule stays behind without its channels: leave a trace for the operator.
        console.error('[Alerts] compensation delete of alert rule failed:', alertRule.id, deleteErr);
        /* v8 ignore next 3 -- telemetry, disabled in tests */
        if (isInternalLoggingEnabled()) {
          hub.captureLog('error', 'alert rule compensation delete failed', { ruleId: alertRule.id, organizationId });
        }
      });
      throw err;
    }
  }
  return alertRule;
}

/** Throws AlertRuleInputError for a regex the storage server will not run. */
async function assertServerRunsQuery(query: string | null | undefined): Promise<void> {
  const refused = await storedRegexProblem(query);
  if (refused) throw new AlertRuleInputError(refused.message, refused.position);
}

export async function updateAlertRuleChecked(
  id: string,
  organizationId: string,
  patch: UpdateAlertRuleCommandInput,
): Promise<AlertRule | null> {
  // Criteria are validated on the merged result (patch value when present, else the stored value).
  const existing = await alertsService.getAlertRule(id, organizationId);
  if (!existing) return null;

  const { channelIds, alertType, baselineType, deviationMultiplier, minBaselineValue, cooldownMinutes, sustainedMinutes, metadataFilters, metricConfig, spanConfig, ...updateData } = patch;

  const nextType = alertType ?? existing.alertType;
  if (
    (existing.alertType === 'metric') !== (nextType === 'metric') ||
    (existing.alertType === 'span') !== (nextType === 'span')
  ) {
    throw new AlertRuleInputError('A rule cannot be changed to or from a metric or span alert');
  }
  if (spanConfig !== undefined && nextType !== 'span') {
    throw new AlertRuleInputError('spanConfig is only supported on span alerts');
  }
  if (nextType === 'span') {
    assertNoLogFields({ ...patch });
    if (spanConfig) assertValidSpanConfig(spanConfig);
  }
  if (metricConfig !== undefined && nextType !== 'metric') {
    throw new AlertRuleInputError('metricConfig is only supported on metric alerts');
  }
  if (metricConfig) {
    assertValidMetricConfig(metricConfig);
    if (!(await metricProjectsBelongToOrg(metricConfig, organizationId))) throw new AlertRuleProjectError();
  }
  assertValidRuleCriteria({
    alertType: alertType ?? existing.alertType,
    query: patch.query !== undefined ? patch.query : existing.query,
    renotifyMinutes: patch.renotifyMinutes !== undefined ? patch.renotifyMinutes : existing.renotifyMinutes,
    level: patch.level ?? existing.level,
    service: patch.service !== undefined ? patch.service : existing.service,
    metadataFilters: metadataFilters !== undefined ? (metadataFilters ?? []) : existing.metadataFilters,
  });
  // Only a new text: a rule stored before must stay editable, to be turned off for one.
  await assertServerRunsQuery(patch.query);

  await assertChannelsInOrg(channelIds, organizationId);

  const rateOfChangeFields: Record<string, unknown> = {};
  if (alertType !== undefined) rateOfChangeFields.alertType = alertType;
  if (baselineType !== undefined) rateOfChangeFields.baselineType = baselineType;
  if (deviationMultiplier !== undefined) rateOfChangeFields.deviationMultiplier = deviationMultiplier;
  if (minBaselineValue !== undefined) rateOfChangeFields.minBaselineValue = minBaselineValue;
  if (cooldownMinutes !== undefined) rateOfChangeFields.cooldownMinutes = cooldownMinutes;
  if (sustainedMinutes !== undefined) rateOfChangeFields.sustainedMinutes = sustainedMinutes;
  if (metadataFilters !== undefined) rateOfChangeFields.metadataFilters = metadataFilters;
  if (metricConfig !== undefined) rateOfChangeFields.metricConfig = metricConfig;
  if (spanConfig !== undefined) rateOfChangeFields.spanConfig = spanConfig;

  const alertRule = await alertsService.updateAlertRule(id, organizationId, {
    ...updateData,
    ...rateOfChangeFields,
  } as UpdateAlertRuleInput);
  if (!alertRule) return null;

  if (channelIds !== undefined) {
    await notificationChannelsService.setAlertRuleChannels(id, channelIds, organizationId);
  }
  return alertRule;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const SNOOZE_MAX_MS = 365 * DAY_MS;

/** A snooze end must be in the future and within 365 days (AlertRuleInputError). */
export function assertValidSnoozeUntil(until: Date, now: number = Date.now()): void {
  if (until.getTime() <= now) throw new AlertRuleInputError('Snooze end must be in the future');
  if (until.getTime() > now + SNOOZE_MAX_MS) throw new AlertRuleInputError('Snooze end must be within 365 days');
}

/** `until` null ends the snooze. */
export async function snoozeAlertRuleChecked(
  id: string,
  organizationId: string,
  until: Date | null,
): Promise<AlertRule | null> {
  if (until) assertValidSnoozeUntil(until);
  return alertsService.snoozeAlertRule(id, organizationId, until);
}
