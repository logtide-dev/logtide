/**
 * Webhook delivery API (#218): list deliveries (incl. DLQ via status=dead),
 * fetch a delivery with its attempts, and replay a dead/failed delivery.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../auth/middleware.js';
import { OrganizationsService } from '../organizations/service.js';
import { webhookDeliveryService, redactDeliveryForApi, redactAttemptsForApi } from './service.js';
import { checkResend } from './resend.js';
import { webhookDispatcher } from './dispatcher.js';
import { auditLogService } from '../audit-log/service.js';

const organizationsService = new OrganizationsService();

// ============================================================================
// VALIDATION SCHEMAS
// ============================================================================

const listQuerySchema = z.object({
  organizationId: z.string().guid(),
  status: z.enum(['pending', 'delivered', 'failed', 'dead']).optional(),
  channelId: z.string().guid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const idSchema = z.string().guid();

/** The delivery of the request, undefined when the id is unknown or malformed. */
async function findDelivery(params: unknown) {
  const id = idSchema.safeParse((params as { id: string }).id);
  return id.success ? webhookDeliveryService.getDelivery(id.data) : undefined;
}

// ============================================================================
// HELPERS
// ============================================================================

async function checkOrganizationMembership(userId: string, organizationId: string): Promise<boolean> {
  const organizations = await organizationsService.getUserOrganizations(userId);
  return organizations.some((org) => org.id === organizationId);
}

async function checkAdminRole(userId: string, organizationId: string): Promise<boolean> {
  return organizationsService.isOwnerOrAdmin(organizationId, userId);
}

// ============================================================================
// ROUTES
// ============================================================================

export async function webhookDeliveriesRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', authenticate);

  /**
   * GET /api/v1/webhooks/deliveries
   * List deliveries for an org, optionally filtered by status (dead = DLQ).
   */
  fastify.get('/deliveries', async (request: any, reply) => {
    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Invalid query', details: parsed.error.issues });
    }
    const { organizationId, status, channelId, limit, offset } = parsed.data;

    const isMember = await checkOrganizationMembership(request.user.id, organizationId);
    if (!isMember) {
      return reply.status(403).send({ error: 'Not a member of this organization' });
    }

    const deliveries = await webhookDeliveryService.listDeliveries(organizationId, {
      status,
      channelId,
      limit,
      offset,
    });
    return reply.send({ deliveries: deliveries.map((d) => redactDeliveryForApi(d)) });
  });

  /**
   * GET /api/v1/webhooks/deliveries/:id
   * Fetch a single delivery with its attempt log.
   */
  fastify.get('/deliveries/:id', async (request: any, reply) => {
    const delivery = await findDelivery(request.params);
    if (!delivery) return reply.status(404).send({ error: 'Delivery not found' });

    const isMember = await checkOrganizationMembership(request.user.id, delivery.organization_id);
    if (!isMember) {
      return reply.status(403).send({ error: 'Not a member of this organization' });
    }

    const attempts = await webhookDeliveryService.listAttempts(delivery.id);
    return reply.send({
      delivery: redactDeliveryForApi(delivery),
      attempts: redactAttemptsForApi(delivery, attempts),
    });
  });

  /**
   * POST /api/v1/webhooks/deliveries/:id/replay
   * Send again. Admin only. A dead letter goes back in line; a delivered one is
   * copied to a new delivery. Both are sent by the same job as the first time,
   * so rendering, hooks and the SSRF guard apply again.
   */
  fastify.post(
    '/deliveries/:id/replay',
    { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } },
    async (request: any, reply) => {
      const delivery = await findDelivery(request.params);
      if (!delivery) return reply.status(404).send({ error: 'Delivery not found' });

      const isAdmin = await checkAdminRole(request.user.id, delivery.organization_id);
      if (!isAdmin) {
        return reply.status(403).send({ error: 'Only admins can send a delivery again' });
      }

      // A 'pending' or 'failed' delivery still has a job queued: sending it now
      // would deliver twice and race attempt_count.
      if (delivery.status !== 'dead' && delivery.status !== 'delivered') {
        return reply.status(409).send({ error: 'This delivery is still being sent' });
      }

      const check = await checkResend(delivery);
      if (check.blocked !== undefined) return reply.status(409).send({ error: check.blocked });

      let queued;
      if (delivery.status === 'dead') {
        await webhookDeliveryService.scrubAttempts(delivery);
        const metadata = check.fresh && { ...(delivery.metadata as Record<string, unknown>), ...check.fresh };
        queued = await webhookDeliveryService.resetForReplay(delivery.id, metadata);
      } else {
        queued = await webhookDeliveryService.createResend(delivery.id, check.fresh);
      }
      if (!queued) {
        return reply.status(409).send({ error: 'This delivery is already being sent again' });
      }
      try {
        await webhookDispatcher.enqueueExisting(queued.id);
      } catch (error) {
        // Left pending it would never be sent and would block the next try.
        request.log.error(error, 'Failed to queue a delivery');
        await webhookDeliveryService.markDead(queued.id, 0, 'Could not be queued');
        return reply.status(503).send({ error: 'Could not queue the delivery. Try again.' });
      }

      // host only: webhook URLs can embed credentials (e.g. Slack tokens)
      let urlHost: string | null = null;
      try {
        urlHost = new URL(delivery.url).host;
      } catch {
        urlHost = null;
      }
      await auditLogService.record({
        action: 'webhook.delivery_replayed',
        target: { type: 'webhook_delivery', id: delivery.id },
        organizationId: delivery.organization_id,
        metadata: { eventType: delivery.event_type, urlHost },
      });

      return reply.send({ delivery: redactDeliveryForApi(queued) });
    }
  );
}
