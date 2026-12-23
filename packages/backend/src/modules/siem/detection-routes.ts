/** Detections page, exceptions of the organization and grouping settings. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createExceptionSchema, DETECTION_SOURCE_FILTERS, PACK_CATEGORIES, SEVERITIES, updateExceptionSchema } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { auditLogService } from '../audit-log/service.js';
import { listParam } from '../incidents/query-params.js';
import { OrganizationsService } from '../organizations/service.js';
import { sigmaExceptionsService } from '../sigma/exceptions-service.js';
import { groupedDetections, listDetections, rowOf, type DetectionFilters } from './detections-query.js';
import { estimateException } from './exception-tools.js';
import { auditTargetOf, findSources } from './detection-source-lookup.js';
import { parseRange } from './grouping/address.js';
import { suggestProxies } from './grouping/proxies.js';
import { DAY_MS } from './grouping/thresholds.js';
import { hiddenIncidentsFor } from '../incidents/people.js';

const organizationsService = new OrganizationsService();

const DEFAULT_DAYS = 7;
const ENTITY_TYPES = ['ip', 'user', 'host', 'service'] as const;
const MAX_PROXIES = 200;
/** Wider ranges would take the address away from most attackers. */
const WIDEST = { v4: 8, v6: 16 };

export const detectionFilterSchema = z.object({
  organizationId: z.string().guid(),
  projectId: listParam(z.string().guid()),
  ruleId: listParam(z.string().guid()),
  source: listParam(z.enum(DETECTION_SOURCE_FILTERS)),
  severity: listParam(z.enum(SEVERITIES)),
  category: listParam(z.enum(PACK_CATEGORIES)),
  service: z.string().min(1).max(255).optional(),
  technique: z
    .string()
    .regex(/^T\d{4}(\.\d{3})?$/i)
    .optional(),
  entityType: z.enum(ENTITY_TYPES).optional(),
  entityValue: z.string().min(1).max(500).optional(),
  withoutIncident: z.enum(['true', 'false']).optional(),
  /** true: only what rules in test found. Those are never in the other answer. */
  test: z.enum(['true', 'false']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  offset: z.coerce.number().int().min(0).default(0),
});

const listSchema = detectionFilterSchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(10),
  /** A detection: list those of its row of the grouped list (give its period too). */
  like: z.string().guid().optional(),
});
const groupsSchema = detectionFilterSchema.extend({ limit: z.coerce.number().int().min(1).max(100).default(50) });

const proxySchema = z
  .string()
  .max(60)
  .refine((entry) => parseRange(entry) !== null, { message: 'Not an IP address or range' })
  .refine(
    (entry) => {
      const range = parseRange(entry);
      return !range || range.prefix >= (range.address.includes(':') ? WIDEST.v6 : WIDEST.v4);
    },
    { message: `Range too wide: at least /${WIDEST.v4} for IPv4 and /${WIDEST.v6} for IPv6` }
  );

const settingsSchema = z.object({
  organizationId: z.string().guid(),
  proxyIps: z.array(proxySchema).max(MAX_PROXIES),
});

