import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MAX_NOTICE_COOLDOWN_SECONDS, SIGMA_LEVELS } from '@logtide/shared';
import { OrganizationsService } from '../organizations/service.js';
import { auditLogService } from '../audit-log/service.js';
import { OverrideError, duplicateAsCustom, resetOverride, setOverride } from './override-service.js';
import { ruleManagementService } from './rule-management-service.js';
import { makeChannelOfAddress } from './webhook-address.js';

const organizationsService = new OrganizationsService();

const params = z.object({ id: z.string().guid() });
const orgQuery = z.object({ organizationId: z.string().guid() });
const putBody = z
  .object({
    organizationId: z.string().guid(),
    level: z.enum(SIGMA_LEVELS).nullish(),
    projectIds: z.array(z.string().guid()).max(500).nullish(),
    notes: z.string().max(5000).nullish(),
    emailRecipients: z.array(z.string().email()).max(50).nullish(),
    channelIds: z.array(z.string().guid()).max(50).nullish(),
    noticeCooldownSeconds: z.number().int().min(0).max(MAX_NOTICE_COOLDOWN_SECONDS).nullish(),
  })
  .strict();

const channelBody = orgQuery.extend({
  /** Also for the other rules of the organization with the same address. */
  sameAddress: z.boolean().optional(),
});

const ADMIN_ERROR = 'Only organization owners and admins can change Sigma rules';

async function requireAdmin(request: FastifyRequest, reply: FastifyReply, organizationId: string): Promise<string | null> {
  const userId = (request as any).user.id as string;
  const organizations = await organizationsService.getUserOrganizations(userId);
  if (!organizations.some((org) => org.id === organizationId)) {
    reply.code(403).send({ error: 'User is not a member of this organization' });
    return null;
  }
  if (!(await organizationsService.isOwnerOrAdmin(organizationId, userId))) {
    reply.code(403).send({ error: ADMIN_ERROR });
    return null;
  }
  return userId;
}

function handled(handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      return await handler(request, reply);
    } catch (error) {
      if (error instanceof z.ZodError) return reply.code(400).send({ error: 'Validation error', details: error.issues });
      if (error instanceof OverrideError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  };
}

/**
 * Tuning of synced rules. Reading happens with the rule itself (GET
 * /sigma/rules/:id). Registered inside sigmaRoutes, which authenticates.
 */
export async function overrideRoutes(fastify: FastifyInstance) {
  fastify.put('/api/v1/sigma/rules/:id/override', handled(async (request, reply) => {
    const { id } = params.parse(request.params);
    const { organizationId, ...input } = putBody.parse(request.body);
    const userId = await requireAdmin(request, reply, organizationId);
    if (!userId) return reply;
    await setOverride(id, organizationId, input, userId);
    await auditLogService.record({
      action: 'rule.updated',
      target: { type: 'sigma_rule', id },
      organizationId,
      // Which fields are tuned, not the addresses in them.
      metadata: {
        override: Object.entries(input).filter(([, v]) => v !== undefined && v !== null).map(([k]) => k),
        level: input.level ?? undefined,
        projectIds: input.projectIds ?? undefined,
      },
    });
    return { rule: await ruleManagementService.getDetail(id, organizationId) };
  }));

  fastify.delete('/api/v1/sigma/rules/:id/override', handled(async (request, reply) => {
    const { id } = params.parse(request.params);
    const { organizationId } = orgQuery.parse(request.query);
    if (!(await requireAdmin(request, reply, organizationId))) return reply;
    if (await resetOverride(id, organizationId)) {
      await auditLogService.record({
        action: 'rule.updated',
        target: { type: 'sigma_rule', id },
        organizationId,
        metadata: { override: 'reset' },
      });
    }
    return { rule: await ruleManagementService.getDetail(id, organizationId) };
  }));

  // One step from an address that is never called to a channel that is.
  fastify.post('/api/v1/sigma/rules/:id/webhook-channel', handled(async (request, reply) => {
    const { id } = params.parse(request.params);
    const { organizationId, sameAddress } = channelBody.parse(request.body);
    const userId = await requireAdmin(request, reply, organizationId);
    if (!userId) return reply;
    const made = await makeChannelOfAddress(id, organizationId, userId, { sameAddress });
    if (made.created) {
      await auditLogService.record({
        action: 'channel.created',
        target: { type: 'notification_channel', id: made.channel.id },
        organizationId,
        metadata: { type: 'webhook', name: made.channel.name, fromRule: id },
      });
    }
    await auditLogService.record({
      action: 'rule.updated',
      target: { type: 'sigma_rule', id },
      organizationId,
      metadata: { webhookToChannel: made.channel.id, rules: made.ruleIds.length },
    });
    return reply.code(201).send({
      rule: await ruleManagementService.getDetail(id, organizationId),
      channel: made.channel,
      rules: made.ruleIds.length,
    });
  }));

  fastify.post('/api/v1/sigma/rules/:id/duplicate', handled(async (request, reply) => {
    const { id } = params.parse(request.params);
    const { organizationId } = orgQuery.parse(request.body);
    const userId = await requireAdmin(request, reply, organizationId);
    if (!userId) return reply;
    const copyId = await duplicateAsCustom(id, organizationId, userId);
    await auditLogService.record({
      action: 'rule.created',
      target: { type: 'sigma_rule', id: copyId },
      organizationId,
      metadata: { copiedFrom: id },
    });
    return reply.code(201).send({ rule: await ruleManagementService.getDetail(copyId, organizationId) });
  }));
}
