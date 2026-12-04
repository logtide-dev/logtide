import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { createAccessTokenSchema, type CreateAccessTokenInput } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { accessTokensService } from './service.js';
import { authenticate } from '../auth/middleware.js';
import { verifyProjectAccess } from '../auth/verify-project-access.js';
import { OrganizationsService } from '../organizations/service.js';
import { auditLogService } from '../audit-log/index.js';
import { emailVerificationService } from '../users/email-verification.js';
import { termsAcceptanceService } from '../users/terms.js';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { CapabilityError } from '../../capabilities/errors.js';
import { db } from '../../database/connection.js';

const organizationsService = new OrganizationsService();

const orgParamsSchema = z.object({
  organizationId: z.string().guid('Invalid organization ID format'),
});

const tokenParamsSchema = z.object({
  id: z.string().guid('Invalid access token ID format'),
});

const orgTokenParamsSchema = orgParamsSchema.extend({
  id: z.string().guid('Invalid access token ID format'),
});

const INVALID_PROJECTS = { error: 'Invalid project selection' };

function handleError(error: unknown, reply: FastifyReply) {
  if (error instanceof CapabilityError) throw error;
  if (error instanceof z.ZodError) {
    return reply.status(400).send({ error: 'Validation error', details: error.issues });
  }
  throw error;
}

/**
 * Every selected project must be reachable by the future owner. The service
 * stores ids as given, so this is the write-side guard. A miss never names the id.
 */
async function projectsAreValid(
  input: CreateAccessTokenInput,
  owner: { type: 'organization'; organizationId: string } | { type: 'user'; userId: string },
): Promise<boolean> {
  if (input.allProjects) return true;
  const ids = [...new Set(input.projectIds)];

  if (owner.type === 'organization') {
    const rows = await db
      .selectFrom('projects')
      .select('id')
      .where('organization_id', '=', owner.organizationId)
      .where('deleted_at', 'is', null)
      .where('id', 'in', ids)
      .execute();
    return rows.length === ids.length;
  }

  // verifyProjectAccess ignores soft deletes, so live projects are checked first.
  const live = await db
    .selectFrom('projects')
    .select('id')
    // tenant-scope-ok: liveness check only, membership is verified right after by verifyProjectAccess
    .where('deleted_at', 'is', null)
    .where('id', 'in', ids)
    .execute();
  if (live.length !== ids.length) return false;

  const results = await Promise.all(ids.map((id) => verifyProjectAccess(id, owner.userId)));
  return results.every(Boolean);
}

/** Creation gates shared with API key creation. Returns true when a response was sent. */
async function sendIfGated(userId: string, reply: FastifyReply): Promise<boolean> {
  if (await emailVerificationService.isBlocked(userId)) {
    await reply.status(403).send({ error: 'email_not_verified' });
    return true;
  }
  if (await termsAcceptanceService.isPending(userId)) {
    await reply.status(403).send({ error: 'terms_not_accepted' });
    return true;
  }
  return false;
}

/** Non-member: 404, plain member: 403. Returns true when a response was sent. */
async function sendIfNotOrgAdmin(organizationId: string, userId: string, reply: FastifyReply): Promise<boolean> {
  const role = await organizationsService.getMemberRole(organizationId, userId);
  if (!role) {
    await reply.status(404).send({ error: 'Organization not found' });
    return true;
  }
  if (role !== 'owner' && role !== 'admin') {
    await reply.status(403).send({ error: 'Only organization owners and admins can manage access tokens' });
    return true;
  }
  return false;
}

function auditMetadata(
  name: string,
  ownerType: string,
  input: Pick<CreateAccessTokenInput, 'scopes' | 'writeScopes' | 'allProjects' | 'projectIds'>,
) {
  return {
    name,
    ownerType,
    scopes: input.scopes,
    writeScopes: input.writeScopes,
    allProjects: input.allProjects,
    projectCount: input.allProjects ? 0 : new Set(input.projectIds).size,
  };
}

