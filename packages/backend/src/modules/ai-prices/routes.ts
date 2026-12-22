/**
 * AI model prices of an organization (session only).
 *
 * GET    /api/v1/ai-prices   - Models seen in the last 7 days with the price applied today
 * PUT    /api/v1/ai-prices   - Set a price from a day (owner, admin)
 * DELETE /api/v1/ai-prices   - Go back to the public price (owner, admin)
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../auth/middleware.js';
import { auditLogService } from '../audit-log/service.js';
import { OrganizationsService } from '../organizations/service.js';
import { config } from '../../config/index.js';
import { MAX_PRICE } from './models-dev.js';
import { PriceLimitError, listModelPrices, removeOrganizationPrice, setOrganizationPrice, utcDay } from './service.js';

const organizationsService = new OrganizationsService();

const amount = z.number().min(0).max(MAX_PRICE);
const tier = z.object({
  minInput: z.number().int().min(0).max(1_000_000_000),
  input: amount,
  output: amount,
  cacheRead: amount.nullable(),
  cacheWrite: amount.nullable(),
});
const organizationId = z.string().uuid();
const provider = z.string().max(200);
const model = z.string().min(1).max(200);
const validFrom = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v), 'Not a date')
  .refine((v) => Number(v.slice(0, 4)) >= 2000 && Number(v.slice(0, 4)) <= new Date().getUTCFullYear() + 5, 'The year is out of range');

const putBody = z.object({
  organizationId,
  provider,
  model,
  validFrom: validFrom.optional(),
  tiers: z
    .array(tier)
    .min(1)
    .max(8)
    .refine((tiers) => tiers.some((t) => t.minInput === 0), 'A base price is required')
    .refine((tiers) => new Set(tiers.map((t) => t.minInput)).size === tiers.length, 'Each context size once'),
});

/** Non-member: 404; a member who may not edit: 403. Returns true when a response was sent. */
async function refused(id: string, userId: string, write: boolean, reply: FastifyReply): Promise<boolean> {
  const role = await organizationsService.getMemberRole(id, userId);
  if (!role) {
    await reply.status(404).send({ error: 'Organization not found' });
    return true;
  }
  if (write && role !== 'owner' && role !== 'admin') {
    await reply.status(403).send({ error: 'Only organization owners and admins can change AI prices' });
    return true;
  }
  return false;
}

export async function aiPricesRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', authenticate);

  fastify.get('/', async (request: any, reply) => {
    const query = z.object({ organizationId }).safeParse(request.query);
    if (!query.success) return reply.status(400).send({ error: 'organizationId is required' });
    if (await refused(query.data.organizationId, request.user.id, false, reply)) return reply;
    return reply.send({
      ...(await listModelPrices(query.data.organizationId)),
      downloadEnabled: config.AI_PRICES_DOWNLOAD_ENABLED,
    });
  });

  fastify.put('/', async (request: any, reply) => {
    const body = putBody.safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: body.error.issues[0]?.message ?? 'Invalid price' });
    const { organizationId: id, ...price } = body.data;
    if (await refused(id, request.user.id, true, reply)) return reply;
    const row = {
      ...price,
      validFrom: price.validFrom ?? utcDay(new Date()),
      tiers: [...price.tiers].sort((a, b) => a.minInput - b.minInput),
    };
    try {
      await setOrganizationPrice(id, request.user.id, row);
    } catch (error) {
      if (error instanceof PriceLimitError) return reply.status(400).send({ error: error.message });
      throw error;
    }
    await auditLogService.record({
      action: 'aiprice.updated',
      target: { type: 'ai_price', id: null },
      organizationId: id,
      metadata: { provider: row.provider, model: row.model, validFrom: row.validFrom, tiers: row.tiers },
    });
    return reply.send({ success: true });
  });

  fastify.delete('/', async (request: any, reply) => {
    const query = z.object({ organizationId, provider: provider.default(''), model }).safeParse(request.query);
    if (!query.success) return reply.status(400).send({ error: 'organizationId and model are required' });
    const { organizationId: id, ...target } = query.data;
    if (await refused(id, request.user.id, true, reply)) return reply;
    if (!(await removeOrganizationPrice(id, target.provider, target.model))) {
      return reply.status(404).send({ error: 'No price of your own for this model' });
    }
    await auditLogService.record({
      action: 'aiprice.removed',
      target: { type: 'ai_price', id: null },
      organizationId: id,
      metadata: target,
    });
    return reply.send({ success: true });
  });
}
