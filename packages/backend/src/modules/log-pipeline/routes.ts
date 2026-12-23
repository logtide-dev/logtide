import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../auth/middleware.js';
import { OrganizationsService } from '../organizations/service.js';
import { RegexBusyError } from '../../utils/regex/match-run.js';
import { projectsService } from '../projects/service.js';
import { pipelineService } from './service.js';
import { previewRows } from './preview-rows.js';
import { parsePipelineYaml } from './yaml.js';
import type { Pipeline, PipelineStep } from './types.js';
import { stepsSchema } from './step-schema.js';
import { MAX_DESCRIPTION_LENGTH, MAX_YAML_LENGTH } from './limits.js';
import { keyByIp } from '../../utils/rate-limit-key.js';
import { PipelineExecutor } from './pipeline-executor.js';
import { auditLogService } from '../audit-log/service.js';
import { context } from '@logtide/shared/context';
import { assertWithinLimit } from '../../capabilities/enforce.js';
import { withLimitLockWhenCapped } from '../../capabilities/limit-lock.js';
import { CapabilityError } from '../../capabilities/errors.js';

const organizationsService = new OrganizationsService();

const createSchema = z.object({
  organizationId: z.string().guid(),
  projectId: z.string().guid().optional().nullable(),
  name: z.string().min(1).max(200),
  description: z.string().max(MAX_DESCRIPTION_LENGTH).optional(),
  enabled: z.boolean().optional(),
  steps: stepsSchema,
});

const updateSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(MAX_DESCRIPTION_LENGTH).optional(),
  enabled: z.boolean().optional(),
  steps: stepsSchema.optional(),
});

