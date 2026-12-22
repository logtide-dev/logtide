/**
 * OTLP/HTTP replies in the encoding of the request: a protobuf exporter cannot
 * read JSON. The routes and everything that answers before them keep building
 * the JSON they always did, turned into protobuf here on the way out: an
 * Export*ServiceResponse, or a Status for an error.
 *
 * A JSON body sent with a protobuf content type keeps its JSON reply: whoever
 * sends one is not a protobuf client (see parser.ts). A request refused before
 * its body is read is judged by the content type alone.
 *
 * @see https://opentelemetry.io/docs/specs/otlp/#otlphttp-response
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { constants, gunzipSync } from 'node:zlib';
import { detectContentType, isGzipCompressed } from './parser.js';
import { encodeExportResponse, encodeRpcStatus, type OtlpSignal, type PartialSuccess } from './wire.js';

interface JsonReply {
  partialSuccess?: PartialSuccess;
  message?: string;
  error?: string;
}

/** The first byte as the parsers see it, after at most one gzip layer. */
function isJsonBody(body: unknown): boolean {
  if (!Buffer.isBuffer(body)) return false;
  let start = body;
  if (isGzipCompressed(body)) {
    try {
      // The first kilobyte is enough, and inflates to about a megabyte at most.
      start = gunzipSync(body.subarray(0, 1024), { finishFlush: constants.Z_SYNC_FLUSH });
    } catch {
      return false;
    }
  }
  return start[0] === 0x7b || start[0] === 0x5b;
}

const wantsProtobuf = (request: FastifyRequest) =>
  detectContentType(request.headers['content-type']) === 'protobuf' && !isJsonBody(request.body);

/** The gRPC code of an HTTP error, for the `code` of the Status. */
function rpcCode(status: number): number {
  if (status === 401) return 16; // UNAUTHENTICATED
  if (status === 403) return 7; // PERMISSION_DENIED
  if (status === 429 || status === 413) return 8; // RESOURCE_EXHAUSTED
  if (status === 500) return 13; // INTERNAL
  if (status > 500) return 14; // UNAVAILABLE
  return 3; // INVALID_ARGUMENT
}

/**
 * The body of an error that was not serialized from an object: Fastify's own
 * error handler, the last resort, writes its JSON directly.
 */
function writtenError(status: number, payload: unknown): JsonReply | undefined {
  if (status < 400 || typeof payload !== 'string') return undefined;
  try {
    return JSON.parse(payload) as JsonReply;
  } catch {
    return {};
  }
}

/** For the routes registered in the plugin that calls it. */
export function answerProtobufClients(fastify: FastifyInstance, signal: OtlpSignal): void {
  // Kept as an object: what reaches onSend can be serialized and already gzipped.
  const replies = new WeakMap<FastifyRequest, JsonReply>();

  fastify.addHook('preSerialization', async (request, _reply, payload) => {
    replies.set(request, payload as JsonReply);
    return payload;
  });

  fastify.addHook('onSend', async (request, reply, payload) => {
    if (!wantsProtobuf(request)) return payload;
    const json = replies.get(request) ?? writtenError(reply.statusCode, payload);
    if (!json) return payload;
    reply.removeHeader('content-encoding');
    reply.removeHeader('content-length');
    reply.header('content-type', 'application/x-protobuf');
    if (reply.statusCode < 300) return Buffer.from(encodeExportResponse(signal, json.partialSuccess));
    const message = json.partialSuccess?.errorMessage ?? json.message ?? json.error ?? '';
    return encodeRpcStatus(rpcCode(reply.statusCode), message);
  });
}