export async function accessTokensRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', authenticate);

  // Personal tokens

  fastify.get('/', async (request: any, reply) => {
    const tokens = await accessTokensService.listForUser(request.user.id);
    return reply.send({ tokens });
  });

  fastify.post('/', async (request: any, reply) => {
    try {
      const input = createAccessTokenSchema.parse(request.body);
      const userId: string = request.user.id;

      if (await sendIfGated(userId, reply)) return;

      if (!(await projectsAreValid(input, { type: 'user', userId }))) {
        return reply.status(400).send(INVALID_PROJECTS);
      }

      const { token, record } = await accessTokensService.create({
        ownerType: 'user',
        organizationId: null,
        userId,
        createdBy: userId,
        name: input.name,
        scopes: input.scopes,
        writeScopes: input.writeScopes,
        allProjects: input.allProjects,
        projectIds: input.projectIds,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
      });

      await auditLogService.record({
        action: 'accesstoken.created',
        target: { type: 'access_token', id: record.id },
        organizationId: null,
        metadata: auditMetadata(input.name, 'user', input),
      });

      return reply.status(201).send({ token, record });
    } catch (error) {
      return handleError(error, reply);
    }
  });

  fastify.delete('/:id', async (request: any, reply) => {
    try {
      const { id } = tokenParamsSchema.parse(request.params);
      const revoked = await accessTokensService.revokeForUser(id, request.user.id);
      if (!revoked) return reply.status(404).send({ error: 'Access token not found' });

      await auditLogService.record({
        action: 'accesstoken.revoked',
        target: { type: 'access_token', id },
        organizationId: null,
        metadata: { ownerType: 'user' },
      });
      return reply.status(204).send();
    } catch (error) {
      return handleError(error, reply);
    }
  });

  // Organization tokens

  fastify.get('/organizations/:organizationId', async (request: any, reply) => {
    try {
      const { organizationId } = orgParamsSchema.parse(request.params);
      if (await sendIfNotOrgAdmin(organizationId, request.user.id, reply)) return;

      const tokens = await accessTokensService.listForOrganization(organizationId);
      return reply.send({ tokens });
    } catch (error) {
      return handleError(error, reply);
    }
  });

  fastify.post('/organizations/:organizationId', async (request: any, reply) => {
    try {
      const { organizationId } = orgParamsSchema.parse(request.params);
      const input = createAccessTokenSchema.parse(request.body);
      const userId: string = request.user.id;

      if (await sendIfNotOrgAdmin(organizationId, userId, reply)) return;
      if (await sendIfGated(userId, reply)) return;

      if (!(await projectsAreValid(input, { type: 'organization', organizationId }))) {
        return reply.status(400).send(INVALID_PROJECTS);
      }

      const result = await withLimitLock(organizationId, 'access_tokens.max', async () => {
        await context.runAsSystem('access-tokens:create-limit-check', async () => {
          await context.with({ organizationId }, async () => {
            const count = await accessTokensService.countForOrganization(organizationId);
            await assertWithinLimit('access_tokens.max', count);
          });
        });

        return accessTokensService.create({
          ownerType: 'organization',
          organizationId,
          userId: null,
          createdBy: userId,
          name: input.name,
          scopes: input.scopes,
          writeScopes: input.writeScopes,
          allProjects: input.allProjects,
          projectIds: input.projectIds,
          expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        });
      });

      await auditLogService.record({
        action: 'accesstoken.created',
        target: { type: 'access_token', id: result.record.id },
        organizationId,
        metadata: auditMetadata(input.name, 'organization', input),
      });

      return reply.status(201).send({ token: result.token, record: result.record });
    } catch (error) {
      return handleError(error, reply);
    }
  });

  fastify.delete('/organizations/:organizationId/:id', async (request: any, reply) => {
    try {
      const { organizationId, id } = orgTokenParamsSchema.parse(request.params);
      if (await sendIfNotOrgAdmin(organizationId, request.user.id, reply)) return;

      const revoked = await accessTokensService.revokeForOrganization(id, organizationId);
      if (!revoked) return reply.status(404).send({ error: 'Access token not found' });

      await auditLogService.record({
        action: 'accesstoken.revoked',
        target: { type: 'access_token', id },
        organizationId,
        metadata: { ownerType: 'organization' },
      });
      return reply.status(204).send();
    } catch (error) {
      return handleError(error, reply);
    }
  });
}
