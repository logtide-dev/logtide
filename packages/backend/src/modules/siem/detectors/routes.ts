/** Detectors API. A child of siemRoutes: every request is authenticated. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SEVERITIES } from '@logtide/shared';
import { auditLogService } from '../../audit-log/service.js';
import { OrganizationsService } from '../../organizations/service.js';
import { testSummaries } from '../../sigma/rule-test-summary.js';
import { DETECTOR_KINDS } from './kinds.js';
import * as detectors from './service.js';
import { DetectorError, type DetectorRouteTools } from './types.js';

const organizationsService = new OrganizationsService();

const orgSchema = z.object({ organizationId: z.string().guid() });
const idSchema = z.object({ id: z.string().guid() });
const typeSchema = z.enum(['impossible_travel', 'log_volume']);

const fields = {
  name: z.string().trim().min(1).max(200),
  projectId: z.string().guid().nullable().optional(),
  severity: z.enum(SEVERITIES).optional(),
  opensIncident: z.boolean().optional(),
  channelIds: z.array(z.string().guid()).max(20).optional(),
  emailRecipients: z.array(z.string().email()).max(20).optional(),
  /** Checked by the kind of the detector. */
  config: z.record(z.string(), z.unknown()),
};
const createSchema = orgSchema.extend({ ...fields, type: typeSchema, state: z.enum(['draft', 'test']).optional() });
const patchSchema = orgSchema.extend({
  ...z.object(fields).partial().shape,
  state: z.enum(['draft', 'test', 'production', 'off']).optional(),
});
const previewSchema = orgSchema.extend({ type: typeSchema, projectId: fields.projectId, config: fields.config });

const READ = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
const WRITE = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
const PREVIEW = { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } };

export async function detectorRoutes(fastify: FastifyInstance): Promise<void> {
  const tools: DetectorRouteTools = {
    async allow(request, reply, organizationId, write = false) {
      const role = await organizationsService.getMemberRole(organizationId, request.user!.id);
      if (role === null) {
        await reply.status(403).send({ error: 'You are not a member of this organization' });
        return false;
      }
      if (write && role === 'member') {
        await reply.status(403).send({ error: 'Only organization owners and admins can change detectors' });
        return false;
      }
      return true;
    },
    audit: (request, organizationId, action, id, metadata = {}) =>
      auditLogService.record({
        action,
        target: { type: 'detector', id },
        organizationId,
        actor: { type: 'user', id: request.user!.id, label: request.user!.email },
        metadata,
      }),
    async answer(reply, run) {
      try {
        return await run();
      } catch (error) {
        if (!(error instanceof DetectorError)) throw error;
        return reply.status(error.statusCode).send({ error: error.message });
      }
    },
  };
  const { allow, audit, answer } = tools;

  const base = '/api/v1/siem/detectors';

  fastify.get(base, READ, async (request, reply) => {
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return reply.send({ detectors: await detectors.listDetectors(organizationId) });
  });

  fastify.post(`${base}/preview`, PREVIEW, async (request, reply) => {
    const { organizationId, type, ...input } = previewSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => reply.send(await detectors.previewDetector(organizationId, type, input)));
  });

  fastify.post(base, WRITE, async (request, reply) => {
    const { organizationId, type, ...input } = createSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      const detector = await detectors.createDetector(organizationId, type, input, request.user!.id);
      await audit(request, organizationId, 'detector.created', detector.id, {
        type,
        name: detector.name,
        state: detector.state,
      });
      return reply.status(201).send({ detector });
    });
  });

  fastify.get(`${base}/:id`, READ, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return answer(reply, async () => reply.send({ detector: await detectors.getDetector(organizationId, id) }));
  });

  /** What it found while in test: read before it goes to production. */
  fastify.get(`${base}/:id/test-summary`, READ, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    const [summary] = await testSummaries(organizationId, [id], 'detector');
    if (!summary) return reply.status(404).send({ error: 'Detector not found' });
    return reply.send({ summary });
  });

  fastify.patch(`${base}/:id`, WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId, ...patch } = patchSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      const detector = await detectors.updateDetector(organizationId, id, patch);
      await audit(request, organizationId, 'detector.updated', id, { fields: Object.keys(patch), state: detector.state });
      return reply.send({ detector });
    });
  });

  fastify.delete(`${base}/:id`, WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      await detectors.deleteDetector(organizationId, id);
      await audit(request, organizationId, 'detector.deleted', id);
      return reply.status(204).send();
    });
  });

  for (const kind of DETECTOR_KINDS) kind.routes?.(fastify, tools);
}
