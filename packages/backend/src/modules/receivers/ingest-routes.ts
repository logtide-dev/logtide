import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { cleanJson, inspectJson } from '@logtide/reservoir';
import { receiversService } from './service.js';
import { asIngestError } from '../ingestion/storage-write.js';
import { assertOrganizationActive } from '../../capabilities/index.js';
import { createQueue } from '../../queue/connection.js';
import { RECEIVER_EVENTS_QUEUE, type ReceiverEventJobData } from '../../queue/jobs/receiver-event.js';
import { INGEST_BODY_BYTES } from '../../utils/input-limits.js';

const paramsSchema = z.object({
  receiverId: z.string().guid(),
  token: z.string().min(1).max(200),
});

/** Serialized raw payloads above this size are rejected (protects receiver_events). */
const MAX_PAYLOAD_BYTES = 256 * 1024;

/** Asked of a sender whose events pile up. */
const PENDING_RETRY_AFTER_SECONDS = 60;

/** A database that does not answer is a 503 with Retry-After, like on the other ingestion routes. */
const unavailable = (err: unknown): never => {
  throw asIngestError(err);
};

const receiverEventsQueue = createQueue<ReceiverEventJobData>(RECEIVER_EVENTS_QUEUE);

/**
 * Public inbound webhook endpoint (#155): POST /api/v1/receivers/:receiverId/:token
 * Token authentication happens here (the URL is the credential; GitHub and
 * Uptime Robot cannot send custom headers). The auth plugin skips this prefix.
 */
export async function receiversIngestRoutes(fastify: FastifyInstance) {
  fastify.post('/:receiverId/:token', { bodyLimit: INGEST_BODY_BYTES }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.status(404).send({ error: 'Receiver not found' });
    }
    const { receiverId, token } = params.data;

    const receiver = await receiversService.getReceiverForIngest(receiverId).catch(unavailable);
    if (!receiver) {
      return reply.status(404).send({ error: 'Receiver not found' });
    }
    if (!receiversService.tokenMatches(token, receiver.tokenHash)) {
      return reply.status(401).send({ error: 'Invalid receiver token' });
    }
    if (!receiver.enabled) {
      return reply.status(403).send({ error: 'Receiver is disabled' });
    }

    // A paused organization records no event (CapabilityError reaches the global handler).
    await assertOrganizationActive(receiver.organizationId).catch(unavailable);

    const payload = request.body;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return reply.status(400).send({ error: 'Payload must be a JSON object' });
    }
    if (inspectJson(payload) === 'too_deep') {
      return reply.status(400).send({ error: 'Payload nested too deep (max 100 levels)' });
    }
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_PAYLOAD_BYTES) {
      return reply.status(413).send({ error: 'Payload too large (max 256 KB)' });
    }

    if (await receiversService.hasTooManyPending(receiverId).catch(unavailable)) {
      return reply.status(429).header('Retry-After', String(PENDING_RETRY_AFTER_SECONDS)).send({
        error: 'Too many events of this receiver are waiting to be processed, send this one again later',
      });
    }
    const eventId = await receiversService
      .recordEvent(receiverId, cleanJson(payload as Record<string, unknown>))
      .catch(unavailable);
    try {
      await receiverEventsQueue.add('process', { eventId }, { maxAttempts: 1 });
    } catch (err) {
      // The event is recorded, and the periodic sweep picks it up: sent again it would be there twice.
      console.error('[Receivers] Could not queue an event, left to the sweep:', err instanceof Error ? err.name : err);
    }

    return reply.status(202).send({ eventId });
  });
}
