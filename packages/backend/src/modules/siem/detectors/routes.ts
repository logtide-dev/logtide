/** Detectors API. A child of siemRoutes: every request is authenticated. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { SEVERITIES } from '@logtide/shared';
import { auditLogService } from '../../audit-log/service.js';
import type { AuditAction } from '../../audit-log/actions.js';
import { OrganizationsService } from '../../organizations/service.js';
import * as detectors from './service.js';
import { SIGN_IN_DEFINITIONS } from './travel/definitions.js';
import { TRAVEL_LIMITS } from './travel/evaluate.js';
import { travelConfigSchema } from './types.js';

const organizationsService = new OrganizationsService();

const orgSchema = z.object({ organizationId: z.string().guid() });
const idSchema = z.object({ id: z.string().guid() });
const itemSchema = z.object({ id: z.string().guid(), itemId: z.string().guid() });

const fields = {
  name: z.string().trim().min(1).max(200),
  projectId: z.string().guid().nullable().optional(),
  severity: z.enum(SEVERITIES).optional(),
  opensIncident: z.boolean().optional(),
  channelIds: z.array(z.string().guid()).max(20).optional(),
  config: travelConfigSchema,
};
const createSchema = orgSchema.extend({
  ...fields,
  type: z.literal('impossible_travel'),
  state: z.enum(['draft', 'test']).optional(),
});
const patchSchema = orgSchema.extend({
  ...z.object(fields).partial().shape,
  state: z.enum(['draft', 'test', 'production', 'off']).optional(),
});
const previewSchema = orgSchema.extend({ projectId: fields.projectId, config: travelConfigSchema });
const placeSchema = orgSchema.extend({
  userKey: z.string().trim().min(1).max(256),
  places: z.tuple([z.string().min(3).max(120), z.string().min(3).max(120)]),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});
const addressSchema = orgSchema.extend({
  ip: z.string().trim().min(2).max(60),
  status: z.enum(['office', 'vpn', 'attack']),
});
const eraseSchema = orgSchema.extend({ userKey: z.string().trim().min(1).max(256) });

const READ = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
const WRITE = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
const PREVIEW = { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } };

export async function detectorRoutes(fastify: FastifyInstance): Promise<void> {
  /** Sends the refusal and returns false when the caller is not allowed. */
  async function allow(request: FastifyRequest, reply: FastifyReply, organizationId: string, write = false) {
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
  }

  const audit = (
    request: FastifyRequest,
    organizationId: string,
    action: AuditAction,
    id: string,
    metadata: Record<string, unknown> = {},
  ) =>
    auditLogService.record({
      action,
      target: { type: 'detector', id },
      organizationId,
      actor: { type: 'user', id: request.user!.id, label: request.user!.email },
      metadata,
    });

  async function answer<T>(reply: FastifyReply, run: () => Promise<T>) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof detectors.DetectorError)) throw error;
      return reply.status(error.statusCode).send({ error: error.message });
    }
  }

  const base = '/api/v1/siem/detectors';

  fastify.get(base, READ, async (request, reply) => {
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return reply.send({ detectors: await detectors.listDetectors(organizationId) });
  });

  fastify.get(`${base}/definitions`, READ, async (request, reply) => {
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return reply.send({ definitions: SIGN_IN_DEFINITIONS, limits: TRAVEL_LIMITS });
  });

  fastify.post(`${base}/preview`, PREVIEW, async (request, reply) => {
    const { organizationId, ...input } = previewSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => reply.send(await detectors.previewTravel(organizationId, input)));
  });

  fastify.post(base, WRITE, async (request, reply) => {
    const { organizationId, type: _type, ...input } = createSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      const detector = await detectors.createDetector(organizationId, input, request.user!.id);
      await audit(request, organizationId, 'detector.created', detector.id, { name: detector.name, state: detector.state });
      return reply.status(201).send({ detector });
    });
  });

  fastify.get(`${base}/:id`, READ, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return answer(reply, async () => reply.send({ detector: await detectors.getDetector(organizationId, id) }));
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

  fastify.get(`${base}/:id/known-places`, READ, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return answer(reply, async () => reply.send({ places: await detectors.listKnownPlaces(organizationId, id) }));
  });

  fastify.post(`${base}/:id/known-places`, WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId, ...input } = placeSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      const place = await detectors.confirmPlace(organizationId, id, input, request.user!.id);
      await audit(request, organizationId, 'detector.known_place_changed', id, { change: 'confirmed', placeId: place.id });
      return reply.status(201).send(place);
    });
  });

  fastify.delete(`${base}/:id/known-places/:itemId`, WRITE, async (request, reply) => {
    const { id, itemId } = itemSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      await detectors.removeConfirmation(organizationId, id, itemId);
      await audit(request, organizationId, 'detector.known_place_changed', id, { change: 'removed', placeId: itemId });
      return reply.status(204).send();
    });
  });

  fastify.get(`${base}/:id/addresses`, READ, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return answer(reply, async () => reply.send({ addresses: await detectors.listAddresses(organizationId, id) }));
  });

  fastify.put(`${base}/:id/addresses`, WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId, ...input } = addressSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      await detectors.decideAddress(organizationId, id, input, request.user!.id);
      await audit(request, organizationId, 'detector.address_changed', id, { ip: input.ip, status: input.status });
      return reply.status(204).send();
    });
  });

  fastify.delete(`${base}/:id/addresses/:itemId`, WRITE, async (request, reply) => {
    const { id, itemId } = itemSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      const ip = await detectors.removeAddress(organizationId, id, itemId);
      await audit(request, organizationId, 'detector.address_changed', id, { ip, status: 'removed' });
      return reply.status(204).send();
    });
  });

  fastify.post(`${base}/:id/erase-user`, WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId, userKey } = eraseSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      const erased = await detectors.eraseUser(organizationId, id, userKey);
      // The name itself stays out of the log: erasing it is the point.
      await audit(request, organizationId, 'detector.user_erased', id, erased);
      return reply.send(erased);
    });
  });
}
