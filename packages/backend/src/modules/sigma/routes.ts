import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SigmaService } from './service.js';
import { sigmaSyncService } from './sync-service.js';
import { projectsService } from '../projects/service.js';
import { categoryPathSchema, syncSelectionSchema } from './selection.js';
import { MITREMapper } from './mitre-mapper.js';
import { authenticate } from '../auth/middleware.js';
import { OrganizationsService } from '../organizations/service.js';
import { notificationChannelsService } from '../notification-channels/index.js';
import { auditLogService } from '../audit-log/service.js';
import { MAX_NOTICE_COOLDOWN_SECONDS, SIGMA_RULE_STATES, type SigmaRuleState } from '@logtide/shared';
import { withLimitLock } from '../../capabilities/index.js';
import { CapabilityError } from '../../capabilities/errors.js';
import { setSigmaRuleStateChecked } from './rule-commands.js';
import { assertRoomForRules, auditActionFor, stateForEnabled } from './rule-state.js';
import { trySamples } from './rule-samples.js';
import { ruleTestingRoutes } from './rule-testing-routes.js';
import { isRunning } from './types.js';
import { RulesTooLargeError } from './organization-size.js';
import { sigmaRuleRoutes } from './rule-routes.js';
import { ruleSourceRoutes } from './sources/routes.js';
import { SourceRequestError } from './sources/request-error.js';
import { logsourceRoutes } from './logsource/routes.js';
import { overrideRoutes } from './override-routes.js';
import { OverrideError, setNoticeCooldown, setOverrideChannels } from './override-service.js';
import { hostOnly, ignoredWebhookWarnings } from './webhook-address.js';
import { ruleManagementService } from './rule-management-service.js';
import { ruleListQuerySchema } from './rule-query.js';
import { SigmaParser } from '@logtide/sigma-engine/internals';
import { SigmaRuleUnsupportedError } from './support-state.js';
import { YamlTooLargeError, assertYamlWithinLimit } from './yaml.js';
import { channelIdsSchema, emailRecipientsSchema } from '../../utils/input-limits.js';

const sigmaService = new SigmaService();
const organizationsService = new OrganizationsService();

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

const RULE_ADMIN_ERROR = 'Only organization owners and admins can change Sigma rules';

/**
 * Sigma Rules API Routes
 */
/** The project a request names belongs to its organization, or it names none. */
async function isOwnProject({ organizationId, projectId }: { organizationId: string; projectId?: string }): Promise<boolean> {
  return projectId === undefined || projectsService.projectBelongsToOrg(projectId, organizationId);
}

