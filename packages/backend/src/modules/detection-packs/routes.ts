import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ignoredWebhookWarnings } from '../sigma/webhook-address.js';
import { SIGMA_LEVELS } from '@logtide/shared';
import { detectionPacksService, DetectionPackChannelsError } from './service.js';
import { getPackById } from './pack-definitions.js';
import { authenticate } from '../auth/middleware.js';
import { OrganizationsService } from '../organizations/service.js';
import { boundedRecord, channelIdsSchema, emailRecipientsSchema } from '../../utils/input-limits.js';

const organizationsService = new OrganizationsService();

const thresholdOverrideSchema = z.object({
  level: z.enum(SIGMA_LEVELS).optional(),
  emailEnabled: z.boolean().optional(),
  webhookEnabled: z.boolean().optional(),
});

const thresholdsSchema = boundedRecord(thresholdOverrideSchema, 100, 'At most 100 thresholds');

const enablePackSchema = z.object({
  organizationId: z.string().guid(),
  customThresholds: thresholdsSchema.optional(),
  /** @deprecated Use channelIds instead */
  emailRecipients: emailRecipientsSchema.optional(),
  /** Ignored, whatever it holds: old clients still send it. */
  webhookUrl: z.unknown().optional(),
  channelIds: channelIdsSchema.optional(),
  /** Start in test: the rules record detections apart and notify nobody. */
  startInTest: z.boolean().optional(),
});

const updateThresholdsSchema = z.object({
  organizationId: z.string().guid(),
  customThresholds: thresholdsSchema,
});

const packIdSchema = z.object({
  packId: z.string().min(1),
});

const orgQuerySchema = z.object({
  organizationId: z.string().guid('organizationId must be a valid uuid'),
});

/**
 * Check if user is member of organization
 */
async function checkOrganizationMembership(
  userId: string,
  organizationId: string
): Promise<boolean> {
  const organizations = await organizationsService.getUserOrganizations(userId);
  return organizations.some((org) => org.id === organizationId);
}

const PACK_ADMIN_ERROR = 'Only organization owners and admins can change detection packs';

