import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createExceptionSchema, PREVIEW_RANGES } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { SigmaService } from './service.js';
import { sigmaExceptionsService } from './exceptions-service.js';
import { MAX_BULK_RULES, ruleManagementService } from './rule-management-service.js';
import { ruleListQuerySchema } from './rule-query.js';
import { rulesCsv } from './rule-export.js';
import { SigmaParser } from './parser.js';
import { SigmaConverter } from './converter.js';
import { checkRuleSupport } from './support-check.js';
import { listSyncRuns, listSyncEntries, syncEntriesCsv } from './sync-results.js';
import { YamlTooLargeError, assertYamlWithinLimit } from './yaml.js';
import { previewRule, loadPreviewTarget, resolvePreviewProjectIds, loadPreviewContexts, loadPreviewResolvers } from './preview-service.js';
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
const ruleParams = z.object({ id: z.string().guid() });
const exceptionParams = z.object({ id: z.string().guid(), exceptionId: z.string().guid() });
const createBody = createExceptionSchema.extend({ organizationId: z.string().guid() });
const bulkBody = z.object({
  organizationId: z.string().guid(),
  ids: z.array(z.string().guid()).min(1).max(MAX_BULK_RULES),
  action: z.enum(['enable', 'disable', 'delete']),
});

const validateBody = z.object({ organizationId: z.string().guid(), yaml: z.string().min(1) });
const matchesQuery = z.object({
  organizationId: z.string().guid(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  days: z.coerce.number().int().min(1).max(30).default(7),
});

const syncEntriesQuery = z.object({
  organizationId: z.string().guid(),
  status: z.enum(['error', 'warning', 'unsupported']).optional(),
  search: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const runParams = z.object({ runId: z.string().guid() });

const previewBody = z.object({
  organizationId: z.string().guid(),
  range: z.enum(PREVIEW_RANGES),
  yaml: z.string().min(1).optional(),
});

// One preview at a time per organization (in process). Released in finally.
const runningPreviews = new Set<string>();

const BULK_AUDIT_ACTION = {
  enable: 'rule.enabled',
  disable: 'rule.disabled',
  delete: 'rule.deleted',
} as const;

/**
 * Detection rule management endpoints (exceptions, bulk, detail extras,
 * preview). Registered as an encapsulated child of `sigmaRoutes`, so it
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

      // CapabilityError (enable over sigma.max_active_rules) propagates to the
      // global handler; nothing is changed in that case.
      const unsupported: string[] = [];
      const affected = await ruleManagementService.bulk(body.organizationId, body.ids, body.action, unsupported);

      if (affected > 0) {
        await auditLogService.record({
          action: BULK_AUDIT_ACTION[body.action],
          target: { type: 'sigma_rule', id: null },
          organizationId: body.organizationId,
          actor: auditActor(request),
          metadata: { count: affected, bulk: true },
        });
      }

      return reply.send({ affected, ...(unsupported.length > 0 ? { unsupported } : {}) });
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
        warnings: conversion.warnings,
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
    });
    return reply.send(result);
  });

  // -------------------------------------------------------------------------
  // Results of synchronizations
  // -------------------------------------------------------------------------

  fastify.get('/api/v1/sigma/sync/runs', async (request: any, reply) => {
    const { organizationId } = orgQuery.parse(request.query);
    const denied = await requireMember(request, reply, organizationId);
    if (denied) return reply;
    return reply.send({ runs: await listSyncRuns(organizationId) });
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
  // History preview
  // -------------------------------------------------------------------------

  fastify.post(
    '/api/v1/sigma/rules/:id/preview',
    { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } },
    async (request: any, reply) => {
      const { id } = ruleParams.parse(request.params);
      const body = previewBody.parse(request.body);

      const denied = await requireMember(request, reply, body.organizationId);
      if (denied) return reply;

      const target = await loadPreviewTarget(id, body.organizationId);
      if (!target) {
        return reply.code(404).send({ error: 'Sigma rule not found' });
      }

      let rule = target.rule;
      if (body.yaml !== undefined) {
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
          return reply.code(400).send({ error: 'Invalid rule', errors: parsed.errors });
        }
        // Keep the stored id so exceptions of this rule still apply.
        rule = { ...parsed.rule, id };
      }

      const support = checkRuleSupport(rule);
      if (!support.supported) {
        return reply.code(400).send({
          error: 'This rule is not supported',
          errors: support.problems.map((p) => p.message),
          problems: support.problems,
        });
      }

      if (runningPreviews.has(body.organizationId)) {
        return reply.code(429).send({ error: 'A preview is already running for this organization' });
      }
      runningPreviews.add(body.organizationId);
      try {
        const [projectIds, exceptions] = await Promise.all([
          resolvePreviewProjectIds(body.organizationId, target.projectId, target.projectScope),
          sigmaExceptionsService.loadActiveForRules(body.organizationId, [id], new Date()),
        ]);
        const active = exceptions.get(id) ?? [];
        const result = await previewRule({
          organizationId: body.organizationId,
          rule,
          projectIds,
          resolvers: await loadPreviewResolvers(body.organizationId, projectIds),
          ...(active.length > 0 && { contexts: await loadPreviewContexts(body.organizationId, projectIds) }),
          range: body.range,
          exceptions: active,
        });
        return reply.send(result);
      } finally {
        runningPreviews.delete(body.organizationId);
      }
    }
  );

  // -------------------------------------------------------------------------
  // Exceptions
  // -------------------------------------------------------------------------

  fastify.get('/api/v1/sigma/rules/:id/exceptions', async (request: any, reply) => {
    const { id } = ruleParams.parse(request.params);
    const { organizationId } = orgQuery.parse(request.query);

    const denied = await requireMember(request, reply, organizationId);
    if (denied) return reply;

    if (!(await ruleExists(id, organizationId))) {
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

      if (!(await ruleExists(id, body.organizationId))) {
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
        target: { type: 'sigma_rule', id },
        organizationId: body.organizationId,
        actor: auditActor(request),
        metadata: { exception: 'added', exceptionId: exception.id },
      });

      return reply.code(201).send({ exception });
    }
  );

  fastify.delete('/api/v1/sigma/rules/:id/exceptions/:exceptionId', async (request: any, reply) => {
    const { id, exceptionId } = exceptionParams.parse(request.params);
    const { organizationId } = orgQuery.parse(request.query);

    const denied = await requireRuleAdmin(request, reply, organizationId);
    if (denied) return reply;

    if (!(await ruleExists(id, organizationId))) {
      return reply.code(404).send({ error: 'Sigma rule not found' });
    }

    const removed = await sigmaExceptionsService.remove(exceptionId, id, organizationId);
    if (!removed) {
      return reply.code(404).send({ error: 'Exception not found' });
    }

    await auditLogService.record({
      action: 'rule.updated',
      target: { type: 'sigma_rule', id },
      organizationId,
      actor: auditActor(request),
      metadata: { exception: 'removed', exceptionId },
    });

    return reply.send({ success: true });
  });
}
