import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuditAction } from '../../audit-log/actions.js';
import { auditLogService } from '../../audit-log/service.js';
import { OrganizationsService } from '../../organizations/service.js';
import { getSyncChange, listSyncChanges } from '../sync-results.js';
import { encryptionAvailable } from './credentials.js';
import { repositoryService } from './repository-service.js';
import { SourceRequestError } from './request-error.js';
import { createRepositoryBody, updateRepositoryBody, updateSigmaHQBody } from './request-schemas.js';
import { decideRun, requestCheck } from './runs.js';
import { sigmahqRow, sigmahqView, updateSigmaHQ } from './sigmahq-source.js';

const organizationsService = new OrganizationsService();

const organizationId = z.string().guid();
const orgOnly = z.object({ organizationId });
const idParams = z.object({ id: z.string().guid() });
const runParams = z.object({ runId: z.string().guid() });
const changeParams = runParams.extend({ changeId: z.string().regex(/^\d{1,18}$/) });
const removeQuery = orgOnly.extend({ rules: z.enum(['keep', 'delete']).default('keep') });
const changesQuery = orgOnly.extend({
  kind: z.enum(['added', 'changed', 'moved', 'removed', 'invalid']).optional(),
  search: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const write = (max: number) => ({ config: { rateLimit: { max, timeWindow: '1 minute' } } });

/**
 * Sources of rules: git repositories, SigmaHQ and what their synchronizations
 * change. Members can see them, owners and admins manage them. Registered inside
 * `sigmaRoutes`, so it inherits the `authenticate` hook.
 */
export async function ruleSourceRoutes(fastify: FastifyInstance) {
  async function authorize(request: FastifyRequest, organization: string, role: 'member' | 'admin'): Promise<string> {
    const user = (request as any).user as { id: string };
    const organizations = await organizationsService.getUserOrganizations(user.id);
    if (!organizations.some((o) => o.id === organization)) {
      throw new Denied('User is not a member of this organization');
    }
    if (role === 'admin' && !(await organizationsService.isOwnerOrAdmin(organization, user.id))) {
      throw new Denied('Only organization owners and admins can manage the sources of rules');
    }
    return user.id;
  }

  const handled =
    (run: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        return await reply.send(await run(request, reply));
      } catch (error) {
        if (error instanceof Denied) return reply.code(403).send({ error: error.message });
        if (error instanceof SourceRequestError) return reply.code(error.statusCode).send({ error: error.message });
        // CapabilityError and validation errors have their own answer.
        throw error;
      }
    };

  const audit = (request: FastifyRequest, action: AuditAction, organization: string, id: string | null, metadata: Record<string, unknown>) => {
    const user = (request as any).user as { id: string; email?: string };
    return auditLogService.record({
      action,
      target: { type: 'rule_source', id },
      organizationId: organization,
      actor: { type: 'user', id: user.id, label: user.email ?? null },
      metadata,
    });
  };

  // -------------------------------------------------------------------------
  // Repositories
  // -------------------------------------------------------------------------

  fastify.get('/api/v1/sigma/repositories', handled(async (request) => {
    const query = orgOnly.parse(request.query);
    await authorize(request, query.organizationId, 'member');
    return {
      repositories: await repositoryService.list(query.organizationId),
      // Without a key a private repository cannot be connected.
      encryptionAvailable: encryptionAvailable(),
    };
  }));

  fastify.post('/api/v1/sigma/repositories', write(10), handled(async (request, reply) => {
    const body = createRepositoryBody.parse(request.body);
    const userId = await authorize(request, body.organizationId, 'admin');
    const repository = await repositoryService.create(body.organizationId, userId, body);
    await audit(request, 'rulesource.created', body.organizationId, repository.id, {
      name: repository.name, url: repository.url, branch: repository.branch, folder: repository.folder,
      updateMode: repository.updateMode, initialState: repository.initialState, private: repository.credentials !== null,
    });
    reply.code(201);
    return { repository };
  }));

  fastify.get('/api/v1/sigma/repositories/:id', handled(async (request) => {
    const { id } = idParams.parse(request.params);
    const query = orgOnly.parse(request.query);
    await authorize(request, query.organizationId, 'member');
    return { repository: await repositoryService.get(query.organizationId, id) };
  }));

  fastify.patch('/api/v1/sigma/repositories/:id', write(20), handled(async (request) => {
    const { id } = idParams.parse(request.params);
    const { organizationId: organization, ...changes } = updateRepositoryBody.parse(request.body);
    await authorize(request, organization, 'admin');
    const repository = await repositoryService.update(organization, id, changes);
    const { token, username, ...shown } = changes;
    await audit(request, 'rulesource.updated', organization, id, {
      name: repository.name, ...shown, ...(token !== undefined || username !== undefined ? { credentials: 'changed' } : {}),
    });
    return { repository };
  }));

  fastify.delete('/api/v1/sigma/repositories/:id', handled(async (request) => {
    const { id } = idParams.parse(request.params);
    const query = removeQuery.parse(request.query);
    const userId = await authorize(request, query.organizationId, 'admin');
    const removed = await repositoryService.remove(query.organizationId, id, query.rules, userId);
    await audit(request, 'rulesource.deleted', query.organizationId, id, { name: removed.name, rules: query.rules, count: removed.rules });
    return { success: true, rules: removed.rules };
  }));

  /** 202: the worker starts it within seconds, `syncing` and the runs tell how it goes. */
  fastify.post('/api/v1/sigma/repositories/:id/sync', write(10), handled(async (request, reply) => {
    const { id } = idParams.parse(request.params);
    const body = orgOnly.parse(request.body);
    await authorize(request, body.organizationId, 'admin');
    await repositoryService.requestSync(body.organizationId, id);
    await audit(request, 'rulesource.sync_requested', body.organizationId, id, {});
    reply.code(202);
    return { repository: await repositoryService.get(body.organizationId, id) };
  }));

  // -------------------------------------------------------------------------
  // SigmaHQ
  // -------------------------------------------------------------------------

  fastify.get('/api/v1/sigma/sigmahq', handled(async (request) => {
    const query = orgOnly.parse(request.query);
    await authorize(request, query.organizationId, 'member');
    return { sigmahq: await sigmahqView(query.organizationId) };
  }));

  fastify.patch('/api/v1/sigma/sigmahq', write(20), handled(async (request) => {
    const { organizationId: organization, ...changes } = updateSigmaHQBody.parse(request.body);
    await authorize(request, organization, 'admin');
    await updateSigmaHQ(organization, changes);
    const { id } = await sigmahqRow(organization);
    await audit(request, 'rulesource.updated', organization, id, { name: 'SigmaHQ', ...changes });
    return { sigmahq: await sigmahqView(organization) };
  }));

  fastify.post('/api/v1/sigma/sigmahq/sync', write(10), handled(async (request, reply) => {
    const body = orgOnly.parse(request.body);
    await authorize(request, body.organizationId, 'admin');
    const row = await sigmahqRow(body.organizationId);
    if (!row.enabled) throw new SourceRequestError(409, 'SigmaHQ updates are paused. Resume them first.');
    await requestCheck(row);
    await audit(request, 'rulesource.sync_requested', body.organizationId, row.id, { name: 'SigmaHQ' });
    reply.code(202);
    return { sigmahq: await sigmahqView(body.organizationId) };
  }));

  // -------------------------------------------------------------------------
  // Changes of a synchronization. The runs are listed by GET /sigma/sync/runs.
  // -------------------------------------------------------------------------

  fastify.get('/api/v1/sigma/sync/runs/:runId/changes', handled(async (request) => {
    const { runId } = runParams.parse(request.params);
    const query = changesQuery.parse(request.query);
    await authorize(request, query.organizationId, 'member');
    return listSyncChanges({ ...query, runId });
  }));

  fastify.get('/api/v1/sigma/sync/runs/:runId/changes/:changeId', handled(async (request, reply) => {
    const params = changeParams.parse(request.params);
    const query = orgOnly.parse(request.query);
    await authorize(request, query.organizationId, 'member');
    const change = await getSyncChange({ ...query, ...params });
    if (change) return { change };
    reply.code(404);
    return { error: 'Change not found' };
  }));

  for (const [verb, accept] of [['accept', true], ['dismiss', false]] as const) {
    fastify.post(`/api/v1/sigma/sync/runs/:runId/${verb}`, write(20), handled(async (request, reply) => {
      const { runId } = runParams.parse(request.params);
      const body = orgOnly.parse(request.body);
      const userId = await authorize(request, body.organizationId, 'admin');
      const decided = await decideRun(body.organizationId, runId, userId, accept);
      if (decided === null) throw new SourceRequestError(404, 'Synchronization not found');
      if (decided === 'decided') throw new SourceRequestError(409, 'These changes no longer wait for a decision');
      if (decided === 'paused') throw new SourceRequestError(409, 'The source is paused. Resume it first.');
      await audit(request, accept ? 'rulesource.changes_accepted' : 'rulesource.changes_dismissed', body.organizationId, decided.sourceId, {
        name: decided.name, runId, commit: decided.commit,
      });
      // The worker applies them within seconds.
      if (accept) reply.code(202);
      return { success: true };
    }));
  }
}

class Denied extends Error {}
