/**
 * The OTLP/HTTP side of the memory budget (memory-budget.ts): room is taken for
 * the body before it is read, then for what it holds before it is processed,
 * and given back when the answer is written.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decompressGzip, isGzipCompressed, PayloadTooLargeError } from './parser.js';
import { measureExport, type Shape } from './grpc/shape.js';
import { exportCost, ingestMemory, type IngestMemory } from './memory-budget.js';
import type { OtlpSignal } from './wire.js';

const WAIT_MS = 5000;
const RETRY_AFTER = '5';
/** Room taken for a body that does not say its length. */
const UNKNOWN_LENGTH = 1024 * 1024;
const ALL = { records: Infinity, messages: Infinity };

/** Records of a JSON export, whatever its spelling of the field names. */
function countJson(value: unknown, shape: Shape, depth = 0): Shape {
  if (depth > 6 || !value || typeof value !== 'object') return shape;
  for (const [key, child] of Object.entries(value)) {
    if (!Array.isArray(child)) {
      countJson(child, shape, depth + 1);
      continue;
    }
    if (/^(logRecords|log_records|spans|dataPoints|data_points)$/.test(key)) {
      shape.records += child.length;
      shape.messages += child.length * 4;
      continue;
    }
    for (const item of child) countJson(item, shape, depth + 1);
  }
  return shape;
}

function busy(reply: FastifyReply) {
  return reply.code(503).header('Retry-After', RETRY_AFTER).send({ error: 'Server busy, send again later' });
}

function tooLarge(reply: FastifyReply) {
  return reply.code(413).send({ error: 'Too much in one export for this server: send smaller batches' });
}

/** For the routes registered in the plugin that calls it. */
export function boundMemory(fastify: FastifyInstance, signal: OtlpSignal, memory: IngestMemory = ingestMemory): void {
  const taken = new WeakMap<FastifyRequest, () => void>();
  const give = (request: FastifyRequest) => {
    taken.get(request)?.();
    taken.delete(request);
  };

  fastify.addHook('preParsing', async (request, reply, payload) => {
    const length = Number(request.headers['content-length'] ?? UNKNOWN_LENGTH) || UNKNOWN_LENGTH;
    // Only the bytes themselves while they arrive, and never much of the budget:
    // a slow sender must not hold what the others need to be processed.
    const free = await memory.take(Math.min(length, memory.budget / 4), WAIT_MS);
    if (!free) return busy(reply);
    taken.set(request, free);
    return payload;
  });

  fastify.addHook('preHandler', async (request, reply) => {
    let body = request.body as unknown;
    if (Buffer.isBuffer(body) && isGzipCompressed(body)) {
      try {
        // Inflated here to be measured; the route then finds it plain.
        body = request.body = await decompressGzip(body);
        // Or the route inflates it a second time.
        delete request.headers['content-encoding'];
      } catch (error) {
        // Too large once inflated goes to the error handler, the rest to the route.
        if (error instanceof PayloadTooLargeError) throw error;
        return;
      }
    }
    let cost: number;
    if (Buffer.isBuffer(body)) {
      cost = exportCost(body.length, measureExport(signal, body, ALL));
    } else {
      const shape = countJson(body, { records: 0, messages: 0 });
      cost = exportCost(Number(request.headers['content-length']) || 0, shape);
    }
    give(request);
    if (memory.tooLarge(cost)) return tooLarge(reply);
    const free = await memory.take(cost, WAIT_MS);
    if (!free) return busy(reply);
    taken.set(request, free);
  });

  // The answer is built: nothing of the export is processed any more.
  fastify.addHook('onSend', async (request, _reply, payload) => {
    give(request);
    return payload;
  });
  fastify.addHook('onRequestAbort', async (request) => give(request));
}