export async function detectionPacksRoutes(fastify: FastifyInstance) {
  // All routes require authentication
  fastify.addHook('onRequest', authenticate);

  /**
   * GET /api/v1/detection-packs
   * List all available detection packs with status for organization
   */
  fastify.get('/', async (request: any, reply) => {
    let organizationId: string;
    try {
      ({ organizationId } = orgQuerySchema.parse(request.query));
    } catch {
      return reply.status(400).send({ error: 'organizationId query parameter is required' });
    }

    const isMember = await checkOrganizationMembership(request.user.id, organizationId);
    if (!isMember) {
      return reply.status(403).send({
        error: 'You are not a member of this organization',
      });
    }

    const packs = await detectionPacksService.listPacksWithStatus(organizationId);

    return reply.send({ packs });
  });

  /**
   * GET /api/v1/detection-packs/:packId
   * Get single pack details with status
   */
  fastify.get('/:packId', async (request: any, reply) => {
    let packId: string;
    let organizationId: string;
    try {
      ({ packId } = packIdSchema.parse(request.params));
    } catch {
      return reply.status(400).send({ error: 'Invalid pack ID' });
    }
    try {
      ({ organizationId } = orgQuerySchema.parse(request.query));
    } catch {
      return reply.status(400).send({ error: 'organizationId query parameter is required' });
    }

    const isMember = await checkOrganizationMembership(request.user.id, organizationId);
    if (!isMember) {
      return reply.status(403).send({
        error: 'You are not a member of this organization',
      });
    }

    const pack = await detectionPacksService.getPackWithStatus(organizationId, packId);

    if (!pack) {
      return reply.status(404).send({
        error: 'Pack not found',
      });
    }

    return reply.send({ pack });
  });

  /**
   * POST /api/v1/detection-packs/:packId/enable
   * Enable a detection pack for organization
   */
  fastify.post('/:packId/enable', async (request: any, reply) => {
    try {
      const { packId } = packIdSchema.parse(request.params);
      const body = enablePackSchema.parse(request.body);

      const isMember = await checkOrganizationMembership(request.user.id, body.organizationId);
      if (!isMember) {
        return reply.status(403).send({
          error: 'You are not a member of this organization',
        });
      }
      if (!(await organizationsService.isOwnerOrAdmin(body.organizationId, request.user.id))) {
        return reply.status(403).send({ error: PACK_ADMIN_ERROR });
      }

      const pack = getPackById(packId);
      if (!pack) {
        return reply.status(404).send({
          error: 'Pack not found',
        });
      }

      await detectionPacksService.enablePack(
        body.organizationId,
        packId,
        body.customThresholds,
        body.emailRecipients,
        body.channelIds,
        { startInTest: body.startInTest, userId: request.user.id }
      );

      const updatedPack = await detectionPacksService.getPackWithStatus(
        body.organizationId,
        packId
      );

      return reply.status(201).send({ pack: updatedPack, warnings: ignoredWebhookWarnings(body.webhookUrl) });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }
      if (error instanceof DetectionPackChannelsError) {
        return reply.status(400).send({
          error: error.message,
        });
      }
      if (error instanceof Error && error.message.includes('already enabled')) {
        return reply.status(409).send({
          error: error.message,
        });
      }
      throw error;
    }
  });

  /**
   * POST /api/v1/detection-packs/:packId/disable
   * Disable a detection pack for organization
   */
  fastify.post('/:packId/disable', async (request: any, reply) => {
    try {
      const { packId } = packIdSchema.parse(request.params);
      // Accept from body (preferred) or query (legacy)
      const { organizationId } = orgQuerySchema.parse(
        request.body?.organizationId
          ? request.body
          : request.query
      );

      const isMember = await checkOrganizationMembership(request.user.id, organizationId);
      if (!isMember) {
        return reply.status(403).send({
          error: 'You are not a member of this organization',
        });
      }
      if (!(await organizationsService.isOwnerOrAdmin(organizationId, request.user.id))) {
        return reply.status(403).send({ error: PACK_ADMIN_ERROR });
      }

      const pack = getPackById(packId);
      if (!pack) {
        return reply.status(404).send({
          error: 'Pack not found',
        });
      }

      await detectionPacksService.disablePack(organizationId, packId, request.user.id);

      return reply.status(204).send();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }
      if (error instanceof Error && error.message.includes('is not enabled')) {
        return reply.status(400).send({
          error: error.message,
        });
      }
      throw error;
    }
  });

  /**
   * PUT /api/v1/detection-packs/:packId/thresholds
   * Update thresholds for an enabled pack
   */
  fastify.put('/:packId/thresholds', async (request: any, reply) => {
    try {
      const { packId } = packIdSchema.parse(request.params);
      const body = updateThresholdsSchema.parse(request.body);

      const isMember = await checkOrganizationMembership(request.user.id, body.organizationId);
      if (!isMember) {
        return reply.status(403).send({
          error: 'You are not a member of this organization',
        });
      }
      if (!(await organizationsService.isOwnerOrAdmin(body.organizationId, request.user.id))) {
        return reply.status(403).send({ error: PACK_ADMIN_ERROR });
      }

      const pack = getPackById(packId);
      if (!pack) {
        return reply.status(404).send({
          error: 'Pack not found',
        });
      }

      // Check if pack is enabled
      const activation = await detectionPacksService.getActivation(body.organizationId, packId);
      if (!activation?.enabled) {
        return reply.status(400).send({
          error: 'Pack must be enabled before updating thresholds',
        });
      }

      await detectionPacksService.updatePackThresholds(
        body.organizationId,
        packId,
        body.customThresholds
      );

      const updatedPack = await detectionPacksService.getPackWithStatus(
        body.organizationId,
        packId
      );

      return reply.send({ pack: updatedPack });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }
      throw error;
    }
  });
}
