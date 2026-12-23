/**
 * Integrations API, owner and admin only.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../auth/middleware.js';
import { asSignedInUser } from './actor.js';
import { OrganizationsService } from '../organizations/service.js';
import { encryptionAvailable } from '../../utils/secret-box.js';
import { IntegrationError, integrationsService } from './service.js';

const organizationsService = new OrganizationsService();

const uuid = z.string().guid();
const name = z.string().trim().min(1).max(100);
const token = z.string().max(1000);

const createSchema = z.object({
  organizationId: uuid,
  name,
  credentials: z.discriminatedUnion('provider', [
    z.object({ provider: z.literal('github'), token }),
    z.object({ provider: z.literal('linear'), apiKey: token }),
    z.object({ provider: z.literal('jira'), site: z.string().max(300), email: z.string().max(320), token }),
  ]),
});

const updateSchema = z.object({
  organizationId: uuid,
  name: name.optional(),
  credentials: z.object({ token: token.optional(), apiKey: token.optional(), email: z.string().max(320).optional() }).optional(),
});

export const destinationSchema = z.object({
  organizationId: uuid,
  integrationId: uuid,
  destinationId: z.string().min(1).max(300),
  issueTypeId: z.string().max(40).optional(),
  labels: z
    .array(z.string().trim().min(1).max(50))
    .max(10)
    .default([]),
});

const orgQuery = z.object({ organizationId: uuid });
const idParams = z.object({ id: uuid });
const projectParams = z.object({ projectId: uuid });

type Handler = (request: FastifyRequest, reply: FastifyReply, organizationId: string) => Promise<unknown>;

/** Owner or admin of the organization named in the query or body, and errors in plain words. */
function admin(handler: Handler) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const source = request.method === 'GET' || request.method === 'DELETE' ? request.query : request.body;
      const { organizationId } = orgQuery.parse(source);
      if (!request.user || !(await organizationsService.isOwnerOrAdmin(organizationId, request.user.id))) {
        return reply.status(403).send({ error: 'Only owners and admins can manage integrations' });
      }
      return await asSignedInUser(request, () => handler(request, reply, organizationId));
    } catch (error) {
      if (error instanceof IntegrationError) {
        return reply.status(error.statusCode).send({ error: error.message, ...error.details });
      }
      if (error instanceof z.ZodError) {
        return reply.status(400).send({ error: 'Validation error', details: error.issues });
      }
      // The message only: a database error object can quote the whole row.
      console.error('Integrations request failed:', error instanceof Error ? error.message : 'unknown error');
      return reply.status(500).send({ error: 'The request failed' });
    }
  };
}

/** Saving a token calls the tracker: keep it from being used to try tokens. */
const limited = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

export async function integrationsRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', authenticate);

  fastify.get(
    '/',
    admin(async (_request, _reply, organizationId) => ({
      integrations: await integrationsService.list(organizationId),
      destinations: await integrationsService.listProjectDestinations(organizationId),
      encryptionAvailable: encryptionAvailable(),
    }))
  );

  fastify.post(
    '/',
    limited,
    admin(async (request, reply, organizationId) => {
      const body = createSchema.parse(request.body);
      const integration = await integrationsService.create(organizationId, request.user!.id, body);
      return reply.status(201).send({ integration });
    })
  );

  fastify.put(
    '/:id',
    limited,
    admin(async (request, _reply, organizationId) => {
      const { id } = idParams.parse(request.params);
      const body = updateSchema.parse(request.body);
      return { integration: await integrationsService.update(organizationId, id, body) };
    })
  );

  fastify.delete(
    '/:id',
    admin(async (request, reply, organizationId) => {
      const { id } = idParams.parse(request.params);
      await integrationsService.remove(organizationId, id);
      return reply.status(204).send();
    })
  );

  fastify.get(
    '/:id/destinations',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    admin(async (request, _reply, organizationId) => {
      const { id } = idParams.parse(request.params);
      const { search } = z.object({ search: z.string().max(100).default('') }).parse(request.query);
      return { destinations: await integrationsService.searchDestinations(organizationId, id, search) };
    })
  );

  fastify.get(
    '/:id/issue-types',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    admin(async (request, _reply, organizationId) => {
      const { id } = idParams.parse(request.params);
      const { destinationId } = z.object({ destinationId: z.string().min(1).max(40) }).parse(request.query);
      return { issueTypes: await integrationsService.listIssueTypes(organizationId, id, destinationId) };
    })
  );

  fastify.put(
    '/project-destinations/:projectId',
    limited,
    admin(async (request, _reply, organizationId) => {
      const { projectId } = projectParams.parse(request.params);
      const body = destinationSchema.parse(request.body);
      return { destination: await integrationsService.setProjectDestination(organizationId, projectId, body) };
    })
  );

  fastify.delete(
    '/project-destinations/:projectId',
    admin(async (request, reply, organizationId) => {
      const { projectId } = projectParams.parse(request.params);
      await integrationsService.removeProjectDestination(organizationId, projectId);
      return reply.status(204).send();
    })
  );
}
