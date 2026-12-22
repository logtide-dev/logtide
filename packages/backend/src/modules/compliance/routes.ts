/** Compliance tags: members read, owners and admins decide. */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { COMPLIANCE_FRAMEWORKS, type ComplianceFrameworkId } from '@logtide/shared';
import { authenticate } from '../auth/middleware.js';
import { OrganizationsService } from '../organizations/service.js';
import { projectsService } from '../projects/service.js';
import { auditLogService } from '../audit-log/service.js';
import { resolveWindow, windowFields, windowIsValid, WINDOW_ERROR } from '../siem/time-window.js';
import {
  ComplianceError,
  decideTags,
  getComplianceReport,
  reportCsv,
  type ReportQuery,
} from './service.js';

const organizationsService = new OrganizationsService();

const frameworkParams = z.object({
  framework: z.enum(COMPLIANCE_FRAMEWORKS.map((f) => f.id) as [ComplianceFrameworkId, ...ComplianceFrameworkId[]]),
});

const reportQuery = z
  .object({
    organizationId: z.string().guid(),
    projectId: z.string().guid().optional(),
    ...windowFields,
  })
  .refine(windowIsValid, WINDOW_ERROR);

const tagsBody = z.object({
  organizationId: z.string().guid(),
  tags: z
    .array(
      z.object({
        ruleId: z.string().guid(),
        control: z.string().min(1).max(40),
        status: z.enum(['confirmed', 'dismissed']),
      })
    )
    .min(1)
    .max(2000),
});

const ADMIN_ERROR = 'Only organization owners and admins can change compliance tags';

async function authorize(request: FastifyRequest, reply: FastifyReply, organizationId: string, admin = false) {
  const userId = (request as any).user.id as string;
  const organizations = await organizationsService.getUserOrganizations(userId);
  if (!organizations.some((org) => org.id === organizationId)) {
    reply.code(403).send({ error: 'You are not a member of this organization' });
    return null;
  }
  if (admin && !(await organizationsService.isOwnerOrAdmin(organizationId, userId))) {
    reply.code(403).send({ error: ADMIN_ERROR });
    return null;
  }
  return userId;
}

/** Turn validation and lookup failures into their status codes. */
function handled(handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      return await handler(request, reply);
    } catch (error) {
      if (error instanceof z.ZodError) return reply.code(400).send({ error: 'Validation error', details: error.issues });
      if (error instanceof ComplianceError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  };
}

const limited = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

export async function complianceRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', authenticate);

  const readQuery = async (request: FastifyRequest, reply: FastifyReply): Promise<ReportQuery | null> => {
    const { framework } = frameworkParams.parse(request.params);
    const query = reportQuery.parse(request.query);
    if (!(await authorize(request, reply, query.organizationId))) return null;
    if (query.projectId && !(await projectsService.projectBelongsToOrg(query.projectId, query.organizationId))) {
      reply.code(404).send({ error: 'Project not found' });
      return null;
    }
    // Evidence over a month when nothing is asked.
    const window = resolveWindow({ ...query, timeRange: query.timeRange ?? '30d' });
    return { organizationId: query.organizationId, projectId: query.projectId, framework, ...window };
  };

  fastify.get('/api/v1/compliance/:framework', limited, handled(async (request, reply) => {
    const query = await readQuery(request, reply);
    if (!query) return reply;
    return getComplianceReport(query);
  }));

  fastify.get('/api/v1/compliance/:framework/export', limited, handled(async (request, reply) => {
    const query = await readQuery(request, reply);
    if (!query) return reply;
    const csv = reportCsv(await getComplianceReport(query));
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="logtide-${query.framework}.csv"`);
    return reply.send(csv);
  }));

  fastify.put('/api/v1/compliance/:framework/tags', limited, handled(async (request, reply) => {
    const { framework } = frameworkParams.parse(request.params);
    const body = tagsBody.parse(request.body);
    const userId = await authorize(request, reply, body.organizationId, true);
    if (!userId) return reply;
    await decideTags(body.organizationId, framework, body.tags, userId);
    await auditLogService.record({
      action: 'compliance.tags_changed',
      target: { type: 'compliance_framework', id: framework },
      organizationId: body.organizationId,
      metadata: {
        confirmed: body.tags.filter((t) => t.status === 'confirmed').length,
        dismissed: body.tags.filter((t) => t.status === 'dismissed').length,
        tags: body.tags.slice(0, 100),
      },
    });
    return reply.code(204).send();
  }));
}
