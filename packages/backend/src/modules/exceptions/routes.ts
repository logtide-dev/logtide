/**
 * Exception API Routes
 *
 * Provides endpoints for:
 * - Getting exception details by log ID
 * - Listing and managing error groups
 * - Updating error group status
 * - Getting error group trends and logs
 */

import { timeZoneSchema } from '../../utils/time-zone-param.js';
import { planDays } from '../../utils/day-plan.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ERROR_GROUP_STATUSES,
  ERROR_GROUP_SORTS,
  EXCEPTION_LANGUAGES,
} from '@logtide/shared';
import { ExceptionService } from './service.js';
import { db } from '../../database/index.js';
import { authenticate, checkOrganizationMembership } from './route-helpers.js';
import { triageRoutes } from './triage-routes.js';
import { errorIssueRoutes } from '../integrations/issue-routes.js';
import { IssueBusyError } from '../integrations/issue-rows.js';
import { assertCapabilityForOrg } from '../../capabilities/index.js';
import { CapabilityError } from '../../capabilities/errors.js';

const exceptionService = new ExceptionService(db);

/**
 * Exception API Routes
 */
export async function exceptionsRoutes(fastify: FastifyInstance) {
  // All routes require authentication
  fastify.addHook('onRequest', authenticate);

  // ==========================================================================
  // EXCEPTION DETAILS
  // ==========================================================================

  /**
   * GET /api/v1/exceptions/by-log/:logId
   * Get exception details by log ID (includes stack frames)
   */
  fastify.get(
    '/api/v1/exceptions/by-log/:logId',
    {
      config: {
        rateLimit: {
          max: 60,
          timeWindow: '1 minute',
        },
      },
      schema: {
        params: {
          type: 'object',
          required: ['logId'],
          properties: {
            logId: { type: 'string', format: 'uuid' },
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
      try {
        const paramsSchema = z.object({
          logId: z.string().guid(),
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
          return reply.status(403).send({
            error: 'You are not a member of this organization',
          });
        }

        await assertCapabilityForOrg(query.organizationId, 'errors.enabled');

        const exception = await exceptionService.getExceptionByLogId(params.logId, query.organizationId);

        if (!exception) {
          return reply.status(404).send({
            error: 'No exception found for this log',
          });
        }

        return reply.send(exception);
      } catch (error: any) {
        if (error instanceof CapabilityError) throw error;
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error getting exception by log:', error);
        return reply.status(500).send({
          error: 'Failed to get exception',
          details: error.message,
        });
      }
    }
  );

  /**
   * GET /api/v1/exceptions/:id
   * Get exception details by exception ID (includes stack frames)
   */
  fastify.get(
    '/api/v1/exceptions/:id',
    {
      config: {
        rateLimit: {
          max: 60,
          timeWindow: '1 minute',
        },
      },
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
      },
    },
    async (request: any, reply) => {
      try {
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
          return reply.status(403).send({
            error: 'You are not a member of this organization',
          });
        }

        await assertCapabilityForOrg(query.organizationId, 'errors.enabled');

        const exception = await exceptionService.getExceptionById(params.id, query.organizationId);

        if (!exception) {
          return reply.status(404).send({
            error: 'Exception not found',
          });
        }

        return reply.send(exception);
      } catch (error: any) {
        if (error instanceof CapabilityError) throw error;
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error getting exception:', error);
        return reply.status(500).send({
          error: 'Failed to get exception',
          details: error.message,
        });
      }
    }
  );

  // ==========================================================================
  // ERROR GROUPS
  // ==========================================================================

  /**
   * GET /api/v1/error-groups
   * List error groups with filters
   */
  fastify.get(
    '/api/v1/error-groups',
    {
      config: {
        rateLimit: {
          max: 60,
          timeWindow: '1 minute',
        },
      },
      schema: {
        querystring: {
          type: 'object',
          required: ['organizationId'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
            // One uuid or a comma separated list (validated below)
            projectId: { type: 'string', maxLength: 2000 },
            status: { type: 'string', enum: [...ERROR_GROUP_STATUSES] },
            language: { type: 'string', enum: [...EXCEPTION_LANGUAGES] },
            search: { type: 'string' },
            from: { type: 'string', maxLength: 64 },
            to: { type: 'string', maxLength: 64 },
            sort: { type: 'string', enum: [...ERROR_GROUP_SORTS] },
            assignedTo: { type: 'string', maxLength: 64 },
            service: { type: 'string', minLength: 1, maxLength: 200 },
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            offset: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const schema = z.object({
          organizationId: z.string().guid(),
          projectId: z
            .string()
            .transform((v) => v.split(',').map((x) => x.trim()))
            .pipe(z.array(z.string().guid()).min(1).max(50))
            .optional(),
          status: z.enum(ERROR_GROUP_STATUSES).optional(),
          language: z.enum(EXCEPTION_LANGUAGES).optional(),
          search: z.string().optional(),
          from: z.string().datetime({ offset: true }).optional(),
          to: z.string().datetime({ offset: true }).optional(),
          sort: z.enum(ERROR_GROUP_SORTS).optional(),
          assignedTo: z.union([z.literal('unassigned'), z.string().guid()]).optional(),
          service: z.string().min(1).max(200).optional(),
          limit: z.coerce.number().min(1).max(100).optional().default(20),
          offset: z.coerce.number().min(0).optional().default(0),
        });

        const query = schema.parse(request.query);

        // Verify user is member of organization
        const isMember = await checkOrganizationMembership(
          request.user.id,
          query.organizationId
        );

        if (!isMember) {
          return reply.status(403).send({
            error: 'You are not a member of this organization',
          });
        }

        await assertCapabilityForOrg(query.organizationId, 'errors.enabled');

        const result = await exceptionService.getErrorGroups({
          organizationId: query.organizationId,
          projectIds: query.projectId,
          status: query.status,
          language: query.language,
          search: query.search,
          from: query.from ? new Date(query.from) : undefined,
          to: query.to ? new Date(query.to) : undefined,
          sort: query.sort,
          assignedTo: query.assignedTo,
          service: query.service,
          limit: query.limit,
          offset: query.offset,
        });

        return reply.send(result);
      } catch (error: any) {
        if (error instanceof CapabilityError) throw error;
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error listing error groups:', error);
        return reply.status(500).send({
          error: 'Failed to list error groups',
          details: error.message,
        });
      }
    }
  );

  /**
   * GET /api/v1/error-groups/top
   * Get top error groups for dashboard widget
   */
  fastify.get(
    '/api/v1/error-groups/top',
    {
      config: {
        rateLimit: {
          max: 60,
          timeWindow: '1 minute',
        },
      },
      schema: {
        querystring: {
          type: 'object',
          required: ['organizationId'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
            projectId: { type: 'string', format: 'uuid' },
            limit: { type: 'integer', minimum: 1, maximum: 20 },
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const schema = z.object({
          organizationId: z.string().guid(),
          projectId: z.string().guid().optional(),
          limit: z.coerce.number().min(1).max(20).optional().default(5),
        });

        const query = schema.parse(request.query);

        // Verify user is member of organization
        const isMember = await checkOrganizationMembership(
          request.user.id,
          query.organizationId
        );

        if (!isMember) {
          return reply.status(403).send({
            error: 'You are not a member of this organization',
          });
        }

        await assertCapabilityForOrg(query.organizationId, 'errors.enabled');

        const groups = await exceptionService.getTopErrorGroups({
          organizationId: query.organizationId,
          projectId: query.projectId,
          limit: query.limit,
        });

        return reply.send({ groups });
      } catch (error: any) {
        if (error instanceof CapabilityError) throw error;
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error getting top error groups:', error);
        return reply.status(500).send({
          error: 'Failed to get top error groups',
          details: error.message,
        });
      }
    }
  );

  /**
   * GET /api/v1/error-groups/:id
   * Get error group by ID
   */
  fastify.get(
    '/api/v1/error-groups/:id',
    {
      config: {
        rateLimit: {
          max: 60,
          timeWindow: '1 minute',
        },
      },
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
      },
    },
    async (request: any, reply) => {
      try {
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
          return reply.status(403).send({
            error: 'You are not a member of this organization',
          });
        }

        await assertCapabilityForOrg(query.organizationId, 'errors.enabled');

        const group = await exceptionService.getErrorGroupById(params.id);

        if (!group) {
          return reply.status(404).send({
            error: 'Error group not found',
          });
        }

        // Verify group belongs to organization
        if (group.organizationId !== query.organizationId) {
          return reply.status(403).send({
            error: 'Access denied',
          });
        }

        return reply.send(group);
      } catch (error: any) {
        if (error instanceof CapabilityError) throw error;
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error getting error group:', error);
        return reply.status(500).send({
          error: 'Failed to get error group',
          details: error.message,
        });
      }
    }
  );

  /**
   * PATCH /api/v1/error-groups/:id/status
   * Update error group status (resolve, ignore, reopen)
   */
  fastify.patch(
    '/api/v1/error-groups/:id/status',
    {
      config: {
        rateLimit: {
          max: 30,
          timeWindow: '1 minute',
        },
      },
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
          required: ['organizationId', 'status'],
          properties: {
            organizationId: { type: 'string', format: 'uuid' },
            status: { type: 'string', enum: [...ERROR_GROUP_STATUSES] },
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const paramsSchema = z.object({
          id: z.string().guid(),
        });

        const bodySchema = z.object({
          organizationId: z.string().guid(),
          status: z.enum(ERROR_GROUP_STATUSES),
        });

        const params = paramsSchema.parse(request.params);
        const body = bodySchema.parse(request.body);

        // Verify user is member of organization
        const isMember = await checkOrganizationMembership(
          request.user.id,
          body.organizationId
        );

        if (!isMember) {
          return reply.status(403).send({
            error: 'You are not a member of this organization',
          });
        }

        await assertCapabilityForOrg(body.organizationId, 'errors.enabled');

        // Check group exists and belongs to org
        const existingGroup = await exceptionService.getErrorGroupById(params.id);
        if (!existingGroup) {
          return reply.status(404).send({
            error: 'Error group not found',
          });
        }
        if (existingGroup.organizationId !== body.organizationId) {
          return reply.status(403).send({
            error: 'Access denied',
          });
        }

        const group = await exceptionService.updateErrorGroupStatus(
          params.id,
          body.organizationId,
          body.status,
          request.user.id
        );

        // The row can disappear between the existence check and the update under
        // concurrency; don't return 200 with a null body.
        if (!group) {
          return reply.status(404).send({ error: 'Error group not found' });
        }

        return reply.send(group);
      } catch (error: any) {
        if (error instanceof CapabilityError) throw error;
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error updating error group status:', error);
        return reply.status(500).send({
          error: 'Failed to update error group status',
          details: error.message,
        });
      }
    }
  );

  /**
   * GET /api/v1/error-groups/:id/duplicates
   * Other groups with the same exception type and message (merge candidates).
   */
  fastify.get(
    '/api/v1/error-groups/:id/duplicates',
    async (request: any, reply) => {
      try {
        const { id } = z.object({ id: z.string().guid() }).parse(request.params);
        const { organizationId } = z
          .object({ organizationId: z.string().guid() })
          .parse(request.query);

        const isMember = await checkOrganizationMembership(request.user.id, organizationId);
        if (!isMember) {
          return reply.status(403).send({ error: 'You are not a member of this organization' });
        }
        await assertCapabilityForOrg(organizationId, 'errors.enabled');

        const group = await exceptionService.getErrorGroupById(id);
        if (!group || group.organizationId !== organizationId) {
          return reply.status(404).send({ error: 'Error group not found' });
        }

        const duplicates = await exceptionService.findDuplicateErrorGroups(id, organizationId);
        return reply.send({ duplicates });
      } catch (error: any) {
        if (error instanceof CapabilityError) throw error;
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: 'Validation error', details: error.issues });
        }
        console.error('Error finding duplicate error groups:', error);
        return reply.status(500).send({ error: 'Failed to find duplicate error groups' });
      }
    }
  );

  /**
   * POST /api/v1/error-groups/:id/merge
   * Merge the given source groups into this group.
   */
  fastify.post(
    '/api/v1/error-groups/:id/merge',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (request: any, reply) => {
      try {
        const { id } = z.object({ id: z.string().guid() }).parse(request.params);
        const body = z
          .object({
            organizationId: z.string().guid(),
            sourceIds: z.array(z.string().guid()).min(1).max(100),
          })
          .parse(request.body);

        const isMember = await checkOrganizationMembership(request.user.id, body.organizationId);
        if (!isMember) {
          return reply.status(403).send({ error: 'You are not a member of this organization' });
        }
        await assertCapabilityForOrg(body.organizationId, 'errors.enabled');

        const group = await exceptionService.getErrorGroupById(id);
        if (!group || group.organizationId !== body.organizationId) {
          return reply.status(404).send({ error: 'Error group not found' });
        }

        const merged = await exceptionService.mergeErrorGroups(id, body.sourceIds, body.organizationId);
        if (!merged) {
          return reply.status(404).send({ error: 'Error group not found' });
        }
        return reply.send(merged);
      } catch (error: any) {
        if (error instanceof CapabilityError) throw error;
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: 'Validation error', details: error.issues });
        }
        if (error instanceof IssueBusyError) return reply.status(409).send({ error: error.message });
        console.error('Error merging error groups:', error);
        return reply.status(500).send({ error: 'Failed to merge error groups' });
      }
    }
  );

  /**
   * GET /api/v1/error-groups/:id/trend
   * Get error group occurrence trend (time-series)
   */
  fastify.get(
    '/api/v1/error-groups/:id/trend',
    {
      config: {
        rateLimit: {
          max: 60,
          timeWindow: '1 minute',
        },
      },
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
            interval: { type: 'string', enum: ['1h', '1d'] },
            days: { type: 'integer', minimum: 1, maximum: 30 },
            timezone: { type: 'string', maxLength: 64 },
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const paramsSchema = z.object({
          id: z.string().guid(),
        });

        const querySchema = z.object({
          organizationId: z.string().guid(),
          interval: z.enum(['1h', '1d']).optional().default('1d'),
          days: z.coerce.number().min(1).max(30).optional().default(7),
          timezone: timeZoneSchema.optional(),
        });

        const params = paramsSchema.parse(request.params);
        const query = querySchema.parse(request.query);

        // Verify user is member of organization
        const isMember = await checkOrganizationMembership(
          request.user.id,
          query.organizationId
        );

        if (!isMember) {
          return reply.status(403).send({
            error: 'You are not a member of this organization',
          });
        }

        await assertCapabilityForOrg(query.organizationId, 'errors.enabled');

        // Verify group exists and belongs to org
        const group = await exceptionService.getErrorGroupById(params.id);
        if (!group) {
          return reply.status(404).send({
            error: 'Error group not found',
          });
        }
        if (group.organizationId !== query.organizationId) {
          return reply.status(403).send({
            error: 'Access denied',
          });
        }

        const trend = await exceptionService.getErrorGroupTrend(
          params.id,
          query.interval,
          query.days,
          query.timezone
        );

        // The zone whose days the points are, for daily ones.
        const dayZone = query.interval === '1d'
          ? (planDays(new Date(Date.now() - query.days * 86_400_000), new Date(), query.timezone, 'events')?.zone ?? 'UTC')
          : undefined;
        return reply.send({ trend, ...(dayZone ? { dayZone } : {}) });
      } catch (error: any) {
        if (error instanceof CapabilityError) throw error;
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error getting error group trend:', error);
        return reply.status(500).send({
          error: 'Failed to get error group trend',
          details: error.message,
        });
      }
    }
  );

  /**
   * GET /api/v1/error-groups/:id/logs
   * Get logs associated with an error group
   */
  fastify.get(
    '/api/v1/error-groups/:id/logs',
    {
      config: {
        rateLimit: {
          max: 60,
          timeWindow: '1 minute',
        },
      },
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
            limit: { type: 'integer', minimum: 1, maximum: 100 },
            offset: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const paramsSchema = z.object({
          id: z.string().guid(),
        });

        const querySchema = z.object({
          organizationId: z.string().guid(),
          limit: z.coerce.number().min(1).max(100).optional().default(10),
          offset: z.coerce.number().min(0).optional().default(0),
        });

        const params = paramsSchema.parse(request.params);
        const query = querySchema.parse(request.query);

        // Verify user is member of organization
        const isMember = await checkOrganizationMembership(
          request.user.id,
          query.organizationId
        );

        if (!isMember) {
          return reply.status(403).send({
            error: 'You are not a member of this organization',
          });
        }

        await assertCapabilityForOrg(query.organizationId, 'errors.enabled');

        // Verify group exists and belongs to org
        const group = await exceptionService.getErrorGroupById(params.id);
        if (!group) {
          return reply.status(404).send({
            error: 'Error group not found',
          });
        }
        if (group.organizationId !== query.organizationId) {
          return reply.status(403).send({
            error: 'Access denied',
          });
        }

        const result = await exceptionService.getLogsForErrorGroup({
          groupId: params.id,
          fingerprint: group.fingerprint,
          organizationId: group.organizationId,
          projectId: group.projectId,
          firstSeen: new Date(group.firstSeen),
          lastSeen: new Date(group.lastSeen),
          occurrenceCount: group.occurrenceCount,
          limit: query.limit,
          offset: query.offset,
        });

        return reply.send(result);
      } catch (error: any) {
        if (error instanceof CapabilityError) throw error;
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error getting error group logs:', error);
        return reply.status(500).send({
          error: 'Failed to get error group logs',
          details: error.message,
        });
      }
    }
  );

  // Triage routes (PATCH, bulk, trends, events, by-trace) live in their own
  // encapsulated plugin; it inherits the auth hook added above.
  await fastify.register(triageRoutes);
  await fastify.register(errorIssueRoutes);
}