const exceptionListSchema = z.object({
  organizationId: z.string().guid(),
  ruleId: z.string().guid().optional(),
  state: z.enum(['active', 'expired']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const orgSchema = z.object({ organizationId: z.string().guid() });
const idSchema = z.object({ id: z.string().guid() });

function filtersOf(query: z.infer<typeof detectionFilterSchema>): DetectionFilters {
  return {
    organizationId: query.organizationId,
    projectIds: query.projectId?.length ? query.projectId : undefined,
    ruleIds: query.ruleId,
    sources: query.source,
    severity: query.severity,
    category: query.category,
    service: query.service,
    technique: query.technique,
    entity:
      query.entityType && query.entityValue
        ? { type: query.entityType, value: query.entityValue }
        : undefined,
    withoutIncident: query.withoutIncident === 'true',
    test: query.test === 'true',
    from: query.from ?? new Date((query.to ?? new Date()).getTime() - DEFAULT_DAYS * DAY_MS),
    to: query.to,
  };
}

const READ = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
const WRITE = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

/** Child of siemRoutes: every request is authenticated. ZodError and CapabilityError go to the global handler. */
export async function detectionRoutes(fastify: FastifyInstance): Promise<void> {
  /** Sends 403 and returns false when the caller is not allowed. */
  async function allow(request: FastifyRequest, reply: FastifyReply, organizationId: string, admin?: string) {
    const role = await organizationsService.getMemberRole(organizationId, request.user!.id);
    if (role === null) {
      await reply.status(403).send({ error: 'You are not a member of this organization' });
      return false;
    }
    if (admin && role === 'member') {
      await reply.status(403).send({ error: `Only organization owners and admins can change ${admin}` });
      return false;
    }
    return true;
  }
  const actor = (request: FastifyRequest) => ({
    type: 'user' as const,
    id: request.user!.id,
    label: request.user!.email,
  });

  fastify.get('/api/v1/siem/detections', READ, async (request, reply) => {
    const query = listSchema.parse(request.query);
    if (!(await allow(request, reply, query.organizationId))) return reply;
    const filters = { ...filtersOf(query), hidden: await hiddenIncidentsFor(query.organizationId, request.user!.id) };
    if (query.like) {
      const like = await rowOf(filters, query.like);
      if (!like) return reply.send({ detections: [], total: 0 });
      filters.like = like;
    }
    return reply.send(await listDetections(filters, { limit: query.limit, offset: query.offset }));
  });

  fastify.get('/api/v1/siem/detections/groups', READ, async (request, reply) => {
    const query = groupsSchema.parse(request.query);
    if (!(await allow(request, reply, query.organizationId))) return reply;
    const hidden = await hiddenIncidentsFor(query.organizationId, request.user!.id);
    return reply.send(await groupedDetections({ ...filtersOf(query), hidden }, { limit: query.limit, offset: query.offset }));
  });

  // The name behind the source id of a filter: a Sigma rule, a detector or a rule of an external tool.
  fastify.get('/api/v1/siem/detection-sources/:id', READ, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    const source = (await findSources(organizationId, [id])).get(id);
    if (!source) return reply.status(404).send({ error: 'Source not found' });
    return reply.send({ kind: source.kind, title: source.title });
  });

  fastify.get('/api/v1/siem/settings', READ, async (request, reply) => {
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    const admin = await organizationsService.isOwnerOrAdmin(organizationId, request.user!.id);
    const row = await db
      .selectFrom('organizations')
      .select('siem_proxy_ips')
      .where('id', '=', organizationId)
      .executeTakeFirst();
    const proxyIps = row?.siem_proxy_ips ?? [];
    return reply.send({ proxyIps, ...(admin && { suggestedProxies: await suggestProxies(organizationId, proxyIps) }) });
  });

  fastify.put('/api/v1/siem/settings', WRITE, async (request, reply) => {
    const body = settingsSchema.parse(request.body);
    if (!(await allow(request, reply, body.organizationId, 'security settings'))) return reply;
    const proxyIps = [...new Set(body.proxyIps.map((entry) => entry.trim()))];
    await db
      .updateTable('organizations')
      .set({ siem_proxy_ips: proxyIps })
      .where('id', '=', body.organizationId)
      .execute();
    await auditLogService.record({
      action: 'org.updated',
      target: { type: 'organization', id: body.organizationId },
      organizationId: body.organizationId,
      actor: actor(request),
      metadata: { siemProxyIps: proxyIps.length },
    });
    return reply.send({ proxyIps });
  });

  // Creating and deleting an exception: /api/v1/sigma/rules/:id/exceptions.
  fastify.get('/api/v1/siem/exceptions', READ, async (request, reply) => {
    const { organizationId, ...filters } = exceptionListSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return reply.send(await sigmaExceptionsService.listAll(organizationId, filters));
  });

  fastify.patch('/api/v1/siem/exceptions/:id', WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId, ...patch } = updateExceptionSchema.extend(orgSchema.shape).parse(request.body);
    if (!(await allow(request, reply, organizationId, 'exceptions'))) return reply;
    const exception = await sigmaExceptionsService.update(id, organizationId, patch);
    if (!exception) return reply.status(404).send({ error: 'Exception not found' });
    await auditLogService.record({
      action: 'rule.updated',
      target: { type: auditTargetOf(exception.sourceKind), id: exception.ruleId },
      organizationId,
      actor: actor(request),
      metadata: { exception: 'changed', exceptionId: id, fields: Object.keys(patch) },
    });
    return reply.send({ exception });
  });

  fastify.post('/api/v1/siem/exceptions/estimate', WRITE, async (request, reply) => {
    const body = createExceptionSchema
      .pick({ conditions: true })
      .extend({ organizationId: z.string().guid(), ruleId: z.string().guid() })
      .parse(request.body);
    if (!(await allow(request, reply, body.organizationId))) return reply;
    return reply.send(await estimateException(body.organizationId, body.ruleId, body.conditions));
  });
}
