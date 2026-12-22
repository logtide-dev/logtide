import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { API_KEY_TYPES } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { apiKeysService } from './service.js';
import { authenticate } from '../auth/middleware.js';
import { isValidAllowlistEntry } from '../auth/origin-allowlist.js';
import { projectsService } from '../projects/service.js';
import { auditLogService } from '../audit-log/index.js';
import { emailVerificationService } from '../users/email-verification.js';
import { termsAcceptanceService } from '../users/terms.js';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { CapabilityError } from '../../capabilities/errors.js';
import { OrganizationsService } from '../organizations/service.js';

const organizationsService = new OrganizationsService();
const ADMIN_ONLY_ERROR = 'Only organization owners and admins can manage API keys';

const allowedOriginsSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(253)
      .refine(isValidAllowlistEntry, 'Invalid IP range: use CIDR notation such as 203.0.113.0/24'),
  )
  .max(50, 'Maximum 50 allowed origins')
  .optional()
  .nullable();

const createApiKeySchema = z.object({
  name: z.string().min(1, 'Name is required').max(100, 'Name too long'),
  type: z.enum(API_KEY_TYPES).default('write'),
  allowedOrigins: allowedOriginsSchema,
});

// Strict: a type, or anything else, is refused rather than ignored.
const updateApiKeySchema = z
  .strictObject({
    name: z.string().trim().min(1, 'Name is required').max(100, 'Name too long').optional(),
    allowedOrigins: allowedOriginsSchema,
    // What the caller was looking at: the write is refused if that is not so any more.
    expected: z.strictObject({ name: z.string().max(100).optional(), allowedOrigins: z.array(z.string().max(200)).max(50).nullable().optional() }).optional(),
  })
  .refine((v) => v.name !== undefined || v.allowedOrigins !== undefined, {
    message: 'At least one field must be provided',
  });

const projectIdSchema = z.object({
  projectId: z.string().guid('Invalid project ID format'),
});

const apiKeyIdSchema = z.object({
  projectId: z.string().guid('Invalid project ID format'),
  id: z.string().guid('Invalid API key ID format'),
});

export async function apiKeysRoutes(fastify: FastifyInstance) {
  // All routes require authentication
  fastify.addHook('onRequest', authenticate);

  // List all API keys for a project
  fastify.get('/:projectId/api-keys', async (request: any, reply) => {
    try {
      const { projectId } = projectIdSchema.parse(request.params);

      // Check if user has access to the project
      const project = await projectsService.getProjectById(projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(404).send({
          error: 'Project not found or access denied',
        });
      }

      const apiKeys = await apiKeysService.listProjectApiKeys(projectId);
      return reply.send({ apiKeys });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Invalid project ID format',
        });
      }

      throw error;
    }
  });

  // Create a new API key for a project
  fastify.post('/:projectId/api-keys', async (request: any, reply) => {
    try {
      const { projectId } = projectIdSchema.parse(request.params);
      const body = createApiKeySchema.parse(request.body);

      // Email verification gate (no-op unless REQUIRE_EMAIL_VERIFICATION=true):
      // without an API key nothing can be ingested.
      if (await emailVerificationService.isBlocked(request.user.id)) {
        return reply.status(403).send({ error: 'email_not_verified' });
      }
      // Terms gate (no-op unless the LOGTIDE_TERMS_* seam is active). Only key
      // creation is gated: existing keys keep ingesting.
      if (await termsAcceptanceService.isPending(request.user.id)) {
        return reply.status(403).send({ error: 'terms_not_accepted' });
      }

      // Check if user has access to the project
      const project = await projectsService.getProjectById(projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(404).send({
          error: 'Project not found or access denied',
        });
      }
      if (!(await organizationsService.isOwnerOrAdmin(project.organizationId, request.user.id))) {
        return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
      }

      const result = await withLimitLock(project.organizationId, 'apikeys.max', async () => {
        await context.runAsSystem('apikeys:create-limit-check', async () => {
          await context.with({ organizationId: project.organizationId }, async () => {
            const count = await apiKeysService.countKeysForOrg(project.organizationId);
            await assertWithinLimit('apikeys.max', count);
          });
        });

        return apiKeysService.createApiKey({
          projectId,
          name: body.name,
          type: body.type,
          allowedOrigins: body.allowedOrigins ?? null,
        });
      });

      await auditLogService.record({
        action: 'apikey.created',
        target: { type: 'api_key', id: result.id },
        organizationId: project.organizationId,
        metadata: { name: body.name, type: body.type, projectId },
      });

      return reply.status(201).send({
        id: result.id,
        apiKey: result.apiKey,
        keyPrefix: result.keyPrefix,
        type: body.type,
        message: 'API key created successfully. Save this key securely - it will not be shown again.',
      });
    } catch (error) {
      if (error instanceof CapabilityError) {
        throw error;
      }
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Validation error',
          details: error.issues,
        });
      }

      throw error;
    }
  });

  // Rename an API key or change its allowed origins
  fastify.patch('/:projectId/api-keys/:id', async (request: any, reply) => {
    try {
      const { projectId, id } = apiKeyIdSchema.parse(request.params);
      const { expected, ...body } = updateApiKeySchema.parse(request.body);

      const project = await projectsService.getProjectById(projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(404).send({ error: 'Project not found or access denied' });
      }
      if (!(await organizationsService.isOwnerOrAdmin(project.organizationId, request.user.id))) {
        return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
      }

      const result = await apiKeysService.updateApiKey(id, projectId, body, expected);
      if (result.status === 'not_found') {
        return reply.status(404).send({ error: 'API key not found' });
      }
      if (result.status === 'changed') {
        const { name, allowedOrigins } = result.current;
        return reply.status(409).send({
          error:
            'This key was changed since you opened it, so nothing was saved. ' +
            `Name now: "${name}". Allowed origins now: ${allowedOrigins?.join(', ') ?? 'any'}. ` +
            'Close this dialog and open it again to edit the current values.',
          current: result.current,
        });
      }

      await auditLogService.record({
        action: 'apikey.updated',
        target: { type: 'api_key', id },
        organizationId: project.organizationId,
        metadata: { projectId, ...body, previous: result.previous },
      });

      return reply.send({ success: true });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({ error: 'Validation error', details: error.issues });
      }
      throw error;
    }
  });

  // Revoke an API key
  fastify.delete('/:projectId/api-keys/:id', async (request: any, reply) => {
    try {
      const { projectId, id } = apiKeyIdSchema.parse(request.params);

      // Check if user has access to the project
      const project = await projectsService.getProjectById(projectId, request.user.id);
      if (!project || project.deletedAt) {
        return reply.status(404).send({
          error: 'Project not found or access denied',
        });
      }
      if (!(await organizationsService.isOwnerOrAdmin(project.organizationId, request.user.id))) {
        return reply.status(403).send({ error: ADMIN_ONLY_ERROR });
      }

      const deleted = await apiKeysService.deleteApiKey(id, projectId);

      if (!deleted) {
        return reply.status(404).send({
          error: 'API key not found',
        });
      }

      await auditLogService.record({
        action: 'apikey.revoked',
        target: { type: 'api_key', id },
        organizationId: project.organizationId,
        metadata: { projectId },
      });

      return reply.status(204).send();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.status(400).send({
          error: 'Invalid ID format',
        });
      }

      throw error;
    }
  });
}
