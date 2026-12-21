import type { FastifyInstance } from 'fastify';
import { authenticate } from '../auth/middleware.js';
import { assertProjectsCapability } from '../auth/verify-project-access.js';
import { resolveScopeProjects } from '../traces/list-params.js';
import { webVitalsService } from './service.js';

const MAX_RANGE_MS = 31 * 24 * 60 * 60 * 1000;

export async function webVitalsRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', authenticate);

  // GET /api/v1/web-vitals/summary - p75 per metric and per route (session auth only)
  fastify.get('/summary', {
    schema: {
      querystring: {
        type: 'object',
        required: ['projectId', 'from', 'to'],
        properties: {
          projectId: { type: 'string' },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!request.user) {
        return reply.code(403).send({ error: 'Session authentication required' });
      }

      const { projectId, from, to } = request.query as { projectId: string; from: string; to: string };
      const fromDate = new Date(from);
      const toDate = new Date(to);

      if (fromDate.getTime() > toDate.getTime()) {
        return reply.code(400).send({ error: 'from must be before to' });
      }
      if (toDate.getTime() - fromDate.getTime() > MAX_RANGE_MS) {
        return reply.code(400).send({ error: 'Range must be 31 days or less' });
      }

      // One id or a comma list; every id is access checked in one query (403 on any denied).
      const projectIds = await resolveScopeProjects(request, reply, projectId);
      if (!projectIds) return;
      // The switch is per organization: checked once for each distinct one.
      await assertProjectsCapability(projectIds, 'web_vitals.enabled');

      return webVitalsService.getSummary({ projectId: projectIds, from: fromDate, to: toDate });
    },
  });
}
