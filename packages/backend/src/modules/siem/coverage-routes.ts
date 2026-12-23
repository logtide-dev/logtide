/** ATT&CK coverage. Registered inside siemRoutes, which authenticates every request. */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ATTACK_PLATFORMS } from '@logtide/shared';
import { db } from '../../database/index.js';
import { OrganizationsService } from '../organizations/service.js';
import { projectsService } from '../projects/service.js';
import { auditLogService } from '../audit-log/service.js';
import { getCoverage, type CoverageQuery } from './attack/coverage-service.js';
import { sigmahqRulesFor } from './attack/sigmahq-rules.js';
import { platformsInScope, setAttackScope } from './attack/scope.js';
import { navigatorLayer } from './attack/coverage.js';
import { resolveWindow, windowFields, windowIsValid, WINDOW_ERROR } from './time-window.js';

const organizationsService = new OrganizationsService();

const coverageQuery = z
  .object({
    organizationId: z.string().guid(),
    projectId: z.string().guid().optional(),
    ...windowFields,
  })
  .refine(windowIsValid, WINDOW_ERROR);

const scopeBody = z.object({
  organizationId: z.string().guid(),
  excludedPlatforms: z.array(z.enum(ATTACK_PLATFORMS as [string, ...string[]])).max(50),
  includePreAttack: z.boolean(),
});

const sigmahqQuery = z.object({
  organizationId: z.string().guid(),
  technique: z.string().regex(/^T\d{4}(\.\d{3})?$/i),
});

/** The query of a member of the organization, or null once a reply was sent. */
async function authorize(request: FastifyRequest, reply: FastifyReply): Promise<CoverageQuery | null> {
  const parsed = coverageQuery.safeParse(request.query);
  if (!parsed.success) {
    reply.code(400).send({ error: 'Validation error', details: parsed.error.issues });
    return null;
  }
  const { organizationId, projectId } = parsed.data;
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
  return { organizationId, projectId, ...resolveWindow(parsed.data) };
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
    const organization = await db
      .selectFrom('organizations')
      .select('name')
      .where('id', '=', query.organizationId)
      .executeTakeFirstOrThrow();
    const project = query.projectId
      ? await db
          .selectFrom('projects')
          .select('name')
          .where('id', '=', query.projectId)
          .where('organization_id', '=', query.organizationId)
          .executeTakeFirst()
      : undefined;
    reply.header('content-disposition', 'attachment; filename="logtide-attack-layer.json"');
    return navigatorLayer(coverage, {
      organization: organization.name,
      project: project?.name,
      platforms: platformsInScope(coverage.scope),
      from: coverage.from,
      to: coverage.to,
    });
  });

  // What SigmaHQ has for a technique. Importing goes through POST /api/v1/sigma/sync.
  fastify.get('/api/v1/siem/coverage/sigmahq', limited, async (request, reply) => {
    const parsed = sigmahqQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'Validation error', details: parsed.error.issues });
    const { organizationId, technique } = parsed.data;
    const userId = (request as any).user.id as string;
    if ((await organizationsService.getMemberRole(organizationId, userId)) === null) {
      return reply.code(403).send({ error: 'You are not a member of this organization' });
    }
    const found = await sigmahqRulesFor(organizationId, technique);
    return found ?? reply.code(503).send({ error: 'The SigmaHQ catalog could not be loaded, try again later' });
  });

  fastify.put('/api/v1/siem/coverage/scope', limited, async (request, reply) => {
    const parsed = scopeBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Validation error', details: parsed.error.issues });
    const { organizationId, ...scope } = parsed.data;
    const userId = (request as any).user.id as string;
    if (!(await organizationsService.isOwnerOrAdmin(organizationId, userId))) {
      return reply.code(403).send({ error: 'Only organization owners and admins can change the coverage scope' });
    }
    await setAttackScope(organizationId, scope);
    await auditLogService.record({
      action: 'coverage.scope_changed',
      target: { type: 'organization', id: organizationId },
      organizationId,
      metadata: scope,
    });
    return reply.code(204).send();
  });
}
