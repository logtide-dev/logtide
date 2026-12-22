/** ATT&CK coverage. Registered inside siemRoutes, which authenticates every request. */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ATTACK_PLATFORMS } from '@logtide/shared';
import { db } from '../../database/index.js';
import { OrganizationsService } from '../organizations/service.js';
import { projectsService } from '../projects/service.js';
import { getCoverage, type CoverageQuery } from './attack/coverage-service.js';
import { navigatorLayer } from './attack/coverage.js';
import { resolveWindow, windowFields, windowIsValid, WINDOW_ERROR } from './time-window.js';

const organizationsService = new OrganizationsService();

const coverageQuery = z
  .object({
    organizationId: z.string().guid(),
    projectId: z.string().guid().optional(),
    platforms: z.preprocess(
      (v) => (typeof v === 'string' ? v.split(',').filter(Boolean) : v),
      z.array(z.enum(ATTACK_PLATFORMS as [string, ...string[]])).max(50).optional()
    ),
    includePreAttack: z.enum(['true', 'false']).optional(),
    ...windowFields,
  })
  .refine(windowIsValid, WINDOW_ERROR);

/** The query of a member of the organization, or null once a reply was sent. */
async function authorize(request: FastifyRequest, reply: FastifyReply): Promise<CoverageQuery | null> {
  const parsed = coverageQuery.safeParse(request.query);
  if (!parsed.success) {
    reply.code(400).send({ error: 'Validation error', details: parsed.error.issues });
    return null;
  }
  const { organizationId, projectId, platforms, includePreAttack } = parsed.data;
  const userId = (request as any).user.id as string;
  const organizations = await organizationsService.getUserOrganizations(userId);
  if (!organizations.some((org) => org.id === organizationId)) {
    reply.code(403).send({ error: 'You are not a member of this organization' });
    return null;
  }
  if (projectId && !(await projectsService.projectBelongsToOrg(projectId, organizationId))) {
    reply.code(404).send({ error: 'Project not found' });
    return null;
  }
  return {
    organizationId,
    projectId,
    platforms,
    includePreAttack: includePreAttack === 'true',
    ...resolveWindow(parsed.data),
  };
}

const limited = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

export async function coverageRoutes(fastify: FastifyInstance) {
  fastify.get('/api/v1/siem/coverage', limited, async (request, reply) => {
    const query = await authorize(request, reply);
    if (!query) return reply;
    return getCoverage(query);
  });

  fastify.get('/api/v1/siem/coverage/navigator', limited, async (request, reply) => {
    const query = await authorize(request, reply);
    if (!query) return reply;
    const coverage = await getCoverage(query);
    const names = await db
      .selectFrom('organizations')
      .leftJoin('projects', (join) =>
        join.onRef('projects.organization_id', '=', 'organizations.id').on('projects.id', '=', query.projectId ?? null)
      )
      .select(['organizations.name as organization', 'projects.name as project'])
      .where('organizations.id', '=', query.organizationId)
      .executeTakeFirstOrThrow();
    reply.header('content-disposition', 'attachment; filename="logtide-attack-layer.json"');
    return navigatorLayer(coverage, {
      organization: names.organization,
      project: names.project ?? undefined,
      platforms: query.platforms,
    });
  });
}
