import { promisify } from 'node:util';
import { constants, gzip } from 'node:zlib';
import fp from 'fastify-plugin';

const gzipAsync = promisify(gzip);

/** Below this a response fits in a few packets and compressing it only costs time. */
export const COMPRESSION_MIN_BYTES = 4096;

const acceptsGzip = (header: string | string[] | undefined): boolean =>
  String(header ?? '')
    .split(',')
    .some((part) => /^\s*(gzip|\*)\s*(;\s*q=(?!0(\.0*)?\s*$)[\d.]+\s*)?$/i.test(part));

/**
 * Gzips large JSON answers, off the event loop. A trace with thousands of spans is megabytes of very
 * repetitive text, and a self-hosted install often has no proxy that compresses. Streams (live tail,
 * CSV exports) write to the socket themselves and never get here.
 */
export default fp(async (fastify) => {
  fastify.addHook('onSend', async (request, reply, payload) => {
    if (typeof payload !== 'string' || payload.length < COMPRESSION_MIN_BYTES) return payload;
    if (request.method === 'HEAD' || reply.getHeader('content-encoding')) return payload;
    if (!String(reply.getHeader('content-type') ?? '').startsWith('application/json')) return payload;
    const vary = String(reply.getHeader('vary') ?? '');
    if (!/accept-encoding|\*/i.test(vary)) reply.header('vary', vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding');
    if (!acceptsGzip(request.headers['accept-encoding'])) return payload;
    const body = await gzipAsync(payload, { level: constants.Z_BEST_SPEED });
    reply.header('content-encoding', 'gzip');
    reply.removeHeader('content-length');
    return body;
  });
}, { name: 'compression' });
