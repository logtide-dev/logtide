/**
 * OTLP Trace Routes
 *
 * OpenTelemetry Protocol HTTP endpoints for trace ingestion.
 *
 * Endpoint: POST /v1/otlp/traces
 * Content-Types: application/json, application/x-protobuf
 * Content-Encoding: gzip (supported)
 *
 * @see https://opentelemetry.io/docs/specs/otlp/
 */

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { parseOtlpTracesJson, parseOtlpTracesProtobuf } from './trace-transformer.js';
import { detectContentType, isGzipCompressed, decompressGzip } from './parser.js';
import { answerProtobufClients } from './replies.js';
import { ingestOtlpTraces } from './ingest-traces.js';
import { config } from '../../config/index.js';
import { getIngestProject } from '../projects/trace-sampling.js';
import { CapabilityError } from '../../capabilities/index.js';
import { asIngestError, StorageUnavailableError } from '../ingestion/storage-write.js';
import { upgradeHintFor } from '../organizations/upgrade-handoff.js';

/**
 * Helper to collect chunks from a stream into a buffer.
 * This handles both Content-Length and chunked transfer encoding.
 */
const collectStreamToBuffer = (stream: NodeJS.ReadableStream): Promise<Buffer> => {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
};

// Kept importable from here.
export { buildPartialSuccess } from './ingest-traces.js';

