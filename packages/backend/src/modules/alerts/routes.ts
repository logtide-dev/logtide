import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { LOG_LEVELS, metadataFiltersSchema, type SpanAlertConfig } from '@logtide/shared';
import { alertsService } from './service.js';
import { AlertRuleInputError } from './validation.js';
import {
  AlertRuleProjectError,
  assertValidSnoozeUntil,
  createAlertRuleChecked,
  snoozeAlertRuleChecked,
  updateAlertRuleChecked,
  type CreateAlertRuleCommandInput,
  type UpdateAlertRuleCommandInput,
} from './rule-commands.js';
import { authenticate } from '../auth/middleware.js';
import { OrganizationsService } from '../organizations/service.js';
import { projectsService } from '../projects/service.js';
import { notificationChannelsService } from '../notification-channels/index.js';
import { auditLogService } from '../audit-log/index.js';
import { metricAlertConfigSchema } from './metric-config.js';
import { spanAlertConfigSchema } from './span-config.js';
import { previewSpanAlert } from './span-preview.js';
import { sendQueryError } from '../traces/query-errors.js';
import { channelIdsSchema, emailRecipientsSchema } from '../../utils/input-limits.js';
import { hostOnly } from '../sigma/webhook-address.js';

const organizationsService = new OrganizationsService();

const levelEnum = z.enum(LOG_LEVELS);
const alertTypeEnum = z.enum(['threshold', 'rate_of_change', 'metric', 'span']);
const baselineTypeEnum = z.enum(['same_time_yesterday', 'same_day_last_week', 'rolling_7d_avg', 'percentile_p95']);

const createAlertRuleSchema = z.object({
  organizationId: z.string().guid(),
  projectId: z.string().guid().optional().nullable(),
  name: z.string().min(1).max(200),
  enabled: z.boolean().optional(),
  service: z.string().max(100).optional().nullable(),
  // Log rules only (threshold, rate_of_change): required there, ignored on metric rules.
  level: z.array(levelEnum).max(levelEnum.options.length).optional(),
  threshold: z.number().int().min(1).optional(),
  timeWindow: z.number().int().min(1).optional(),
  alertType: alertTypeEnum.optional(),
  baselineType: baselineTypeEnum.optional().nullable(),
  deviationMultiplier: z.number().min(1.5).max(20).optional().nullable(),
  minBaselineValue: z.number().int().min(0).optional().nullable(),
  cooldownMinutes: z.number().int().min(5).max(1440).optional().nullable(),
  sustainedMinutes: z.number().int().min(1).max(60).optional().nullable(),
  emailRecipients: emailRecipientsSchema.optional(),
  webhookUrl: z.string().url().max(2048).optional().nullable(),
  channelIds: channelIdsSchema.optional(),
  metadataFilters: metadataFiltersSchema,
  query: z.string().max(2000).optional().nullable(),
  renotifyMinutes: z.number().int().min(5).max(1440).optional().nullable(),
  metricConfig: metricAlertConfigSchema.optional(),
  spanConfig: spanAlertConfigSchema.optional(),
}).refine(
  (data) => {
    if (data.alertType === 'rate_of_change') {
      return !!data.baselineType && data.deviationMultiplier != null;
    }
    return true;
  },
  { message: 'Rate-of-change alerts require baselineType and deviationMultiplier' }
).superRefine((data, ctx) => {
  if (data.alertType === 'span') {
    // The project and the log-only fields are checked by createAlertRuleChecked.
    if (!data.spanConfig) {
      ctx.addIssue({ code: 'custom', message: 'Span alerts require spanConfig', path: ['spanConfig'] });
    }
    if (data.metricConfig !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'metricConfig is only supported on metric alerts', path: ['metricConfig'] });
    }
    return;
  }
  if (data.spanConfig !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'spanConfig is only supported on span alerts', path: ['spanConfig'] });
  }
  if (data.alertType === 'metric') {
    if (!data.metricConfig) {
      ctx.addIssue({ code: 'custom', message: 'Metric alerts require metricConfig', path: ['metricConfig'] });
    }
    return;
  }
  if (data.metricConfig !== undefined) {
    ctx.addIssue({ code: 'custom', message: 'metricConfig is only supported on metric alerts', path: ['metricConfig'] });
  }
  if (!data.level || data.level.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'At least one level is required', path: ['level'] });
  }
  if (data.threshold === undefined) {
    ctx.addIssue({ code: 'custom', message: 'threshold is required', path: ['threshold'] });
  }
  if (data.timeWindow === undefined) {
    ctx.addIssue({ code: 'custom', message: 'timeWindow is required', path: ['timeWindow'] });
  }
});

const updateAlertRuleSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  enabled: z.boolean().optional(),
  service: z.string().max(100).optional().nullable(),
  level: z.array(levelEnum).min(1).max(levelEnum.options.length).optional(),
  threshold: z.number().int().min(1).optional(),
  timeWindow: z.number().int().min(1).optional(),
  alertType: alertTypeEnum.optional(),
  baselineType: baselineTypeEnum.optional().nullable(),
  deviationMultiplier: z.number().min(1.5).max(20).optional().nullable(),
  minBaselineValue: z.number().int().min(0).optional().nullable(),
  cooldownMinutes: z.number().int().min(5).max(1440).optional().nullable(),
  sustainedMinutes: z.number().int().min(1).max(60).optional().nullable(),
  emailRecipients: emailRecipientsSchema.optional(),
  webhookUrl: z.string().url().max(2048).optional().nullable(),
  channelIds: channelIdsSchema.optional(),
  metadataFilters: metadataFiltersSchema.optional(),
  query: z.string().max(2000).optional().nullable(),
  renotifyMinutes: z.number().int().min(5).max(1440).optional().nullable(),
  metricConfig: metricAlertConfigSchema.optional(),
  spanConfig: spanAlertConfigSchema.optional(),
}).refine(
  (data) => {
    if (data.alertType === 'rate_of_change') {
      return !!data.baselineType && data.deviationMultiplier != null;
    }
    return true;
  },
  { message: 'Rate-of-change alerts require baselineType and deviationMultiplier' }
);

const alertRuleIdSchema = z.object({
  id: z.string().guid('Invalid alert rule ID format'),
});

const getAlertsQuerySchema = z.object({
  organizationId: z.string().guid('organizationId must be a valid uuid'),
  projectId: z.string().guid().optional(),
  enabledOnly: z
    .string()
    .optional()
    .transform((val) => val === 'true'),
});

const parsePositiveInt = (val: string | undefined, fallback: number, max: number): number => {
  if (!val) return fallback;
  const n = parseInt(val, 10);
  if (isNaN(n) || n < 0) return fallback;
  return Math.min(n, max);
};

const getHistoryQuerySchema = z.object({
  organizationId: z.string().guid('organizationId must be a valid uuid'),
  projectId: z.string().guid().optional(),
  ruleId: z.string().guid().optional(),
  limit: z
    .string()
    .optional()
    .transform((val) => parsePositiveInt(val, 100, 500)),
  offset: z
    .string()
    .optional()
    .transform((val) => parsePositiveInt(val, 0, 100000)),
});

const orgQuerySchema = z.object({
  organizationId: z.string().guid('organizationId must be a valid uuid'),
});

const previewAlertRuleSchema = z.object({
  organizationId: z.string().guid(),
  projectId: z.string().guid().optional().nullable(),
  service: z.string().max(100).optional().nullable(),
  level: z.array(levelEnum).min(1).max(levelEnum.options.length),
  threshold: z.number().int().min(1),
  timeWindow: z.number().int().min(1).max(1440), // Max 24 hours
  previewRange: z.enum(['1d', '7d', '14d', '30d']),
  // Same filters as a saved threshold rule. Unknown keys are stripped, so the
  // edit form (or a GET /:id rule) can be posted as is.
  query: z.string().max(2000).optional().nullable(),
  metadataFilters: metadataFiltersSchema.optional(),
});

const previewSpanAlertSchema = z.object({
  projectId: z.string().guid(),
  spanConfig: spanAlertConfigSchema,
});

/**
 * Check if user is member of organization
 */
async function checkOrganizationMembership(
  userId: string,
  organizationId: string
): Promise<boolean> {
  const organizations = await organizationsService.getUserOrganizations(userId);
  return organizations.some((org) => org.id === organizationId);
}

/**
 * Enrich alert rule with channelIds
 */
async function enrichAlertRuleWithChannels<T extends { id: string }>(
  alertRule: T
): Promise<T & { channelIds: string[] }> {
  const channels = await notificationChannelsService.getAlertRuleChannels(alertRule.id);
  return {
    ...alertRule,
    channelIds: channels.map((c) => c.id),
  };
}

