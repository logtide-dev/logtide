import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createExceptionSchema, SIGMA_RULE_STATES } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { SigmaService } from './service.js';
import { sigmaExceptionsService } from './exceptions-service.js';
import { auditTargetOf, findSources } from '../siem/detection-source-lookup.js';
import { MAX_BULK_RULES, ruleManagementService } from './rule-management-service.js';
import { ruleListQuerySchema } from './rule-query.js';
import { rulesCsv } from './rule-export.js';
import { trySamples } from './rule-samples.js';
import { auditActionFor, setRuleState, stateForEnabled } from './rule-state.js';
import { SigmaParser } from './parser.js';
import { SigmaConverter } from './converter.js';
import { checkRuleSupport, valueWarnings } from './support-check.js';
import { listSyncRuns, listSyncEntries, syncEntriesCsv } from './sync-results.js';
import { YamlTooLargeError, assertYamlWithinLimit } from './yaml.js';
import { OrganizationsService } from '../organizations/service.js';
import { auditLogService } from '../audit-log/service.js';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';

const sigmaService = new SigmaService();
const organizationsService = new OrganizationsService();

async function isMember(userId: string, organizationId: string): Promise<boolean> {
  const organizations = await organizationsService.getUserOrganizations(userId);
  return organizations.some((org) => org.id === organizationId);
}

function auditActor(request: FastifyRequest) {
  const user = (request as any).user as { id: string; email?: string };
  return { type: 'user' as const, id: user.id, label: user.email ?? null };
}

const orgQuery = z.object({ organizationId: z.string().guid() });
const runsQuery = orgQuery.extend({ source: z.union([z.literal('sigmahq'), z.string().guid()]).optional() });
const ruleParams = z.object({ id: z.string().guid() });
const exceptionParams = z.object({ id: z.string().guid(), exceptionId: z.string().guid() });
const createBody = createExceptionSchema.extend({ organizationId: z.string().guid() });
const bulkBody = z.object({
  organizationId: z.string().guid(),
  ids: z.array(z.string().guid()).min(1).max(MAX_BULK_RULES),
  action: z.enum(['enable', 'disable', 'delete', 'set_state']),
  /** With set_state. enable is production, disable is off. */
  state: z.enum(SIGMA_RULE_STATES).optional(),
}).refine((body) => (body.action === 'set_state') === (body.state !== undefined), {
  message: 'state goes with the action set_state',
  path: ['state'],
});