const otlpTraceRoutes: FastifyPluginAsync = async (fastify) => {
  answerProtobufClients(fastify, 'traces');
  // Remove default JSON parser to add our own with gzip support
  fastify.removeContentTypeParser('application/json');

  // Custom JSON parser with gzip decompression support
  fastify.addContentTypeParser(
    'application/json',
    async (request: FastifyRequest) => {
      const contentEncoding = request.headers['content-encoding'] as string | undefined;
      let buffer = await collectStreamToBuffer(request.raw);

      // Handle gzip decompression - check header OR magic bytes
      const needsDecompression = contentEncoding?.toLowerCase() === 'gzip' || isGzipCompressed(buffer);
      if (needsDecompression) {
        try {
          buffer = await decompressGzip(buffer);
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : 'Unknown error';
          console.error('[OTLP Traces] Gzip JSON decompression failed:', errMsg);
          const decompressError = new Error(`Failed to decompress gzip JSON data: ${errMsg}`) as Error & { statusCode: number };
          decompressError.statusCode = 400;
          throw decompressError;
        }
      }

      // Parse JSON
      try {
        return JSON.parse(buffer.toString('utf-8'));
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : 'Invalid JSON';
        console.error('[OTLP Traces] Request body is not valid JSON:', errMsg);
        const parseError = new Error(`Invalid JSON: ${errMsg}`) as Error & { statusCode: number };
        parseError.statusCode = 400;
        throw parseError;
      }
    }
  );

  // Register content type parser for protobuf
  fastify.addContentTypeParser(
    'application/x-protobuf',
    async (request: FastifyRequest) => {
      return collectStreamToBuffer(request.raw);
    }
  );

  // Also handle application/protobuf (alternative)
  fastify.addContentTypeParser(
    'application/protobuf',
    async (request: FastifyRequest) => {
      return collectStreamToBuffer(request.raw);
    }
  );
  /**
   * POST /v1/otlp/traces
   *
   * Ingest traces via OpenTelemetry Protocol.
   * Accepts both JSON and Protobuf content types.
   */
  fastify.post('/v1/otlp/traces', {
    bodyLimit: 50 * 1024 * 1024, // 50MB for OTLP batches
    config: {
      rateLimit: {
        max: config.RATE_LIMIT_MAX,
        timeWindow: config.RATE_LIMIT_WINDOW,
      },
    },
    schema: {
      response: {
        200: {
          type: 'object',
          properties: {
            partialSuccess: {
              type: 'object',
              properties: {
                rejectedSpans: { type: 'number' },
                errorMessage: { type: 'string' },
              },
            },
          },
        },
        400: {
          type: 'object',
          properties: {
            partialSuccess: {
              type: 'object',
              properties: {
                rejectedSpans: { type: 'number' },
                errorMessage: { type: 'string' },
              },
            },
          },
        },
        401: {
          type: 'object',
          properties: {
            error: { type: 'string' },
          },
        },
        429: {
          type: 'object',
          properties: {
            partialSuccess: {
              type: 'object',
              properties: {
                rejectedSpans: { type: 'number' },
                errorMessage: { type: 'string' },
              },
            },
            // Hosting seam: present only while the upgrade handoff is active.
            upgrade_available: { type: 'boolean' },
          },
        },
      },
    },
    handler: async (request: any, reply) => {
      const projectId = request.projectId;

      // Auth check
      if (!projectId) {
        return reply.code(401).send({
          partialSuccess: {
            rejectedSpans: -1,
            errorMessage: 'Unauthorized: Missing or invalid API key',
          },
        });
      }

      // Organization and trace sampling rate of the project (cached for a few seconds)
      const project = await getIngestProject(projectId, Date.now(), request.organizationId).catch(
        (err: unknown) => {
          throw asIngestError(err);
        }
      );

      if (!project) {
        return reply.code(401).send({
          partialSuccess: {
            rejectedSpans: -1,
            errorMessage: 'Unauthorized: Project not found',
          },
        });
      }

      const contentType = request.headers['content-type'] as string | undefined;
      const contentEncoding = request.headers['content-encoding'] as string | undefined;
      const detectedType = detectContentType(contentType);

      if (detectedType === 'unknown' && contentType) {
        console.warn('[OTLP Traces] Unknown content type, attempting JSON parse:', contentType);
      }

      try {
        // Parse OTLP request based on content type
        let otlpRequest;
        if (detectedType === 'protobuf') {
          // Handle gzip decompression if needed (for protobuf - JSON is handled by content parser)
          let body = request.body;
          if (Buffer.isBuffer(body)) {
            const needsDecompression = contentEncoding?.toLowerCase() === 'gzip' || isGzipCompressed(body);
            if (needsDecompression) {
              try {
                body = await decompressGzip(body);
              } catch (decompressError) {
                const errMsg = decompressError instanceof Error ? decompressError.message : 'Unknown error';
                console.error('[OTLP Traces] Gzip decompression failed:', errMsg);
                throw new Error(`Failed to decompress gzip data: ${errMsg}`);
              }
            }
            otlpRequest = await parseOtlpTracesProtobuf(body);
          } else {
            throw new Error('Protobuf content-type requires Buffer body');
          }
        } else {
          otlpRequest = parseOtlpTracesJson(request.body);
        }

        return await ingestOtlpTraces(otlpRequest, projectId, project);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';

        // Over-quota span batches return 429 (retry later / upgrade), not 400.
        if (error && (error as any).statusCode === 429) {
          return reply.code(429).send({
            partialSuccess: {
              rejectedSpans: -1,
              errorMessage,
            },
            ...upgradeHintFor(error),
          });
        }

        // A paused organization: keep the partialSuccess shape, carry the code.
        if (error instanceof CapabilityError) {
          return (reply as any).code(error.statusCode).send({
            partialSuccess: {
              rejectedSpans: -1,
              errorMessage,
            },
            code: error.code,
            ...upgradeHintFor(error),
          });
        }

        console.error('[OTLP Traces] Ingestion error:', errorMessage);

        // Ours to fix, and retryable: a 400 makes OTLP exporters drop the batch.
        if (error instanceof StorageUnavailableError) {
          return (reply as any).code(503).header('Retry-After', String(error.retryAfterSeconds)).send({
            partialSuccess: {
              rejectedSpans: -1,
              errorMessage: 'temporary ingestion failure',
            },
          });
        }

        return reply.code(400).send({
          partialSuccess: {
            rejectedSpans: -1,
            errorMessage,
          },
        });
      }
    },
  });

  /**
   * Health check endpoint for OTLP traces
   */
  fastify.get('/v1/otlp/traces', async () => {
    return { status: 'ok' };
  });
};

export default otlpTraceRoutes;
