/**
 * The HTTP side of the memory budget (memory-budget.ts), for every route with a
 * body: room is taken for the bytes before they are read, then for what they
 * become before they are parsed or decoded, and given back with the answer.
 */
import { errorCodes, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { decompressGzip, isGzipCompressed, PayloadTooLargeError } from './parser.js';
import { measureExport } from './grpc/shape.js';
import { exportCost, ingestMemory, jsonCost, TOO_LARGE_MESSAGE, type IngestMemory } from './memory-budget.js';
import { addressKey } from '../../utils/address-key.js';
import { measureJson } from '../../utils/json-bounds.js';
import type { OtlpSignal } from './wire.js';

declare module 'fastify' {
  interface FastifyInstance {
    boundBodies?: true;
  }
  interface FastifyContextConfig {
    /** The longest multipart body the route takes; without it, the body limit. */
    multipartLimit?: number;
  }
}

const WAIT_MS = 5000;
export const RETRY_AFTER_SECONDS = 5;
/** Room taken for a body that does not say its length. */
const UNKNOWN_LENGTH = 1024 * 1024;
/** The last resort, for a handler that never ends after its client is gone. */
export const ABANDONED_MS = 60 * 60_000;
const ALL = { records: Infinity, messages: Infinity };

/** A body gets the time it needs at 100 KB a second, from 30 seconds to two minutes: until then it holds room. */
const receiveMs = (length: number) => Math.min(Math.max(30_000, length / 100), 120_000);
/** An upload may take as long as it needs while this much of it comes in each step: 16 KB a second. */
export const UPLOAD_STEP_MS = 30_000;
const UPLOAD_STEP_BYTES = 16 * 1024 * 30;

/** No room in time: the sender keeps what it sent and comes again. */
export class ServerBusyError extends Error {
  readonly statusCode = 503;
  readonly code = 'server.busy';
  readonly retryAfterSeconds = RETRY_AFTER_SECONDS;
  constructor() {
    super('Server busy, send again later');
    this.name = 'ServerBusyError';
  }
}

class TooLargeForMemoryError extends Error {
  readonly statusCode = 413;
  constructor() {
    super(TOO_LARGE_MESSAGE);
    this.name = 'TooLargeForMemoryError';
  }
}

interface Held {
  memory: IngestMemory;
  reply: FastifyReply;
  /** Its sender is known: signed in, or with a valid key. */
  known: boolean;
  charged: number;
  bytes?: () => void;
  heap?: () => void;
  slow?: NodeJS.Timeout;
  /** An async handler was called and did not end. */
  working: boolean;
  closed: boolean;
}

const requests = new WeakMap<FastifyRequest, Held>();

function give(held: Held): void {
  clearTimeout(held.slow);
  held.bytes?.();
  held.heap?.();
  held.bytes = held.heap = undefined;
}

/** Lets go of a sender that stops, or sends too slowly to hold room for it. */
function watch(held: Held, { raw }: FastifyRequest, length: number, upload: boolean): void {
  let seen = raw.socket?.bytesRead;
  const check = () => {
    if (raw.complete) return;
    const came = raw.socket?.bytesRead - seen;
    // With bytes still to be read here, it is not the sender who is slow.
    if (upload && (came >= UPLOAD_STEP_BYTES || raw.readableLength > 0)) {
      seen += came;
      return wait(UPLOAD_STEP_MS);
    }
    raw.destroy();
  };
  const wait = (ms: number) => {
    held.slow = setTimeout(check, ms);
    held.slow.unref();
  };
  wait(upload ? UPLOAD_STEP_MS : receiveMs(length));
}

/** Who a body counts for: its key, its user, or the address before either is known. */
function senderOf(request: FastifyRequest): string {
  const { apiKeyId, user } = request as { apiKeyId?: string; user?: { id?: string } };
  if (apiKeyId) return `key:${apiKeyId}`;
  return user?.id ? `user:${user.id}` : `ip:${addressKey(request.ip)}`;
}

function busy(held: Held): ServerBusyError {
  held.reply.header('Retry-After', String(RETRY_AFTER_SECONDS));
  return new ServerBusyError();
}

/** Counts a body that is here at its real length, when that is more than was said. */
function recount(held: Held, length: number): void {
  if (length <= held.charged) return;
  held.bytes?.();
  held.bytes = held.memory.tryBytes(length, held.known) ?? undefined;
  if (!held.bytes) throw busy(held);
  held.charged = length;
}

async function takeHeap(held: Held, cost: number): Promise<void> {
  if (held.memory.tooLarge(cost)) throw new TooLargeForMemoryError();
  const heap = await held.memory.take(cost, WAIT_MS);
  if (!heap) throw busy(held);
  held.heap?.();
  held.heap = heap;
  // Nobody waits for the answer: its sender will send it again.
  if (held.closed) {
    give(held);
    throw busy(held);
  }
}

/**
 * The text of a JSON body, once there is room for what it holds. Every JSON
 * parser reads its body through this, so none is parsed unmeasured.
 */
export async function jsonText(request: FastifyRequest, bytes: Buffer): Promise<string> {
  const shape = await measureJson(bytes);
  const held = requests.get(request);
  if (held) {
    recount(held, bytes.length);
    await takeHeap(held, jsonCost(bytes.length, shape));
  }
  return bytes.toString('utf8');
}

/** For the OTLP routes registered in the plugin that calls it: the bodies that are not parsed as JSON. */
export function boundMemory(fastify: FastifyInstance, signal: OtlpSignal, memory: IngestMemory = ingestMemory): void {
  boundBodies(fastify, memory);
  fastify.addHook('preHandler', async (request) => {
    let body = request.body as unknown;
    const held = requests.get(request);
    if (!held || !Buffer.isBuffer(body)) return;
    if (isGzipCompressed(body)) {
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
    const bytes = body as Buffer;
    recount(held, bytes.length);
    // The routes take JSON under any content type.
    const isJson = bytes[0] === 0x7b || bytes[0] === 0x5b;
    await takeHeap(
      held,
      isJson ? jsonCost(bytes.length, await measureJson(bytes)) : exportCost(bytes.length, measureExport(signal, bytes, ALL))
    );
  });
}

/** For all the routes registered after it. A second call inside changes nothing. */
export function boundBodies(fastify: FastifyInstance, memory: IngestMemory = ingestMemory): void {
  if (fastify.hasDecorator('boundBodies')) return;
  fastify.decorate('boundBodies', true);

  fastify.removeContentTypeParser('text/plain');
  fastify.addContentTypeParser('text/plain', { parseAs: 'buffer' }, (request: FastifyRequest, body: Buffer) =>
    jsonText(request, body)
  );

  fastify.addHook('onRoute', (route) => {
    const { handler } = route;
    route.handler = function (request, reply) {
      const held = requests.get(request);
      if (!held) return handler.call(this, request, reply);
      const result: unknown = handler.call(this, request, reply);
      if (result instanceof Promise) {
        held.working = true;
        const ended = () => {
          held.working = false;
          if (held.closed) give(held);
        };
        result.then(ended, ended);
      }
      return result;
    };
  });

  fastify.addHook('preParsing', async (request, reply, payload) => {
    const { headers } = request;
    if (headers['content-length'] === undefined && headers['transfer-encoding'] === undefined) return payload;
    const upload = /^multipart\//i.test(headers['content-type'] ?? '');
    const { bodyLimit, config } = request.routeOptions;
    const limit = (upload && config?.multipartLimit) || bodyLimit!;
    // An upload is not counted again once it is here: without a length it takes room for the longest.
    const length = Number(headers['content-length'] ?? (upload ? limit : UNKNOWN_LENGTH)) || 0;
    // Refused by its length before any of it is read.
    if (length > limit) {
      if (!upload) return payload;
      reply.header('connection', 'close');
      throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
    }

    const { authenticated, user } = request as { authenticated?: boolean; user?: unknown };
    const known = Boolean(authenticated || user);
    const held: Held = { memory, reply, known, charged: length, working: false, closed: false };
    // A client that left during the hooks before this one is not announced again.
    const gone = () => held.closed || reply.raw.destroyed || request.raw.socket?.destroyed;
    if (gone()) throw busy(held);
    requests.set(request, held);
    reply.raw.once('close', () => {
      held.closed = true;
      // Nothing works on a body that did not arrive, or after the answer.
      if (!held.bytes || !request.raw.complete || (reply.sent && !held.working)) return give(held);
      // The rest is in memory until the handler ends, or a hook before it answers.
      clearTimeout(held.slow);
      held.slow = setTimeout(give, ABANDONED_MS, held);
      held.slow.unref();
    });
    // Its sender is not read until there is room for it.
    held.bytes = (await memory.takeBytes(length, WAIT_MS, known, senderOf(request))) ?? undefined;
    if (!held.bytes) throw busy(held);
    if (gone()) {
      give(held);
      throw busy(held);
    }
    watch(held, request, length, upload);
    return payload;
  });

  // The answer is built: nothing of the body is processed any more.
  fastify.addHook('onSend', async (request, _reply, payload) => {
    const held = requests.get(request);
    if (held) give(held);
    return payload;
  });
}
