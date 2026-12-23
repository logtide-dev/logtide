/** What only travel detectors have: ready sources, known places, addresses, erasing a person. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { seesPeople, withoutPersonIncidents } from '../../../incidents/people.js';
import type { DetectorRouteTools } from '../types.js';
import * as analyst from './analyst.js';
import { SIGN_IN_DEFINITIONS } from './definitions.js';
import { TRAVEL_LIMITS } from './evaluate.js';

const orgSchema = z.object({ organizationId: z.string().guid() });
const idSchema = z.object({ id: z.string().guid() });
const itemSchema = z.object({ id: z.string().guid(), itemId: z.string().guid() });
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

export function travelRoutes(fastify: FastifyInstance, { allow, audit, answer }: DetectorRouteTools): void {
  const base = '/api/v1/siem/detectors';

  fastify.get(`${base}/definitions`, READ, async (request, reply) => {
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return reply.send({ definitions: SIGN_IN_DEFINITIONS, limits: TRAVEL_LIMITS });
  });

  fastify.get(`${base}/:id/known-places`, READ, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return answer(reply, async () => reply.send({ places: await analyst.listKnownPlaces(organizationId, id) }));
  });

  fastify.post(`${base}/:id/known-places`, WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId, ...input } = placeSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      const place = await analyst.confirmPlace(organizationId, id, input, request.user!.id);
      await audit(request, organizationId, 'detector.known_place_changed', id, { change: 'confirmed', placeId: place.id });
      return reply.status(201).send(place);
    });
  });

  fastify.delete(`${base}/:id/known-places/:itemId`, WRITE, async (request, reply) => {
    const { id, itemId } = itemSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      await analyst.removeConfirmation(organizationId, id, itemId);
      await audit(request, organizationId, 'detector.known_place_changed', id, { change: 'removed', placeId: itemId });
      return reply.status(204).send();
    });
  });

  fastify.get(`${base}/:id/addresses`, READ, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId))) return reply;
    return answer(reply, async () => {
      const addresses = await analyst.listAddresses(organizationId, id);
      const sees = await seesPeople(organizationId, request.user!.id);
      return reply.send({ addresses: sees ? addresses : await withoutPersonIncidents(organizationId, addresses) });
    });
  });

  fastify.put(`${base}/:id/addresses`, WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId, ...input } = addressSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      await analyst.decideAddress(organizationId, id, input, request.user!.id);
      await audit(request, organizationId, 'detector.address_changed', id, { ip: input.ip, status: input.status });
      return reply.status(204).send();
    });
  });

  fastify.delete(`${base}/:id/addresses/:itemId`, WRITE, async (request, reply) => {
    const { id, itemId } = itemSchema.parse(request.params);
    const { organizationId } = orgSchema.parse(request.query);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      const ip = await analyst.removeAddress(organizationId, id, itemId);
      await audit(request, organizationId, 'detector.address_changed', id, { ip, status: 'removed' });
      return reply.status(204).send();
    });
  });

  fastify.post(`${base}/:id/erase-user`, WRITE, async (request, reply) => {
    const { id } = idSchema.parse(request.params);
    const { organizationId, userKey } = eraseSchema.parse(request.body);
    if (!(await allow(request, reply, organizationId, true))) return reply;
    return answer(reply, async () => {
      const erased = await analyst.eraseUser(organizationId, id, userKey);
      // The name itself stays out of the log: erasing it is the point.
      await audit(request, organizationId, 'detector.user_erased', id, erased);
      return reply.send(erased);
    });
  });
}