export async function sigmaRoutes(fastify: FastifyInstance) {
  // All routes require authentication
  fastify.addHook('onRequest', authenticate);
  /**
   * POST /api/v1/sigma/import
   * Import a Sigma rule from YAML
   */
  fastify.post(
    '/api/v1/sigma/import',
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: '1 minute',
        },
      },
      schema: {
        body: {
          type: 'object',
          required: ['yaml', 'organizationId'],
          properties: {
            yaml: { type: 'string' },
            organizationId: { type: 'string', format: 'uuid' },
            projectId: { type: 'string', format: 'uuid' },
            emailRecipients: {
              type: 'array',
              items: { type: 'string', format: 'email' },
            },
            // Ignored, whatever it holds: old clients still send it.
            webhookUrl: {},
            channelIds: {
              type: 'array',
              items: { type: 'string', format: 'uuid' },
            },
            createAlertRule: { type: 'boolean', default: true },
            state: { type: 'string', enum: [...SIGMA_RULE_STATES] },
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const schema = z.object({
          yaml: z.string().min(1),
          organizationId: z.string().guid(),
          projectId: z.string().guid().optional(),
          emailRecipients: emailRecipientsSchema.optional(),
          webhookUrl: z.unknown().optional(),
          channelIds: channelIdsSchema.optional(),
          createAlertRule: z.boolean().optional().default(true),
          // Production when left out, as before states existed.
          state: z.enum(SIGMA_RULE_STATES).optional(),
        });

        const body = schema.parse(request.body);
        const { channelIds, webhookUrl, ...importData } = body;

        // Verify user is member of organization
        const isMember = await checkOrganizationMembership(
          request.user.id,
          body.organizationId
        );

        if (!isMember) {
          return reply.code(403).send({
            error: 'User is not a member of this organization',
          });
        }

        if (!(await organizationsService.isOwnerOrAdmin(body.organizationId, request.user.id))) {
          return reply.code(403).send({ error: RULE_ADMIN_ERROR });
        }
        if (!(await isOwnProject(body))) return reply.code(404).send({ error: 'Project not found' });

        try {
          assertYamlWithinLimit(body.yaml);
        } catch (error) {
          if (error instanceof YamlTooLargeError) {
            return reply.code(400).send({ error: error.message });
          }
          throw error;
        }

        // Cap on running sigma rules (#214 follow-up, WS2). Serialize the
        // count + import per org so concurrent imports can't race past the cap.
        const result = await withLimitLock(body.organizationId, 'sigma.max_active_rules', async () => {
          await assertRoomForRules(body.organizationId, isRunning(body.state ?? 'production') ? 1 : 0);
          return sigmaService.importSigmaRule({ ...importData, userId: request.user.id });
        });

        // Associate channels with the sigma rule if import was successful
        if (result.sigmaRule && channelIds && channelIds.length > 0) {
          await notificationChannelsService.setSigmaRuleChannels(result.sigmaRule.id, channelIds, body.organizationId);
        }

        if (result.errors.length > 0) {
          return reply.code(400).send(result);
        }

        result.warnings.push(...ignoredWebhookWarnings(webhookUrl));

        await auditLogService.record({
          action: 'rule.imported',
          target: { type: 'sigma_rule', id: result.sigmaRule?.id ?? null },
          organizationId: body.organizationId,
          metadata: { title: result.sigmaRule?.title, state: result.sigmaRule?.state },
        });

        return reply.send(result);
      } catch (error) {
        if (error instanceof CapabilityError || error instanceof RulesTooLargeError) {
          throw error;
        }
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }

        console.error('[Sigma Import] Error:', error);
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Internal server error',
        });
      }
    }
  );

  /**
   * GET /api/v1/sigma/rules
   * List Sigma rules for an organization
   */
  fastify.get(
    '/api/v1/sigma/rules',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['organizationId'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request: any, reply) => {
      const query = ruleListQuerySchema.parse(request.query);

      // Verify user is member of organization
      const isMember = await checkOrganizationMembership(
        request.user.id,
        query.organizationId
      );

      if (!isMember) {
        return reply.code(403).send({
          error: 'User is not a member of this organization',
        });
      }

      // Without page/pageSize every rule is returned (legacy callers).
      // Rules carry hits7d, lastFiredAt, source, packId and exceptionCount.
      const result = await ruleManagementService.list(query);

      if (!(await organizationsService.isOwnerOrAdmin(query.organizationId, request.user.id))) {
        result.rules = result.rules.map((rule) => ({ ...rule, webhookUrl: hostOnly(rule.webhookUrl) }));
      }
      return reply.send(result);
    }
  );

  /**
   * GET /api/v1/sigma/rules/:id
   * Get a specific Sigma rule
   */
  fastify.get(
    '/api/v1/sigma/rules/:id',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
        querystring: {
          type: 'object',
          required: ['organizationId'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
          },
        },
        response: {
          403: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
          404: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      },
    },
    async (request: any, reply) => {
      const paramsSchema = z.object({
        id: z.string().guid(),
      });

      const querySchema = z.object({
        organizationId: z.string().guid(),
      });

      const params = paramsSchema.parse(request.params);
      const query = querySchema.parse(request.query);

      // Verify user is member of organization
      const isMember = await checkOrganizationMembership(
        request.user.id,
        query.organizationId
      );

      if (!isMember) {
        return reply.code(403).send({
          error: 'User is not a member of this organization',
        });
      }

      // Detail adds yaml, yamlReconstructed, editable, hits7d, lastFiredAt
      // on top of the stored rule fields.
      const rule = await ruleManagementService.getDetail(params.id, query.organizationId);

      if (!rule) {
        return reply.code(404).send({ error: 'Sigma rule not found' });
      }

      if (!(await organizationsService.isOwnerOrAdmin(query.organizationId, request.user.id))) {
        rule.webhookUrl = hostOnly(rule.webhookUrl);
      }
      return reply.send({ rule });
    }
  );

  /**
   * PATCH /api/v1/sigma/rules/:id
   * Update a Sigma rule (state, channels, definition). `enabled` is the older
   * way to write the state: true is production, false is off.
   */
  fastify.patch(
    '/api/v1/sigma/rules/:id',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
        body: {
          type: 'object',
          required: ['organizationId'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
            enabled: { type: 'boolean' },
            state: { type: 'string', enum: [...SIGMA_RULE_STATES] },
            channelIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
            yaml: { type: 'string' },
            // Checked below: null means the default.
            noticeCooldownSeconds: {},
          },
        },
      },
    },
    async (request: any, reply) => {
      const paramsSchema = z.object({
        id: z.string().guid(),
      });

      const bodySchema = z.object({
        organizationId: z.string().guid(),
        enabled: z.boolean().optional(),
        state: z.enum(SIGMA_RULE_STATES).optional(),
        channelIds: channelIdsSchema.optional(),
        yaml: z.string().min(1).optional(),
        // Minimum time between two notices, null for the default.
        noticeCooldownSeconds: z.number().int().min(0).max(MAX_NOTICE_COOLDOWN_SECONDS).nullable().optional(),
      });

      const params = paramsSchema.parse(request.params);
      const body = bodySchema.parse(request.body);
      if (body.state !== undefined && body.enabled !== undefined) {
        return reply.code(400).send({ error: 'Send either state or enabled, not both' });
      }
      const state = body.state ?? (body.enabled === undefined ? undefined : stateForEnabled(body.enabled));

      // Verify user is member of organization
      const isMember = await checkOrganizationMembership(
        request.user.id,
        body.organizationId
      );

      if (!isMember) {
        return reply.code(403).send({
          error: 'User is not a member of this organization',
        });
      }

      if (!(await organizationsService.isOwnerOrAdmin(body.organizationId, request.user.id))) {
        return reply.code(403).send({ error: RULE_ADMIN_ERROR });
      }

      let rule = null;
      let from: SigmaRuleState | null = null;
      let samples;

      // Edit the rule definition from YAML (custom rules only)
      if (body.yaml !== undefined) {
        try {
          assertYamlWithinLimit(body.yaml);
        } catch (error) {
          if (error instanceof YamlTooLargeError) {
            return reply.code(400).send({ error: error.message });
          }
          throw error;
        }

        const current = await ruleManagementService.getDetail(params.id, body.organizationId);
        if (!current) {
          return reply.code(404).send({ error: 'Sigma rule not found' });
        }
        if (!current.editable) {
          return reply.code(409).send({ error: 'Only custom rules can be edited' });
        }

        const parsed = SigmaParser.parse(body.yaml);
        if (!parsed.rule) {
          return reply.code(400).send({ error: 'Invalid rule', errors: parsed.errors });
        }

        try {
          await sigmaService.updateRuleDefinition(params.id, body.organizationId, parsed.rule, body.yaml, {
            userId: request.user.id,
          });
        } catch (error) {
          if (error instanceof SigmaRuleUnsupportedError) {
            return reply.code(409).send({ error: error.message, problems: error.problems });
          }
          throw error;
        }
        // An unexpected outcome is told, it does not undo the change.
        samples = await trySamples(params.id, body.organizationId);
      }

      // Change the state if asked
      if (state !== undefined) {
        // The plan limit is checked in the shared command.
        try {
          const moved = await setSigmaRuleStateChecked(params.id, body.organizationId, state, request.user.id);
          rule = moved?.rule ?? null;
          from = moved?.from ?? null;
        } catch (error) {
          if (error instanceof SigmaRuleUnsupportedError) {
            return reply.code(409).send({ error: error.message, problems: error.problems });
          }
          throw error;
        }
        if (!rule) {
          return reply.code(404).send({ error: 'Sigma rule not found' });
        }
      }

      // Update channels if provided
      const tuned: string[] = [];
      if (body.channelIds !== undefined) {
        // Verify the rule exists if we haven't already fetched it
        if (!rule) {
          rule = await sigmaService.getSigmaRuleById(params.id, body.organizationId);
          if (!rule) {
            return reply.code(404).send({ error: 'Sigma rule not found' });
          }
        }
        // On a synced rule they belong to the override: writing the source's
        // would change nothing of what is notified.
        try {
          if (await setOverrideChannels(params.id, body.organizationId, body.channelIds, request.user.id)) {
            tuned.push('channelIds');
          }
        } catch (error) {
          if (error instanceof OverrideError) return reply.code(error.statusCode).send({ error: error.message });
          throw error;
        }
        if (tuned.length === 0) {
          await notificationChannelsService.setSigmaRuleChannels(params.id, body.channelIds, body.organizationId);
        }
      }

      if (body.noticeCooldownSeconds !== undefined) {
        try {
          const onOverride = await setNoticeCooldown(
            params.id,
            body.organizationId,
            body.noticeCooldownSeconds,
            request.user.id
          );
          if (onOverride) tuned.push('noticeCooldownSeconds');
        } catch (error) {
          if (error instanceof OverrideError) return reply.code(error.statusCode).send({ error: error.message });
          throw error;
        }
      }

      if (
        state === undefined && body.channelIds === undefined && body.yaml === undefined &&
        body.noticeCooldownSeconds === undefined
      ) {
        return reply.code(400).send({ error: 'No update fields provided' });
      }

      // Fetch updated rule to return
      const updatedRule = await sigmaService.getSigmaRuleById(params.id, body.organizationId);

      const sigmaAction = state === undefined ? 'rule.updated' as const : auditActionFor(from, state);
      await auditLogService.record({
        action: sigmaAction,
        target: { type: 'sigma_rule', id: params.id },
        organizationId: body.organizationId,
        metadata: {
          ...(state !== undefined ? { enabled: state === 'production', state, from } : {}),
          channelIds: body.channelIds,
          ...(body.noticeCooldownSeconds !== undefined ? { noticeCooldownSeconds: body.noticeCooldownSeconds } : {}),
          ...(tuned.length > 0 ? { override: tuned } : {}),
          ...(body.yaml !== undefined ? { yaml: true } : {}),
        },
      });

      return reply.send({ rule: updatedRule, ...(samples ? { samples } : {}) });
    }
  );

  /**
   * DELETE /api/v1/sigma/rules/:id
   * Delete a Sigma rule (and optionally its alert rule)
   */
  fastify.delete(
    '/api/v1/sigma/rules/:id',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', format: 'uuid' },
          },
        },
        querystring: {
          type: 'object',
          required: ['organizationId'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
            deleteAlertRule: { type: 'boolean', default: false },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              success: { type: 'boolean' },
            },
          },
          403: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
          404: {
            type: 'object',
            properties: {
              error: { type: 'string' },
            },
          },
        },
      },
    },
    async (request: any, reply) => {
      const paramsSchema = z.object({
        id: z.string().guid(),
      });

      const querySchema = z.object({
        organizationId: z.string().guid(),
        deleteAlertRule: z.boolean().optional().default(false),
      });

      const params = paramsSchema.parse(request.params);
      const query = querySchema.parse(request.query);

      // Verify user is member of organization
      const isMember = await checkOrganizationMembership(
        request.user.id,
        query.organizationId
      );

      if (!isMember) {
        return reply.code(403).send({
          error: 'User is not a member of this organization',
        });
      }

      if (!(await organizationsService.isOwnerOrAdmin(query.organizationId, request.user.id))) {
        return reply.code(403).send({ error: RULE_ADMIN_ERROR });
      }

      try {
        await sigmaService.deleteSigmaRule(
          params.id,
          query.organizationId,
          query.deleteAlertRule
        );
      } catch (error) {
        if (error instanceof Error && error.message === 'Sigma rule not found') {
          return reply.code(404).send({ error: 'Sigma rule not found' });
        }
        throw error;
      }

      await auditLogService.record({
        action: 'rule.deleted',
        target: { type: 'sigma_rule', id: params.id },
        organizationId: query.organizationId,
      });

      return reply.send({ success: true });
    }
  );

  /**
   * POST /api/v1/sigma/sync
   * Sync rules from SigmaHQ repository (granular selection)
   */
  fastify.post(
    '/api/v1/sigma/sync',
    {
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '1 minute',
        },
      },
      schema: {
        body: {
          type: 'object',
          required: ['organizationId'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
            projectId: { type: 'string', format: 'uuid' },
            // Legacy: single category (deprecated)
            category: { type: 'string' },
            // New: granular selection (categories + individual rules)
            selection: {
              type: 'object',
              properties: {
                categories: {
                  type: 'array',
                  items: { type: 'string' },
                },
                rules: {
                  type: 'array',
                  items: { type: 'string' },
                },
              },
            },
            limit: { type: 'number', minimum: 1, maximum: 1000 },
            autoCreateAlerts: { type: 'boolean', default: false },
            initialState: { type: 'string', enum: [...SIGMA_RULE_STATES] },
            emailRecipients: {
              type: 'array',
              items: { type: 'string', format: 'email' },
            },
            // Ignored, whatever it holds: old clients still send it.
            webhookUrl: {},
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const schema = z.object({
          organizationId: z.string().guid(),
          projectId: z.string().guid().optional(),
          category: categoryPathSchema.optional(), // Legacy
          selection: syncSelectionSchema.optional(),
          limit: z.number().min(1).max(1000).optional(),
          autoCreateAlerts: z.boolean().optional().default(false),
          // State of the rules it adds, test when left out.
          initialState: z.enum(SIGMA_RULE_STATES).optional(),
          emailRecipients: emailRecipientsSchema.optional(),
          webhookUrl: z.unknown().optional(),
        });

        const body = schema.parse(request.body);

        // Verify user is member of organization
        const isMember = await checkOrganizationMembership(
          request.user.id,
          body.organizationId
        );

        if (!isMember) {
          return reply.code(403).send({
            error: 'User is not a member of this organization',
          });
        }

        if (!(await organizationsService.isOwnerOrAdmin(body.organizationId, request.user.id))) {
          return reply.code(403).send({ error: RULE_ADMIN_ERROR });
        }
        if (!(await isOwnProject(body))) return reply.code(404).send({ error: 'Project not found' });

        console.log(`[Sigma Sync API] Starting sync for organization ${body.organizationId}`);

        const { webhookUrl, ...options } = body;
        const result = await sigmaSyncService.syncFromSigmaHQ({ ...options, userId: request.user.id });
        result.warnings.push(...ignoredWebhookWarnings(webhookUrl));

        return reply.send(result);
      } catch (error) {
        if (error instanceof CapabilityError || error instanceof SourceRequestError) {
          throw error;
        }
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }

        console.error('[Sigma Sync API] Error:', error);
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Internal server error',
        });
      }
    }
  );

  /**
   * GET /api/v1/sigma/tree
   * Get hierarchical category tree (for tree-multiselect)
   */
  fastify.get(
    '/api/v1/sigma/tree',
    async (_request: any, reply) => {
      try {
        const { sigmahqClient } = await import('./github-client.js');
        const tree = await sigmahqClient.buildCategoryTree();
        return reply.send({ tree });
      } catch (error) {
        console.error('[Sigma Tree API] Error:', error);
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to fetch category tree',
        });
      }
    }
  );

  /**
   * GET /api/v1/sigma/categories/:path/rules
   * Get rules for a specific category (lazy loading)
   */
  fastify.get(
    '/api/v1/sigma/categories/:path/rules',
    {
      schema: {
        params: {
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string' },
          },
        },
        querystring: {
          type: 'object',
          properties: {
            includeMetadata: { type: 'boolean', default: false },
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const paramsSchema = z.object({
          path: z.string(),
        });

        const querySchema = z.object({
          includeMetadata: z.boolean().optional().default(false),
        });

        const params = paramsSchema.parse(request.params);
        const query = querySchema.parse(request.query);

        const { sigmahqClient } = await import('./github-client.js');
        const rules = await sigmahqClient.getRulesForCategory(
          params.path,
          query.includeMetadata
        );

        return reply.send({ rules });
      } catch (error) {
        console.error('[Sigma Category Rules API] Error:', error);
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to fetch category rules',
        });
      }
    }
  );

  /**
   * GET /api/v1/sigma/search
   * Search rules by query
   */
  fastify.get(
    '/api/v1/sigma/search',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['q'],
          properties: {
            q: { type: 'string', minLength: 2 },
            category: { type: 'string' },
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const schema = z.object({
          q: z.string().min(2),
          category: z.string().optional(),
        });

        const query = schema.parse(request.query);

        const { sigmahqClient } = await import('./github-client.js');
        const results = await sigmahqClient.searchRules(query.q, query.category);

        return reply.send({ results });
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }

        console.error('[Sigma Search API] Error:', error);
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Search failed',
        });
      }
    }
  );

  /**
   * GET /api/v1/sigma/categories
   * Get available SigmaHQ categories (flat list - legacy)
   */
  fastify.get(
    '/api/v1/sigma/categories',
    async (_request: any, reply) => {
      try {
        const categories = await sigmaSyncService.getCategories();
        return reply.send({ categories });
      } catch (error) {
        console.error('[Sigma Categories API] Error:', error);
        return reply.status(500).send({
          error: error instanceof Error ? error.message : 'Failed to fetch categories',
        });
      }
    }
  );

  /**
   * GET /api/v1/sigma/sync/status
   * Get sync status for an organization
   */
  fastify.get(
    '/api/v1/sigma/sync/status',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['organizationId'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request: any, reply) => {
      const schema = z.object({
        organizationId: z.string().guid(),
      });

      const query = schema.parse(request.query);

      // Verify user is member of organization
      const isMember = await checkOrganizationMembership(
        request.user.id,
        query.organizationId
      );

      if (!isMember) {
        return reply.code(403).send({
          error: 'User is not a member of this organization',
        });
      }

      const status = await sigmaSyncService.getSyncStatus(query.organizationId);
      return reply.send(status);
    }
  );

  /**
   * GET /api/v1/sigma/mitre/techniques/:technique
   * Search rules by MITRE technique
   */
  fastify.get(
    '/api/v1/sigma/mitre/techniques/:technique',
    {
      schema: {
        params: {
          type: 'object',
          required: ['technique'],
          properties: {
            technique: { type: 'string' },
          },
        },
        querystring: {
          type: 'object',
          required: ['organizationId'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request: any, reply) => {
      const paramsSchema = z.object({
        technique: z.string(),
      });

      const querySchema = z.object({
        organizationId: z.string().guid(),
      });

      const params = paramsSchema.parse(request.params);
      const query = querySchema.parse(request.query);

      // Verify user is member of organization
      const isMember = await checkOrganizationMembership(
        request.user.id,
        query.organizationId
      );

      if (!isMember) {
        return reply.code(403).send({
          error: 'User is not a member of this organization',
        });
      }

      const rules = await sigmaSyncService.searchByMITRETechnique(
        query.organizationId,
        params.technique.toUpperCase()
      );

      // Transform to camelCase
      const transformedRules = rules.map((rule) => ({
        id: rule.id,
        organizationId: rule.organization_id,
        projectId: rule.project_id,
        sigmaId: rule.sigma_id,
        title: rule.title,
        description: rule.description,
        author: rule.author,
        date: rule.date,
        level: rule.level,
        status: rule.status,
        logsource: rule.logsource,
        detection: rule.detection,
        alertRuleId: rule.alert_rule_id,
        conversionStatus: rule.conversion_status,
        conversionNotes: rule.conversion_notes,
        tags: rule.tags,
        mitreTactics: rule.mitre_tactics,
        mitreTechniques: rule.mitre_techniques,
        sigmahqPath: rule.sigmahq_path,
        sigmahqCommit: rule.sigmahq_commit,
        lastSyncedAt: rule.last_synced_at,
        createdAt: rule.created_at,
        updatedAt: rule.updated_at,
      }));

      return reply.send({ rules: transformedRules });
    }
  );

  /**
   * GET /api/v1/sigma/mitre/tactics/:tactic
   * Search rules by MITRE tactic
   */
  fastify.get(
    '/api/v1/sigma/mitre/tactics/:tactic',
    {
      schema: {
        params: {
          type: 'object',
          required: ['tactic'],
          properties: {
            tactic: { type: 'string' },
          },
        },
        querystring: {
          type: 'object',
          required: ['organizationId'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (request: any, reply) => {
      const paramsSchema = z.object({
        tactic: z.string(),
      });

      const querySchema = z.object({
        organizationId: z.string().guid(),
      });

      const params = paramsSchema.parse(request.params);
      const query = querySchema.parse(request.query);

      // Verify user is member of organization
      const isMember = await checkOrganizationMembership(
        request.user.id,
        query.organizationId
      );

      if (!isMember) {
        return reply.code(403).send({
          error: 'User is not a member of this organization',
        });
      }

      const rules = await sigmaSyncService.searchByMITRETactic(
        query.organizationId,
        params.tactic.toLowerCase()
      );

      // Transform to camelCase
      const transformedRules = rules.map((rule) => ({
        id: rule.id,
        organizationId: rule.organization_id,
        projectId: rule.project_id,
        sigmaId: rule.sigma_id,
        title: rule.title,
        description: rule.description,
        author: rule.author,
        date: rule.date,
        level: rule.level,
        status: rule.status,
        logsource: rule.logsource,
        detection: rule.detection,
        alertRuleId: rule.alert_rule_id,
        conversionStatus: rule.conversion_status,
        conversionNotes: rule.conversion_notes,
        tags: rule.tags,
        mitreTactics: rule.mitre_tactics,
        mitreTechniques: rule.mitre_techniques,
        sigmahqPath: rule.sigmahq_path,
        sigmahqCommit: rule.sigmahq_commit,
        lastSyncedAt: rule.last_synced_at,
        createdAt: rule.created_at,
        updatedAt: rule.updated_at,
      }));

      return reply.send({ rules: transformedRules });
    }
  );

  /**
   * GET /api/v1/sigma/mitre/tactics
   * Get all MITRE tactics
   */
  fastify.get(
    '/api/v1/sigma/mitre/tactics',
    async (_request: any, reply) => {
      const tactics = MITREMapper.getAllTactics();
      return reply.send({ tactics });
    }
  );

  // Rule management endpoints (exceptions, bulk, detail, preview)
  await fastify.register(sigmaRuleRoutes);
  await fastify.register(ruleSourceRoutes);
  await fastify.register(ruleTestingRoutes);
  await fastify.register(logsourceRoutes);
  await fastify.register(overrideRoutes);
}