/**
 * Enrich multiple alert rules with channelIds
 */
async function enrichAlertRulesWithChannels<T extends { id: string }>(
  alertRules: T[]
): Promise<Array<T & { channelIds: string[] }>> {
  return Promise.all(alertRules.map(enrichAlertRuleWithChannels));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Add `triggersLast24h` (notifications in the last 24 hours) to each rule,
 * with one grouped query for the whole organization.
 */
async function withTriggersLast24h<T extends { id: string }>(
  organizationId: string,
  alertRules: T[]
): Promise<Array<T & { triggersLast24h: number }>> {
  if (alertRules.length === 0) return [];
  const counts = await alertsService.countTriggersSince(organizationId, new Date(Date.now() - DAY_MS));
  return alertRules.map((rule) => ({ ...rule, triggersLast24h: counts.get(rule.id) ?? 0 }));
}

const snoozeBodySchema = z.object({
  until: z.string().datetime({ offset: true }),
});

const ADMIN_ONLY_ERROR = 'Only organization owners and admins can change alert rules';

/** Alert rules are configured by owners and admins; members read them. */
async function isRuleAdmin(request: any, organizationId: string): Promise<boolean> {
  return organizationsService.isOwnerOrAdmin(organizationId, request.user.id);
}

/** Members read the rules without what a webhook address can hold besides its host. */
async function asSeenBy<T extends { webhookUrl: string | null }>(
  request: any,
  organizationId: string,
  alertRules: T[]
): Promise<T[]> {
  if (await isRuleAdmin(request, organizationId)) return alertRules;
  return alertRules.map((rule) => ({ ...rule, webhookUrl: hostOnly(rule.webhookUrl) }));
}

/**
 * Shared body of POST/DELETE /:id/snooze: membership (403), rule in the
 * organization (404), update, audit `rule.updated`, enriched response.
 */
async function setSnooze(
  request: any,
  reply: any,
  id: string,
  organizationId: string,
  until: Date | null
) {
  const isMember = await checkOrganizationMembership(request.user.id, organizationId);
  if (!isMember) {
    return reply.status(403).send({
      error: 'You are not a member of this organization',
    });
  }
  if (!(await isRuleAdmin(request, organizationId))) {
    return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
  }

  const alertRule = await snoozeAlertRuleChecked(id, organizationId, until);
  if (!alertRule) {
    return reply.status(404).send({
      error: 'Alert rule not found',
    });
  }

  await auditLogService.record({
    action: 'rule.updated',
    target: { type: 'alert_rule', id },
    organizationId,
    metadata: { updatedFields: ['snoozedUntil'], snoozedUntil: until ? until.toISOString() : null },
  });

  const [enrichedRule] = await withTriggersLast24h(organizationId, [
    await enrichAlertRuleWithChannels(alertRule),
  ]);
  return reply.send({ alertRule: enrichedRule });
}

/** 400 body of a schema failure; an attribute grammar error also carries its `position`. */
function validationErrorBody(error: z.ZodError): { error: string; details: z.ZodIssue[]; position?: number } {
  const positioned = error.issues
    .map((issue) => (issue as { params?: { position?: unknown } }).params?.position)
    .find((p): p is number => typeof p === 'number');
  return positioned !== undefined
    ? { error: 'Validation error', details: error.issues, position: positioned }
    : { error: 'Validation error', details: error.issues };
}

function inputErrorBody(error: AlertRuleInputError): { error: string; position?: number } {
  return error.position !== undefined
    ? { error: error.message, position: error.position }
    : { error: error.message };
}

export async function alertsRoutes(fastify: FastifyInstance) {
  // All routes require authentication
  fastify.addHook('onRequest', authenticate);

  // Create alert rule
  fastify.post('/', async (request: any, reply) => {
    try {
      const body = createAlertRuleSchema.parse(request.body);

      // Check if user is member of organization
      const isMember = await checkOrganizationMembership(request.user.id, body.organizationId);
      if (!isMember) {
        return reply.status(403).send({
          error: 'You are not a member of this organization',
        });
      }

      if (!(await isRuleAdmin(request, body.organizationId))) {
        return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
      }

      const alertRule = await createAlertRuleChecked(body as CreateAlertRuleCommandInput);

      const enrichedRule = await enrichAlertRuleWithChannels(alertRule);

      await auditLogService.record({
        action: 'rule.created',
        target: { type: 'alert_rule', id: alertRule.id },
        organizationId: body.organizationId,
        metadata: {
          name: alertRule.name,
          threshold: (alertRule.metricConfig ?? alertRule.spanConfig)?.threshold ?? alertRule.threshold,
          alertType: alertRule.alertType,
        },
      });

      // A new rule has no history yet.
      return reply.status(201).send({ alertRule: { ...enrichedRule, triggersLast24h: 0 } });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send(validationErrorBody(error));
      }
      if (error instanceof AlertRuleInputError) {
        return reply.status(400).send(inputErrorBody(error));
      }
      if (error instanceof AlertRuleProjectError) {
        return reply.status(403).send({ error: error.message });
      }

      throw error;
    }
  });

  // Get alert rules for organization
  fastify.get('/', async (request: any, reply) => {
    try {
      const query = getAlertsQuerySchema.parse(request.query);
      const { organizationId } = query;

      // Check if user is member of organization
      const isMember = await checkOrganizationMembership(request.user.id, organizationId);
      if (!isMember) {
        return reply.status(403).send({
          error: 'You are not a member of this organization',
        });
      }

      const alertRules = await alertsService.getAlertRules(organizationId, {
        projectId: query.projectId,
        enabledOnly: query.enabledOnly,
      });

      const enrichedRules = await withTriggersLast24h(
        organizationId,
        await enrichAlertRulesWithChannels(alertRules)
      );
      return reply.send({ alertRules: await asSeenBy(request, organizationId, enrichedRules) });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }

      throw error;
    }
  });

  // Get alert history (must be before /:id to avoid route conflict)
  fastify.get('/history', async (request: any, reply) => {
    try {
      const query = getHistoryQuerySchema.parse(request.query);
      const { organizationId } = query;

      // Check if user is member of organization
      const isMember = await checkOrganizationMembership(request.user.id, organizationId);
      if (!isMember) {
        return reply.status(403).send({
          error: 'You are not a member of this organization',
        });
      }

      const history = await alertsService.getAlertHistory(organizationId, {
        projectId: query.projectId,
        ruleId: query.ruleId,
        limit: query.limit,
        offset: query.offset,
      });

      return reply.send(history);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }

      throw error;
    }
  });

  // Preview alert rule (must be before /:id to avoid route conflict)
  fastify.post('/preview', async (request: any, reply) => {
    try {
      const body = previewAlertRuleSchema.parse(request.body);

      // Check if user is member of organization
      const isMember = await checkOrganizationMembership(request.user.id, body.organizationId);
      if (!isMember) {
        return reply.status(403).send({
          error: 'You are not a member of this organization',
        });
      }

      // Ensure the supplied project actually belongs to the organization.
      // Without this check a user could preview another tenant's logs by
      // pairing their own orgId with a known foreign projectId.
      if (body.projectId && !(await projectsService.projectBelongsToOrg(body.projectId, body.organizationId))) {
        return reply.status(403).send({
          error: 'Project does not belong to this organization',
        });
      }

      const preview = await alertsService.previewAlertRule(body);

      return reply.send({ preview });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send(validationErrorBody(error));
      }
      if (error instanceof AlertRuleInputError) {
        return reply.status(400).send(inputErrorBody(error));
      }

      throw error;
    }
  });

  // Preview a span alert rule (must be before /:id to avoid route conflict)
  fastify.post('/span-preview', async (request: any, reply) => {
    try {
      const body = previewSpanAlertSchema.parse(request.body);

      // Scoped by the caller's memberships: a project of another organization,
      // an unknown one and a deleted one answer the same.
      const project = await projectsService.getProjectById(body.projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(403).send({ error: 'You do not have access to this project' });
      }

      return reply.send(await previewSpanAlert(project.id, body.spanConfig as unknown as SpanAlertConfig));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send(validationErrorBody(error));
      }
      if (sendQueryError(reply, error)) return reply;

      throw error;
    }
  });

  // Snooze an alert rule until a time (must be before /:id routes)
  fastify.post('/:id/snooze', async (request: any, reply) => {
    const params = alertRuleIdSchema.safeParse(request.params);
    if (!params.success) {
      return reply.status(400).send({ error: 'Invalid alert rule ID format' });
    }
    try {
      const { organizationId } = orgQuerySchema.parse(request.query);
      const { until } = snoozeBodySchema.parse(request.body ?? {});

      const untilDate = new Date(until);
      // Validated before the membership check, as before.
      assertValidSnoozeUntil(untilDate);

      return await setSnooze(request, reply, params.data.id, organizationId, untilDate);
    } catch (error) {
      if (error instanceof AlertRuleInputError) {
        return reply.status(400).send(inputErrorBody(error));
      }
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }

      throw error;
    }
  });

  // End the snooze of an alert rule
  fastify.delete('/:id/snooze', async (request: any, reply) => {
    const params = alertRuleIdSchema.safeParse(request.params);
    if (!params.success) {
      return reply.status(400).send({ error: 'Invalid alert rule ID format' });
    }
    try {
      const { organizationId } = orgQuerySchema.parse(request.query);
      return await setSnooze(request, reply, params.data.id, organizationId, null);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }

      throw error;
    }
  });

  // Get alert rule by ID
  fastify.get('/:id', async (request: any, reply) => {
    try {
      const { id } = alertRuleIdSchema.parse(request.params);
      const { organizationId } = orgQuerySchema.parse(request.query);

      // Check if user is member of organization
      const isMember = await checkOrganizationMembership(request.user.id, organizationId);
      if (!isMember) {
        return reply.status(403).send({
          error: 'You are not a member of this organization',
        });
      }

      const alertRule = await alertsService.getAlertRule(id, organizationId);

      if (!alertRule) {
        return reply.status(404).send({
          error: 'Alert rule not found',
        });
      }

      const [enrichedRule] = await withTriggersLast24h(organizationId, [
        await enrichAlertRuleWithChannels(alertRule),
      ]);
      const [shown] = await asSeenBy(request, organizationId, [enrichedRule]);
      return reply.send({ alertRule: shown });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Invalid alert rule ID format',
        });
      }

      throw error;
    }
  });

  // Update alert rule
  fastify.put('/:id', async (request: any, reply) => {
    try {
      const { id } = alertRuleIdSchema.parse(request.params);
      const body = updateAlertRuleSchema.parse(request.body);
      const { organizationId } = orgQuerySchema.parse(request.query);

      // Check if user is member of organization
      const isMember = await checkOrganizationMembership(request.user.id, organizationId);
      if (!isMember) {
        return reply.status(403).send({
          error: 'You are not a member of this organization',
        });
      }

      if (!(await isRuleAdmin(request, organizationId))) {
        return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
      }

      const alertRule = await updateAlertRuleChecked(id, organizationId, body as UpdateAlertRuleCommandInput);
      if (!alertRule) {
        return reply.status(404).send({
          error: 'Alert rule not found',
        });
      }

      const [enrichedRule] = await withTriggersLast24h(organizationId, [
        await enrichAlertRuleWithChannels(alertRule),
      ]);

      await auditLogService.record({
        action: 'rule.updated',
        target: { type: 'alert_rule', id },
        organizationId,
        metadata: { updatedFields: Object.keys(body) },
      });

      return reply.send({ alertRule: enrichedRule });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send(validationErrorBody(error));
      }
      if (error instanceof AlertRuleInputError) {
        return reply.status(400).send(inputErrorBody(error));
      }
      if (error instanceof AlertRuleProjectError) {
        return reply.status(403).send({ error: error.message });
      }

      throw error;
    }
  });

  // Delete alert rule
  fastify.delete('/:id', async (request: any, reply) => {
    try {
      const { id } = alertRuleIdSchema.parse(request.params);
      const { organizationId } = orgQuerySchema.parse(request.query);

      // Check if user is member of organization
      const isMember = await checkOrganizationMembership(request.user.id, organizationId);
      if (!isMember) {
        return reply.status(403).send({
          error: 'You are not a member of this organization',
        });
      }

      if (!(await isRuleAdmin(request, organizationId))) {
        return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
      }

      const deleted = await alertsService.deleteAlertRule(id, organizationId);

      if (!deleted) {
        return reply.status(404).send({
          error: 'Alert rule not found',
        });
      }

      await auditLogService.record({
        action: 'rule.deleted',
        target: { type: 'alert_rule', id },
        organizationId,
      });

      return reply.status(204).send();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Invalid alert rule ID format',
        });
      }

      throw error;
    }
  });
}
