import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SEVERITIES } from '@logtide/shared';
import { deleteIncident } from './incident-actions.js';
import { detectionRoutes } from './detection-routes.js';
import { riskRoutes } from './risk/routes.js';
import { detectorRoutes } from './detectors/routes.js';
import { SiemDashboardService } from './dashboard-service.js';
import { enrichmentService } from './enrichment-service.js';
import { authenticate } from '../auth/middleware.js';
import { OrganizationsService } from '../organizations/service.js';
import { db } from '../../database/index.js';
import { auditLogService } from '../audit-log/service.js';
import { registerIncidentRoutes } from '../incidents/routes.js';
import { coverageRoutes } from './coverage-routes.js';
import { viewerZoneSchema } from '../../utils/time-zone-param.js';
import { windowFields, windowIsValid, WINDOW_ERROR } from './time-window.js';

const dashboardService = new SiemDashboardService(db);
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

/**
 * SIEM API Routes
 */
export async function siemRoutes(fastify: FastifyInstance) {
  // All routes require authentication
  fastify.addHook('onRequest', authenticate);

  await fastify.register(detectionRoutes);
  await fastify.register(coverageRoutes);
  await fastify.register(riskRoutes);
  await fastify.register(detectorRoutes);

  // Incident list, detail, create, update, bulk, comments and history are served by
  // the incidents module: this base is an alias of /api/v1/incidents that
  // keeps the legacy default order (created_at desc).
  registerIncidentRoutes(fastify, { basePath: '/api/v1/siem/incidents', defaultSort: 'created_at' });

  // ==========================================================================
  // DASHBOARD STATISTICS
  // ==========================================================================

  /**
   * GET /api/v1/siem/dashboard
   * Get all SIEM dashboard statistics (top threats, timeline, etc.)
   */
  fastify.get(
    '/api/v1/siem/dashboard',
    {
      config: {
        rateLimit: {
          max: 120,
          timeWindow: '1 minute',
        },
      },
    },
    async (request: any, reply) => {
      try {
        const schema = z
          .object({
            organizationId: z.string().guid(),
            projectId: z.string().guid().optional(),
            ...windowFields,
            severity: z.preprocess(
              (v) => (typeof v === 'string' ? [v] : v),
              z.array(z.enum(SEVERITIES)).max(SEVERITIES.length).optional()
            ),
            timezone: viewerZoneSchema.optional(),
          })
          .refine(windowIsValid, WINDOW_ERROR)
          .refine((q) => q.timeRange || q.from, 'Give "timeRange", or "from" and "to"');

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

        const stats = await dashboardService.getDashboardStats({
          organizationId: query.organizationId,
          projectId: query.projectId ?? null,
          timeRange: query.timeRange ?? '24h',
          from: query.from,
          to: query.to,
          severity: query.severity,
          timeZone: query.timezone,
        });

        return reply.send(stats);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error getting dashboard stats:', error);
        return reply.status(500).send({
          error: 'Failed to get dashboard statistics',
          details: error.message,
        });
      }
    }
  );

  // ==========================================================================
  // INCIDENTS
  // ==========================================================================

  /**
   * DELETE /api/v1/siem/incidents/:id
   * Delete an incident
   */
  fastify.delete(
    '/api/v1/siem/incidents/:id',
    {
      config: {
        rateLimit: {
          max: 20,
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

        await deleteIncident(query.organizationId, params.id, { userId: request.user.id });

        await auditLogService.record({
          action: 'incident.deleted',
          target: { type: 'incident', id: params.id },
          organizationId: query.organizationId,
        });

        return reply.status(204).send();
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error deleting incident:', error);
        return reply.status(500).send({
          error: 'Failed to delete incident',
          details: error.message,
        });
      }
    }
  );

  // ==========================================================================
  // ENRICHMENT (Optional Features)
  // ==========================================================================

  /**
   * POST /api/v1/siem/enrichment/ip-reputation
   * Check IP reputation (AbuseIPDB)
   */
  fastify.post(
    '/api/v1/siem/enrichment/ip-reputation',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
        },
      },
      schema: {
        body: {
          type: 'object',
          required: ['ip'],
          properties: {
            ip: { type: 'string' },
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const schema = z.object({
          ip: z.union([z.ipv4(), z.ipv6()]),
        });

        const body = schema.parse(request.body);

        const reputation = await enrichmentService.checkIpReputation(body.ip);

        if (!reputation) {
          return reply.status(503).send({
            error: 'IP reputation service unavailable or not configured',
          });
        }

        return reply.send(reputation);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error checking IP reputation:', error);
        return reply.status(500).send({
          error: 'Failed to check IP reputation',
          details: error.message,
        });
      }
    }
  );

  /**
   * POST /api/v1/siem/enrichment/geoip
   * Get GeoIP data (MaxMind)
   */
  fastify.post(
    '/api/v1/siem/enrichment/geoip',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
        },
      },
      schema: {
        body: {
          type: 'object',
          required: ['ip'],
          properties: {
            ip: { type: 'string' },
          },
        },
      },
    },
    async (request: any, reply) => {
      try {
        const schema = z.object({
          ip: z.union([z.ipv4(), z.ipv6()]),
        });

        const body = schema.parse(request.body);

        const geoData = await enrichmentService.getGeoIpData(body.ip);

        if (!geoData) {
          return reply.status(503).send({
            error: 'GeoIP service unavailable or not configured',
          });
        }

        return reply.send(geoData);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({
            error: 'Validation error',
            details: error.issues,
          });
        }
        console.error('Error getting GeoIP data:', error);
        return reply.status(500).send({
          error: 'Failed to get GeoIP data',
          details: error.message,
        });
      }
    }
  );

  /**
   * GET /api/v1/siem/enrichment/status
   * Check enrichment services configuration status
   */
  fastify.get('/api/v1/siem/enrichment/status', async (_request, reply) => {
    const status = enrichmentService.getStatus();
    return reply.send(status);
  });
}