const validateBody = z.object({ organizationId: z.string().guid(), yaml: z.string().min(1) });
const matchesQuery = z.object({
  organizationId: z.string().guid(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  days: z.coerce.number().int().min(1).max(30).default(7),
  /** true: what the rule found in test, and only that. */
  test: z.enum(['true', 'false']).optional(),
});

const syncEntriesQuery = z.object({
  organizationId: z.string().guid(),
  status: z.enum(['error', 'warning', 'unsupported']).optional(),
  search: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const runParams = z.object({ runId: z.string().guid() });

/**
 * Detection rule management endpoints (exceptions, bulk, detail extras).
 * Registered as an encapsulated child of `sigmaRoutes`, so it
 * inherits the `authenticate` hook.
 */
export async function sigmaRuleRoutes(fastify: FastifyInstance) {
  // These helpers send the 403 and return true when the request is refused. They must never return
  // the reply itself: a Fastify reply is thenable, so awaiting it yields undefined and the caller
  // would carry on with the write after the 403 was sent.

  /** Sends 403 and returns true when the caller is not a member. */
  async function requireMember(request: any, reply: any, organizationId: string): Promise<boolean> {
    if (!(await isMember(request.user.id, organizationId))) {
      reply.code(403).send({ error: 'User is not a member of this organization' });
      return true;
    }
    return false;
  }

  /** Sends 403 and returns true when the caller is not an owner or admin (rule configuration). */
  async function requireRuleAdmin(request: any, reply: any, organizationId: string): Promise<boolean> {
    if (await requireMember(request, reply, organizationId)) return true;
    if (!(await organizationsService.isOwnerOrAdmin(organizationId, request.user.id))) {
      reply.code(403).send({ error: 'Only organization owners and admins can change Sigma rules' });
      return true;
    }
    return false;
  }

  async function ruleExists(ruleId: string, organizationId: string): Promise<boolean> {
    const rule = await sigmaService.getSigmaRuleById(ruleId, organizationId);
    return rule !== null && rule !== undefined;
  }

  /** Exceptions also belong to detectors and external rules, which share these routes. */
  async function sourceExists(id: string, organizationId: string): Promise<boolean> {
    return (await findSources(organizationId, [id])).has(id);
  }

  // -------------------------------------------------------------------------
  // Bulk actions
  // -------------------------------------------------------------------------

  fastify.post(
    '/api/v1/sigma/rules/bulk',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (request: any, reply) => {
      const body = bulkBody.parse(request.body);

      const denied = await requireRuleAdmin(request, reply, body.organizationId);
      if (denied) return reply;

      if (body.action === 'delete') {
        const { deleted: affected, kept } = await ruleManagementService.deleteMany(body.organizationId, body.ids);
        if (affected > 0) {
          await auditLogService.record({
            action: 'rule.deleted',
            target: { type: 'sigma_rule', id: null },
            organizationId: body.organizationId,
            actor: auditActor(request),
            metadata: { count: affected, bulk: true },
          });
        }
        // Rules a repository still has are turned off, not deleted.
        return reply.send({ affected, ...(kept.length > 0 ? { fromRepository: kept } : {}) });
      }

      // CapabilityError (over sigma.max_active_rules) propagates to the global
      // handler; nothing is changed in that case.
      const state = body.state ?? stateForEnabled(body.action === 'enable');
      const { changed, unsupported } = await setRuleState(body.ids, state, {
        organizationId: body.organizationId,
        userId: request.user.id,
      });
      if (changed.length > 0) {
        const silenced = changed.filter((c) => c.from === 'production').length;
        await auditLogService.record({
          action: auditActionFor(silenced > 0 ? 'production' : null, state),
          target: { type: 'sigma_rule', id: null },
          organizationId: body.organizationId,
          actor: auditActor(request),
          // Which rules: this is what says who stopped a rule from notifying.
          metadata: { count: changed.length, bulk: true, state, ruleIds: changed.map((c) => c.id) },
        });
      }
      return reply.send({
        affected: changed.length,
        ...(unsupported.length > 0 ? { unsupported: unsupported.map((u) => u.id) } : {}),
      });
    }
  );

  // -------------------------------------------------------------------------
  // Everything the filters of the list match: ids for bulk actions, CSV
  // -------------------------------------------------------------------------

  fastify.get('/api/v1/sigma/rules/matching', async (request: any, reply) => {
    const query = ruleListQuerySchema.parse(request.query);
    const denied = await requireMember(request, reply, query.organizationId);
    if (denied) return reply;
    return reply.send(await ruleManagementService.matching(query));
  });

  fastify.get(
    '/api/v1/sigma/rules/export',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request: any, reply) => {
      const query = ruleListQuerySchema.parse(request.query);
      const denied = await requireMember(request, reply, query.organizationId);
      if (denied) return reply;
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', 'attachment; filename="detection-rules.csv"')
        .send(await rulesCsv(query));
    }
  );

  // -------------------------------------------------------------------------
  // Validate and recent matches
  // -------------------------------------------------------------------------

  fastify.post(
    '/api/v1/sigma/validate',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request: any, reply) => {
      const body = validateBody.parse(request.body);

      const denied = await requireMember(request, reply, body.organizationId);
      if (denied) return reply;

      try {
        assertYamlWithinLimit(body.yaml);
      } catch (error) {
        if (error instanceof YamlTooLargeError) {
          return reply.code(400).send({ error: error.message });
        }
        throw error;
      }

      const parsed = SigmaParser.parse(body.yaml);
      if (!parsed.rule) {
        return reply.send({ valid: false, errors: parsed.errors, warnings: [] });
      }

      const conversion = SigmaConverter.convert(parsed.rule, { organizationId: body.organizationId });
      const support = checkRuleSupport(parsed.rule);
      return reply.send({
        valid: true,
        errors: [],
        warnings: [...conversion.warnings, ...valueWarnings(parsed.rule.detection)],
        supported: support.supported,
        problems: support.problems,
        summary: {
          title: parsed.rule.title,
          level: parsed.rule.level,
          status: parsed.rule.status,
          tags: parsed.rule.tags ?? [],
        },
      });
    }
  );

  fastify.get('/api/v1/sigma/rules/:id/matches', async (request: any, reply) => {
    const { id } = ruleParams.parse(request.params);
    const query = matchesQuery.parse(request.query);

    const denied = await requireMember(request, reply, query.organizationId);
    if (denied) return reply;

    if (!(await ruleExists(id, query.organizationId))) {
      return reply.code(404).send({ error: 'Sigma rule not found' });
    }

    const result = await ruleManagementService.listMatches({
      ruleId: id,
      organizationId: query.organizationId,
      limit: query.limit,
      offset: query.offset,
      days: query.days,
      test: query.test === 'true',
    });
    return reply.send(result);
  });

  // -------------------------------------------------------------------------
  // Results of synchronizations
  // -------------------------------------------------------------------------

  fastify.get('/api/v1/sigma/sync/runs', async (request: any, reply) => {
    const { organizationId, source } = runsQuery.parse(request.query);
    const denied = await requireMember(request, reply, organizationId);
    if (denied) return reply;
    return reply.send({ runs: await listSyncRuns(organizationId, source) });
  });

  fastify.get('/api/v1/sigma/sync/runs/:runId/entries', async (request: any, reply) => {
    const { runId } = runParams.parse(request.params);
    const query = syncEntriesQuery.parse(request.query);
    const denied = await requireMember(request, reply, query.organizationId);
    if (denied) return reply;
    return reply.send(await listSyncEntries({ ...query, runId }));
  });

  fastify.get('/api/v1/sigma/sync/runs/:runId/export', async (request: any, reply) => {
    const { runId } = runParams.parse(request.params);
    const query = syncEntriesQuery.parse(request.query);
    const denied = await requireMember(request, reply, query.organizationId);
    if (denied) return reply;
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="sigma-sync-${runId}.csv"`)
      .send(await syncEntriesCsv({ ...query, runId }));
  });

  // -------------------------------------------------------------------------
  // Exceptions
  // -------------------------------------------------------------------------

  fastify.get('/api/v1/sigma/rules/:id/exceptions', async (request: any, reply) => {
    const { id } = ruleParams.parse(request.params);
    const { organizationId } = orgQuery.parse(request.query);

    const denied = await requireMember(request, reply, organizationId);
    if (denied) return reply;

    if (!(await sourceExists(id, organizationId))) {
      return reply.code(404).send({ error: 'Sigma rule not found' });
    }

    const exceptions = await sigmaExceptionsService.list(id, organizationId);
    return reply.send({ exceptions });
  });

  fastify.post(
    '/api/v1/sigma/rules/:id/exceptions',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request: any, reply) => {
      const { id } = ruleParams.parse(request.params);
      const body = createBody.parse(request.body);

      const denied = await requireRuleAdmin(request, reply, body.organizationId);
      if (denied) return reply;

      if (!(await sourceExists(id, body.organizationId))) {
        return reply.code(404).send({ error: 'Sigma rule not found' });
      }

      // CapabilityError from the limit check propagates to the global handler.
      // Serialize count + insert per org so concurrent creates cannot race
      // past the per-rule cap.
      const exception = await withLimitLock(
        body.organizationId,
        'sigma.exceptions.max_per_rule',
        async () => {
          await context.runAsSystem('sigma:exception-limit-check', async () => {
            await context.with({ organizationId: body.organizationId }, async () => {
              const count = await sigmaExceptionsService.countForRule(id, body.organizationId);
              await assertWithinLimit('sigma.exceptions.max_per_rule', count);
            });
          });

          return sigmaExceptionsService.create({
            ruleId: id,
            organizationId: body.organizationId,
            conditions: body.conditions,
            reason: body.reason,
            expiresAt: body.expiresAt,
            userId: request.user.id,
          });
        }
      );

      await auditLogService.record({
        action: 'rule.updated',
        target: { type: auditTargetOf(exception.sourceKind), id },
        organizationId: body.organizationId,
        actor: auditActor(request),
        metadata: { exception: 'added', exceptionId: exception.id },
      });
      await trySamples(id, body.organizationId);

      return reply.code(201).send({ exception });
    }
  );

  fastify.delete('/api/v1/sigma/rules/:id/exceptions/:exceptionId', async (request: any, reply) => {
    const { id, exceptionId } = exceptionParams.parse(request.params);
    const { organizationId } = orgQuery.parse(request.query);

    const denied = await requireRuleAdmin(request, reply, organizationId);
    if (denied) return reply;

    if (!(await sourceExists(id, organizationId))) {
      return reply.code(404).send({ error: 'Sigma rule not found' });
    }

    const removed = await sigmaExceptionsService.remove(exceptionId, id, organizationId);
    if (!removed) {
      return reply.code(404).send({ error: 'Exception not found' });
    }

    await auditLogService.record({
      action: 'rule.updated',
      target: { type: auditTargetOf((await findSources(organizationId, [id])).get(id)!.kind), id },
      organizationId,
      actor: auditActor(request),
      metadata: { exception: 'removed', exceptionId },
    });
    await trySamples(id, organizationId);

    return reply.send({ success: true });
  });
}
