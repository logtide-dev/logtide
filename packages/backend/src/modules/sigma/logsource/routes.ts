/**
 * Logsource mappings, field aliases and "can it match". Members can read;
 * changing anything, and looking at what a change would do, is for owners and
 * admins.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { SIGMA_READINESS_STATES, type SigmaReadinessState } from '@logtide/shared';
import { OrganizationsService } from '../../organizations/service.js';
import { auditLogService } from '../../audit-log/service.js';
import {
  MappingError,
  createMappings,
  deleteAlias,
  deleteMapping,
  listAliases,
  listMappings,
  setAlias,
  shortenMappingQuiet,
} from './mapping-service.js';
import { listBuiltInAliases } from './aliases.js';
import { previewMappingImpact } from './impact.js';
import { listSuggestions } from './suggestion-service.js';
import { readinessByRule } from './readiness.js';
import { requestReadiness } from './readiness-queue.js';
import { askForFreshFacts } from './service-facts.js';

const organizationsService = new OrganizationsService();

const orgQuery = z.object({ organizationId: z.string().guid(), projectId: z.string().guid().optional() });
const idParams = z.object({ id: z.string().guid() });

const name = z.string().trim().min(1).max(200);
const sigmaName = z.string().trim().toLowerCase().regex(/^[a-z0-9_.-]{1,64}$/, 'Use letters, numbers, "_", "-" or "."');
const target = z
  .object({ product: sigmaName.optional(), category: sigmaName.optional(), service: sigmaName.optional() })
  .strict()
  .refine((t) => t.product || t.category || t.service, 'A target needs a product, a category or a service');
const quietHours = z.number().int().min(0).max(24);

const previewBody = z.object({
  organizationId: z.string().guid(),
  projectId: z.string().guid().nullish(),
  servicePattern: name,
  targets: z.array(target).min(1).max(10),
});
const createBody = previewBody.extend({ quietHours: quietHours.optional() });
const quietBody = z.object({ organizationId: z.string().guid(), quietHours });
const fieldName = z.string().trim().min(1).max(200).regex(/^[^\s|]+$/, 'A field name has no spaces or "|"');
const aliasBody = z.object({
  organizationId: z.string().guid(),
  projectId: z.string().guid().nullish(),
  servicePattern: name.nullish(),
  field: fieldName,
  aliases: z.array(fieldName).max(30),
  quietHours: quietHours.optional(),
});
const deleteAliasQuery = orgQuery.extend({ quietHours: z.coerce.number().pipe(quietHours).optional() });
const readinessQuery = orgQuery.extend({
  ruleIds: z.preprocess((v) => (typeof v === 'string' ? v.split(',') : v), z.array(z.string().guid()).max(500).optional()),
});

const ADMIN_ERROR = 'Only organization owners and admins can change logsource mappings';

type Access = 'member' | 'admin';

async function authorize(request: FastifyRequest, reply: FastifyReply, organizationId: string, access: Access) {
  const userId = (request as any).user.id as string;
  const organizations = await organizationsService.getUserOrganizations(userId);
  if (!organizations.some((org) => org.id === organizationId)) {
    reply.code(403).send({ error: 'User is not a member of this organization' });
    return null;
  }
  if (access === 'admin' && !(await organizationsService.isOwnerOrAdmin(organizationId, userId))) {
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
      if (error instanceof MappingError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  };
}

const slow = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };

// One impact preview at a time per organization (in process).
const runningPreviews = new Set<string>();

/** Registered inside sigmaRoutes, which authenticates every request. */
export async function logsourceRoutes(fastify: FastifyInstance) {

  fastify.get('/api/v1/sigma/logsource/mappings', handled(async (request, reply) => {
    const query = orgQuery.parse(request.query);
    if (!(await authorize(request, reply, query.organizationId, 'member'))) return reply;
    return { mappings: await listMappings(query.organizationId, query.projectId) };
  }));

  fastify.post('/api/v1/sigma/logsource/mappings', handled(async (request, reply) => {
    const body = createBody.parse(request.body);
    const userId = await authorize(request, reply, body.organizationId, 'admin');
    if (!userId) return reply;
    const mappings = await createMappings({ ...body, userId });
    for (const mapping of mappings) {
      await auditLogService.record({
        action: 'mapping.created',
        target: { type: 'logsource_mapping', id: mapping.id },
        organizationId: body.organizationId,
        metadata: {
          servicePattern: mapping.servicePattern, projectId: mapping.projectId, product: mapping.product,
          category: mapping.category, service: mapping.service, quietUntil: mapping.quietUntil,
        },
      });
    }
    return reply.code(201).send({ mappings });
  }));

  fastify.patch('/api/v1/sigma/logsource/mappings/:id', handled(async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const body = quietBody.parse(request.body);
    if (!(await authorize(request, reply, body.organizationId, 'admin'))) return reply;
    const mapping = await shortenMappingQuiet(id, body.organizationId, body.quietHours);
    await auditLogService.record({
      action: 'mapping.updated',
      target: { type: 'logsource_mapping', id },
      organizationId: body.organizationId,
      metadata: { quietUntil: mapping.quietUntil },
    });
    return { mapping };
  }));

  fastify.delete('/api/v1/sigma/logsource/mappings/:id', handled(async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const query = orgQuery.parse(request.query);
    if (!(await authorize(request, reply, query.organizationId, 'admin'))) return reply;
    const mapping = await deleteMapping(id, query.organizationId);
    await auditLogService.record({
      action: 'mapping.deleted',
      target: { type: 'logsource_mapping', id },
      organizationId: query.organizationId,
      metadata: {
        servicePattern: mapping.servicePattern, product: mapping.product,
        category: mapping.category, service: mapping.service,
      },
    });
    return reply.code(204).send();
  }));

  fastify.post('/api/v1/sigma/logsource/preview', slow, handled(async (request, reply) => {
    const body = previewBody.parse(request.body);
    if (!(await authorize(request, reply, body.organizationId, 'admin'))) return reply;
    if (runningPreviews.has(body.organizationId)) {
      return reply.code(429).send({ error: 'A preview is already running for this organization' });
    }
    runningPreviews.add(body.organizationId);
    try {
      return await previewMappingImpact(body);
    } finally {
      runningPreviews.delete(body.organizationId);
    }
  }));

  fastify.get('/api/v1/sigma/logsource/suggestions', slow, handled(async (request, reply) => {
    const query = orgQuery.parse(request.query);
    if (!(await authorize(request, reply, query.organizationId, 'admin'))) return reply;
    return listSuggestions(query.organizationId, query.projectId);
  }));

  fastify.get('/api/v1/sigma/logsource/aliases', handled(async (request, reply) => {
    const query = orgQuery.parse(request.query);
    if (!(await authorize(request, reply, query.organizationId, 'member'))) return reply;
    return { builtIn: listBuiltInAliases(), aliases: await listAliases(query.organizationId) };
  }));

  fastify.put('/api/v1/sigma/logsource/aliases', handled(async (request, reply) => {
    const body = aliasBody.parse(request.body);
    const userId = await authorize(request, reply, body.organizationId, 'admin');
    if (!userId) return reply;
    const alias = await setAlias({ ...body, userId });
    await auditLogService.record({
      action: 'mapping.updated',
      target: { type: 'field_alias', id: alias.id },
      organizationId: body.organizationId,
      metadata: { field: alias.field, aliases: alias.aliases, servicePattern: alias.servicePattern },
    });
    return { alias };
  }));

  fastify.delete('/api/v1/sigma/logsource/aliases/:id', handled(async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const query = deleteAliasQuery.parse(request.query);
    if (!(await authorize(request, reply, query.organizationId, 'admin'))) return reply;
    const alias = await deleteAlias(id, query.organizationId, query.quietHours);
    await auditLogService.record({
      action: 'mapping.deleted',
      target: { type: 'field_alias', id },
      organizationId: query.organizationId,
      metadata: { field: alias.field },
    });
    return reply.code(204).send();
  }));

  fastify.get('/api/v1/sigma/readiness', handled(async (request, reply) => {
    const query = readinessQuery.parse(request.query);
    if (!(await authorize(request, reply, query.organizationId, 'member'))) return reply;
    const byRule = await readinessByRule(query.organizationId, { projectId: query.projectId, ruleIds: query.ruleIds });
    const counts = Object.fromEntries(SIGMA_READINESS_STATES.map((s) => [s, 0])) as Record<SigmaReadinessState, number>;
    let checkedAt: string | null = null;
    for (const entry of byRule.values()) {
      counts[entry.state]++;
      if (!checkedAt || entry.checkedAt < checkedAt) checkedAt = entry.checkedAt;
    }
    return {
      rules: [...byRule].map(([ruleId, entry]) => ({ ruleId, ...entry })),
      counts,
      checkedAt,
    };
  }));

  fastify.post('/api/v1/sigma/readiness/recompute', slow, handled(async (request, reply) => {
    const body = z.object({ organizationId: z.string().guid() }).parse(request.body);
    if (!(await authorize(request, reply, body.organizationId, 'admin'))) return reply;
    await askForFreshFacts(body.organizationId);
    await requestReadiness(body.organizationId);
    return reply.code(202).send({ requested: true });
  }));
}