const previewSchema = z.object({
  organizationId: z.string().guid(),
  steps: stepsSchema,
  message: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const previewRowsSchema = z.object({
  organizationId: z.string().guid(),
  projectId: z.string().guid(),
  steps: stepsSchema,
  limit: z.number().int().min(1).max(50).default(20),
});

// Each run reads logs and runs the steps over them.
const PREVIEW_ROWS_RATE_LIMIT = {
  max: 20,
  timeWindow: '1 minute',
  // Per user, whatever session they use. Authentication runs before this.
  keyGenerator: (request: { user?: { id: string }; ip: string }) => `pipeline-preview:${request.user?.id ?? keyByIp(request)}`,
};

const parseYamlSchema = z.object({
  organizationId: z.string().guid(),
  yaml: z.string().min(1).max(MAX_YAML_LENGTH),
});

const importYamlSchema = z.object({
  organizationId: z.string().guid(),
  projectId: z.string().guid().optional().nullable(),
  yaml: z.string().min(1).max(MAX_YAML_LENGTH),
});

async function assertPipelineSlot(organizationId: string): Promise<void> {
  await context.runAsSystem('pipelines:create-limit-check', async () => {
    await context.with({ organizationId }, async () => {
      const count = await pipelineService.countForOrg(organizationId);
      await assertWithinLimit('pipelines.max', count);
    });
  });
}

/** A project scope from the body must be a project of the organization. */
async function projectInOrg(projectId: string | null | undefined, organizationId: string): Promise<boolean> {
  if (!projectId) return true;
  return projectsService.projectBelongsToOrg(projectId, organizationId);
}

async function withFailures(pipelines: Pipeline[], organizationId: string) {
  const { byPipeline, unreadableLogs } = await pipelineService.failures24h(organizationId);
  return {
    pipelines: pipelines.map((pipeline) => ({
      ...pipeline,
      failures24h: byPipeline.get(pipeline.id) ?? { error: 0, timeout: 0, overload: 0 },
    })),
    unreadableLogs24h: unreadableLogs,
  };
}

async function checkMembership(userId: string, orgId: string): Promise<boolean> {
  const orgs = await organizationsService.getUserOrganizations(userId);
  return orgs.some((o) => o.id === orgId);
}

export async function pipelineRoutes(fastify: FastifyInstance) {
  fastify.addHook('onRequest', authenticate);

  // List pipelines for org
  fastify.get('/', async (request: any, reply) => {
    const orgId = (request.query as any).organizationId as string;
    if (!orgId) return reply.status(400).send({ error: 'organizationId required' });
    if (!await checkMembership(request.user.id, orgId)) return reply.status(403).send({ error: 'Forbidden' });
    const pipelines = await pipelineService.listForOrg(orgId);
    return reply.send(await withFailures(pipelines, orgId));
  });

  // Preview (before /:id routes to avoid conflict)
  fastify.post('/preview', async (request: any, reply) => {
    try {
      const orgIdFromQuery = (request.query as any).organizationId;
      const body = previewSchema.parse({ organizationId: orgIdFromQuery, ...request.body });
      if (!await checkMembership(request.user.id, body.organizationId)) return reply.status(403).send({ error: 'Forbidden' });
      const logEntry = { id: '', time: new Date(), message: body.message, metadata: body.metadata ?? null };
      const result = await PipelineExecutor.execute(logEntry, body.steps as any, { organizationId: body.organizationId });
      return reply.send(result);
    } catch (e) {
      if (e instanceof z.ZodError) return reply.status(400).send({ error: 'Validation error', details: e.issues });
      throw e;
    }
  });

  // What the steps would do to the latest logs of a project. Members can use it.
  fastify.post('/preview-rows', { config: { rateLimit: PREVIEW_ROWS_RATE_LIMIT } }, async (request: any, reply) => {
    try {
      const orgIdFromQuery = (request.query as any).organizationId;
      const body = previewRowsSchema.parse({ organizationId: orgIdFromQuery, ...request.body });
      const { organizationId, projectId, limit } = body;
      if (!await checkMembership(request.user.id, organizationId)) return reply.status(403).send({ error: 'Forbidden' });
      if (!await projectInOrg(projectId, organizationId)) return reply.status(404).send({ error: 'Project not found' });
      const preview = () =>
        context.with({ organizationId, projectId }, () =>
          previewRows({ organizationId, projectId, steps: body.steps as PipelineStep[], limit })
        );
      // Without the context plugin there is nothing to patch.
      const result = context.currentOrNull()
        ? await preview()
        : await context.runAsSystem('pipelines:preview-rows', preview);
      return reply.send(result);
    } catch (e) {
      if (e instanceof z.ZodError) return reply.status(400).send({ error: 'Validation error', details: e.issues });
      if (e instanceof RegexBusyError) return reply.status(503).send({ error: e.message });
      throw e;
    }
  });

  // What a YAML file holds, to load it into the edit form. Writes nothing.
  fastify.post('/parse-yaml', async (request: any, reply) => {
    try {
      const orgIdFromQuery = (request.query as any).organizationId;
      const body = parseYamlSchema.parse({ organizationId: orgIdFromQuery, ...request.body });
      if (!await checkMembership(request.user.id, body.organizationId)) return reply.status(403).send({ error: 'Forbidden' });
      if (!await organizationsService.isOwnerOrAdmin(body.organizationId, request.user.id)) return reply.status(403).send({ error: 'Only organization owners and admins can change log pipelines' });
      const { name, description, steps } = parsePipelineYaml(body.yaml);
      return reply.send({ name, description, steps });
    } catch (e) {
      if (e instanceof z.ZodError) return reply.status(400).send({ error: 'Validation error', details: e.issues });
      if (e instanceof Error) return reply.status(400).send({ error: e.message });
      throw e;
    }
  });

  // YAML import
  fastify.post('/import-yaml', async (request: any, reply) => {
    try {
      const orgIdFromQuery = (request.query as any).organizationId;
      const body = importYamlSchema.parse({ organizationId: orgIdFromQuery, ...request.body });
      if (!await checkMembership(request.user.id, body.organizationId)) return reply.status(403).send({ error: 'Forbidden' });
      if (!await organizationsService.isOwnerOrAdmin(body.organizationId, request.user.id)) return reply.status(403).send({ error: 'Only organization owners and admins can change log pipelines' });
      if (!await projectInOrg(body.projectId, body.organizationId)) return reply.status(404).send({ error: 'Project not found' });
      const scope = body.projectId ?? null;
      const pipeline = await withLimitLockWhenCapped(body.organizationId, 'pipelines.max', async () => {
        // A replacement of an existing scope adds 0, a new scope adds 1.
        if (!(await pipelineService.existsForScope(body.organizationId, scope))) {
          await assertPipelineSlot(body.organizationId);
        }
        return pipelineService.importFromYaml(body.yaml, body.organizationId, scope);
      });
      await auditLogService.record({
        action: 'pipeline.imported',
        target: { type: 'log_pipeline', id: pipeline.id },
        organizationId: body.organizationId,
        metadata: { name: pipeline.name, projectId: pipeline.projectId ?? null },
      });
      return reply.status(201).send({ pipeline });
    } catch (e) {
      if (e instanceof CapabilityError) throw e;
      if (e instanceof z.ZodError) return reply.status(400).send({ error: 'Validation error', details: e.issues });
      if (e instanceof Error) return reply.status(400).send({ error: e.message });
      throw e;
    }
  });

  // Create pipeline
  fastify.post('/', async (request: any, reply) => {
    try {
      const orgIdFromQuery = (request.query as any).organizationId;
      const body = createSchema.parse({ organizationId: orgIdFromQuery, ...request.body });
      if (!await checkMembership(request.user.id, body.organizationId)) return reply.status(403).send({ error: 'Forbidden' });
      if (!await organizationsService.isOwnerOrAdmin(body.organizationId, request.user.id)) return reply.status(403).send({ error: 'Only organization owners and admins can change log pipelines' });
      if (!await projectInOrg(body.projectId, body.organizationId)) return reply.status(404).send({ error: 'Project not found' });
      const pipeline = await withLimitLockWhenCapped(body.organizationId, 'pipelines.max', async () => {
        await assertPipelineSlot(body.organizationId);
        return pipelineService.create(body as any);
      });
      await auditLogService.record({
        action: 'pipeline.created',
        target: { type: 'log_pipeline', id: pipeline.id },
        organizationId: body.organizationId,
        metadata: { name: pipeline.name, projectId: pipeline.projectId ?? null },
      });
      return reply.status(201).send({ pipeline });
    } catch (e) {
      if (e instanceof CapabilityError) throw e;
      if (e instanceof z.ZodError) return reply.status(400).send({ error: 'Validation error', details: e.issues });
      if (e instanceof Error && e.message.includes('unique')) return reply.status(409).send({ error: 'A pipeline already exists for this project/org scope.' });
      throw e;
    }
  });

  // Get pipeline by ID
  fastify.get('/:id', async (request: any, reply) => {
    const orgId = (request.query as any).organizationId as string;
    if (!orgId) return reply.status(400).send({ error: 'organizationId required' });
    if (!await checkMembership(request.user.id, orgId)) return reply.status(403).send({ error: 'Forbidden' });
    const pipeline = await pipelineService.getById((request.params as any).id, orgId);
    if (!pipeline) return reply.status(404).send({ error: 'Not found' });
    const { pipelines: [withCounts] } = await withFailures([pipeline], orgId);
    return reply.send({ pipeline: withCounts });
  });

  // Update pipeline
  fastify.put('/:id', async (request: any, reply) => {
    try {
      const orgId = (request.query as any).organizationId as string;
      if (!orgId) return reply.status(400).send({ error: 'organizationId required' });
      if (!await checkMembership(request.user.id, orgId)) return reply.status(403).send({ error: 'Forbidden' });
      if (!await organizationsService.isOwnerOrAdmin(orgId, request.user.id)) return reply.status(403).send({ error: 'Only organization owners and admins can change log pipelines' });
      const body = updateSchema.parse(request.body);
      const pipeline = await pipelineService.update((request.params as any).id, orgId, body as any);
      await auditLogService.record({
        action: 'pipeline.updated',
        target: { type: 'log_pipeline', id: pipeline.id },
        organizationId: orgId,
        metadata: { name: pipeline.name, projectId: pipeline.projectId ?? null },
      });
      return reply.send({ pipeline });
    } catch (e) {
      if (e instanceof z.ZodError) return reply.status(400).send({ error: 'Validation error', details: e.issues });
      throw e;
    }
  });

  // Delete pipeline
  fastify.delete('/:id', async (request: any, reply) => {
    const orgId = (request.query as any).organizationId as string;
    if (!orgId) return reply.status(400).send({ error: 'organizationId required' });
    if (!await checkMembership(request.user.id, orgId)) return reply.status(403).send({ error: 'Forbidden' });
    if (!await organizationsService.isOwnerOrAdmin(orgId, request.user.id)) return reply.status(403).send({ error: 'Only organization owners and admins can change log pipelines' });
    const pipelineId = (request.params as any).id as string;
    await pipelineService.delete(pipelineId, orgId);
    await auditLogService.record({
      action: 'pipeline.deleted',
      target: { type: 'log_pipeline', id: pipelineId },
      organizationId: orgId,
    });
    return reply.status(204).send();
  });
}
