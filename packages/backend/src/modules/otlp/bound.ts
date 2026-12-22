/**
 * The OTLP/HTTP side of the memory budget (memory-budget.ts): room is taken for
 * the body before it is read, then for what it holds before it is processed,
 * and given back when the answer is written.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decompressGzip, isGzipCompressed, PayloadTooLargeError } from './parser.js';
import { measureExport, type Shape } from './grpc/shape.js';
import { exportCost, ingestMemory, SMALL_BYTES, TOO_LARGE_MESSAGE, type IngestMemory } from './memory-budget.js';
import type { OtlpSignal } from './wire.js';

const WAIT_MS = 5000;
/** Time a large body has to arrive: until then it holds room. */
const RECEIVE_MS = 30_000;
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
  return reply.code(413).send({ error: TOO_LARGE_MESSAGE });
}

/** For the OTLP routes registered in the plugin that calls it. */
export function boundMemory(fastify: FastifyInstance, signal: OtlpSignal, memory: IngestMemory = ingestMemory): void {
  boundBodies(fastify, (request, body) => {
    if (Buffer.isBuffer(body)) return exportCost(body.length, measureExport(signal, body, ALL));
    const shape = countJson(body, { records: 0, messages: 0 });
    return exportCost(Number(request.headers['content-length']) || 0, shape);
  }, { memory });
}

/**
 * The same for any route with large bodies: `costOf` says what a parsed body
 * takes, `receiveMs` how long one of a given size may take to arrive.
 */
export function boundBodies(
  fastify: FastifyInstance,
  costOf: (request: FastifyRequest, body: unknown) => number,
  { memory = ingestMemory, receiveMs = () => RECEIVE_MS }: { memory?: IngestMemory; receiveMs?: (length: number) => number } = {}
): void {
  interface Held {
    bytes?: () => void;
    heap?: () => void;
    slow?: NodeJS.Timeout;
  }
  const taken = new WeakMap<FastifyRequest, Held>();
  const give = (request: FastifyRequest) => {
    const held = taken.get(request);
    if (!held) return;
    clearTimeout(held.slow);
    held.bytes?.();
    held.heap?.();
    taken.delete(request);
  };

  fastify.addHook('preParsing', async (request, reply, payload) => {
    if (request.method === 'GET' || request.method === 'HEAD') return payload;
    const length = Number(request.headers['content-length'] ?? UNKNOWN_LENGTH) || UNKNOWN_LENGTH;
    // Its sender is not read until there is room for it.
    const bytes = await memory.takeBytes(Math.min(length, memory.bytesBudget), WAIT_MS);
    if (!bytes) return busy(reply);
    const held: Held = { bytes };
    if (length > SMALL_BYTES) {
      held.slow = setTimeout(() => request.raw.destroy(), receiveMs(length));
      held.slow.unref();
    }
    taken.set(request, held);
    return payload;
  });

  fastify.addHook('preHandler', async (request, reply) => {
    const held = taken.get(request) ?? {};
    taken.set(request, held);
    clearTimeout(held.slow);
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
      const inflated = memory.tryBytes((body as Buffer).length);
      if (!inflated) return busy(reply);
      const compressed = held.bytes;
      held.bytes = () => {
        compressed?.();
        inflated();
      };
    }
    if (request.method === 'GET' || request.method === 'HEAD') return;
    const cost = costOf(request, body);
    if (memory.tooLarge(cost)) return tooLarge(reply);
    const heap = await memory.take(cost, WAIT_MS);
    if (!heap) return busy(reply);
    held.heap = heap;
  });

  // The answer is built: nothing of the export is processed any more.
  fastify.addHook('onSend', async (request, _reply, payload) => {
    give(request);
    return payload;
  });
  fastify.addHook('onRequestAbort', async (request) => give(request));
}
