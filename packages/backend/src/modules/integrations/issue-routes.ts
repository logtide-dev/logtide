/**
 * The issue of an error group, for every member of the organization. Registered
 * inside the exception routes, which authenticate the session.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { assertCapabilityForOrg } from '../../capabilities/index.js';
import { CapabilityError } from '../../capabilities/errors.js';
import { checkOrganizationMembership } from '../exceptions/route-helpers.js';
import { asSignedInUser } from './actor.js';
import { errorIssuesService } from './error-issues.js';
import { MAX_BODY } from './issue-text.js';
import { IntegrationError } from './service.js';

const uuid = z.string().guid();
const params = z.object({ id: uuid });
const orgQuery = z.object({ organizationId: uuid });

// Nothing is trimmed or rewritten: what was shown is what is sent.
const createSchema = z.object({
  organizationId: uuid,
  title: z
    .string()
    .max(255)
    // eslint-disable-next-line no-control-regex
    .refine((t) => t.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(t), 'The title must be one line of text'),
  body: z.string().max(MAX_BODY),
  integrationId: uuid,
  destinationId: z.string().min(1).max(300),
  labels: z.array(z.string().max(50)).max(10),
  issueTypeId: z.string().max(40).nullable(),
  isPublic: z.boolean().nullable(),
  attempt: uuid.optional(),
});
const linkSchema = z.object({ organizationId: uuid, url: z.string().trim().min(1).max(500) });

type Handler = (request: any, reply: FastifyReply, organizationId: string, groupId: string) => Promise<unknown>;

function member(handler: Handler) {
  return async (request: any, reply: FastifyReply) => {
    try {
      const { id } = params.parse(request.params);
      // A link has a body, everything else names the organization in the query or body.
      const { organizationId } = orgQuery.parse(request.method === 'POST' ? request.body : request.query);
      if (!(await checkOrganizationMembership(request.user.id, organizationId))) {
        return reply.status(403).send({ error: 'You are not a member of this organization' });
      }
      await assertCapabilityForOrg(organizationId, 'errors.enabled');
      return await asSignedInUser(request, () => handler(request, reply, organizationId, id));
    } catch (error) {
      if (error instanceof CapabilityError) throw error;
      if (error instanceof IntegrationError) {
        return reply.status(error.statusCode).send({ error: error.message, ...error.details });
      }
      if (error instanceof z.ZodError) {
        return reply.status(400).send({ error: 'Validation error', details: error.issues });
      }
      // The message only: a database error object can quote the whole row.
      console.error('Issue request failed:', error instanceof Error ? error.message : 'unknown error');
      return reply.status(500).send({ error: 'The request failed' });
    }
  };
}

const limit = (max: number) => ({ config: { rateLimit: { max, timeWindow: '1 minute' } } });

export async function errorIssueRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/v1/error-groups/:id/issue',
    limit(120),
    member(async (_request, _reply, organizationId, groupId) => ({
      issue: await errorIssuesService.get(organizationId, groupId),
    }))
  );

  fastify.get(
    '/api/v1/error-groups/:id/issue-draft',
    limit(30),
    member(async (_request, _reply, organizationId, groupId) => errorIssuesService.draft(organizationId, groupId))
  );

  /** Create an issue from the text in the body, or link the one at `url`. */
  fastify.post(
    '/api/v1/error-groups/:id/issue',
    limit(10),
    member(async (request, reply, organizationId, groupId) => {
      if (typeof request.body?.url === 'string') {
        const { url } = linkSchema.parse(request.body);
        const issue = await errorIssuesService.link(organizationId, request.user.id, groupId, url);
        return reply.status(201).send({ issue });
      }
      const input = createSchema.parse(request.body);
      const outcome = await errorIssuesService.create(organizationId, request.user.id, groupId, input);
      if (outcome.kind === 'rejected') return reply.status(422).send({ error: outcome.error });
      if (outcome.kind === 'unsaved') return reply.status(202).send({ issue: outcome.issue, error: outcome.error });
      if (outcome.kind === 'unknown') return reply.status(202).send({ issue: outcome.issue, error: outcome.error });
      return reply.status(201).send({ issue: outcome.issue });
    })
  );

  fastify.delete(
    '/api/v1/error-groups/:id/issue',
    limit(30),
    member(async (_request, reply, organizationId, groupId) => {
      await errorIssuesService.unlink(organizationId, groupId);
      return reply.status(204).send();
    })
  );
}
