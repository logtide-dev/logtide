/**
 * OTLP Metric Routes
 *
 * OpenTelemetry Protocol HTTP endpoints for metric ingestion.
 *
 * Endpoint: POST /v1/otlp/metrics
 * Content-Types: application/json, application/x-protobuf
 * Content-Encoding: gzip (supported)
 *
 * @see https://opentelemetry.io/docs/specs/otlp/
 */

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { parseOtlpMetricsJson, parseOtlpMetricsProtobuf } from './metric-transformer.js';
import { detectContentType, isGzipCompressed, decompressGzip, PayloadTooLargeError } from './parser.js';
import { answerProtobufClients } from './replies.js';
import { boundMemory } from './bound.js';
import { assertParseable, needsCounting } from '../../utils/json-bounds.js';
import { ingestOtlpMetrics } from './ingest-metrics.js';
import { findProjectOrganization } from './project.js';
import { config } from '../../config/index.js';
import { CapabilityError } from '../../capabilities/index.js';
import { StorageUnavailableError } from '../ingestion/storage-write.js';
import { upgradeHintFor } from '../organizations/upgrade-handoff.js';

const otlpMetricRoutes: FastifyPluginAsync = async (fastify) => {
  answerProtobufClients(fastify, 'metrics');
  boundMemory(fastify, 'metrics');
  // Remove default JSON parser to add our own with gzip support
  fastify.removeContentTypeParser('application/json');

  // Custom JSON parser with gzip decompression support
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    async (request: FastifyRequest, body: Buffer) => {
      const contentEncoding = request.headers['content-encoding'] as string | undefined;
      let buffer = body;

      const needsDecompression = contentEncoding?.toLowerCase() === 'gzip' || isGzipCompressed(buffer);
      if (needsDecompression) {
        try {
          buffer = await decompressGzip(buffer);
        } catch (error) {
          if (error instanceof PayloadTooLargeError) throw error;
          const errMsg = error instanceof Error ? error.message : 'Unknown error';
          console.error('[OTLP Metrics] Gzip JSON decompression failed:', errMsg);
          const decompressError = new Error(`Failed to decompress gzip JSON data: ${errMsg}`) as Error & { statusCode: number };
          decompressError.statusCode = 400;
          throw decompressError;
        }
      }

      const text = buffer.toString('utf-8');
      // What parsing costs follows the number of objects: counted first.
      if (needsCounting(text)) await assertParseable(text);

      try {
        return JSON.parse(text);
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : 'Invalid JSON';
        console.error('[OTLP Metrics] Request body is not valid JSON:', errMsg);
        const parseError = new Error(`Invalid JSON: ${errMsg}`) as Error & { statusCode: number };
        parseError.statusCode = 400;
        throw parseError;
      }
    }
  );

  // Protobuf, as it came. parseAs has Fastify enforce bodyLimit: a parser
  // that reads the stream itself has no limit at all.
  for (const type of ['application/x-protobuf', 'application/protobuf']) {
    fastify.addContentTypeParser(type, { parseAs: 'buffer' }, async (_request: FastifyRequest, body: Buffer) => body);
  }

  /**
   * POST /v1/otlp/metrics
   *
   * Ingest metrics via OpenTelemetry Protocol.
   * Accepts both JSON and Protobuf content types.
   */
  fastify.post('/v1/otlp/metrics', {
    bodyLimit: config.OTLP_MAX_BODY_BYTES,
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
                rejectedDataPoints: { type: 'number' },
                errorMessage: { type: 'string' },
              },
            },
          },
        },
        429: {
          type: 'object',
          properties: {
            partialSuccess: {
              type: 'object',
              properties: {
                rejectedDataPoints: { type: 'number' },
                errorMessage: { type: 'string' },
              },
            },
            // Hosting seam: present only while the upgrade handoff is active.
            upgrade_available: { type: 'boolean' },
          },
        },
        400: {
          type: 'object',
          properties: {
            partialSuccess: {
              type: 'object',
              properties: {
                rejectedDataPoints: { type: 'number' },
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
      },
    },
    handler: async (request: any, reply) => {
      const projectId = request.projectId;

      if (!projectId) {
        return reply.code(401).send({
          partialSuccess: {
            rejectedDataPoints: -1,
            errorMessage: 'Unauthorized: Missing or invalid API key',
          },
        });
      }

      const organizationId = await findProjectOrganization(projectId);

      if (!organizationId) {
        return reply.code(401).send({
          partialSuccess: {
            rejectedDataPoints: -1,
            errorMessage: 'Unauthorized: Project not found',
          },
        });
      }

      const contentType = request.headers['content-type'] as string | undefined;
      const contentEncoding = request.headers['content-encoding'] as string | undefined;
      const detectedType = detectContentType(contentType);

      try {
        let otlpRequest;
        if (detectedType === 'protobuf') {
          let body = request.body;
          if (Buffer.isBuffer(body)) {
            const needsDecompression = contentEncoding?.toLowerCase() === 'gzip' || isGzipCompressed(body);
            if (needsDecompression) {
              try {
                body = await decompressGzip(body);
              } catch (decompressError) {
                if (decompressError instanceof PayloadTooLargeError) throw decompressError;
                const errMsg = decompressError instanceof Error ? decompressError.message : 'Unknown error';
                throw new Error(`Failed to decompress gzip data: ${errMsg}`);
              }
            }
            otlpRequest = await parseOtlpMetricsProtobuf(body);
          } else {
            throw new Error('Protobuf content-type requires Buffer body');
          }
        } else {
          otlpRequest = parseOtlpMetricsJson(request.body);
        }

        const outcome = await ingestOtlpMetrics(otlpRequest, projectId, organizationId);

        return {
          partialSuccess: {
            rejectedDataPoints: outcome.rejected,
            errorMessage: outcome.errorMessage,
          },
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        if (error instanceof PayloadTooLargeError) {
          return (reply as any).code(413).send({ partialSuccess: { rejectedDataPoints: -1, errorMessage } });
        }
        // Over-quota metric batches return 429 (retry later / upgrade), not 400.
        if (error && (error as any).statusCode === 429) {
          return reply.code(429).send({
            partialSuccess: {
              rejectedDataPoints: -1,
              errorMessage,
            },
            ...upgradeHintFor(error),
          });
        }

        // A paused organization: keep the partialSuccess shape, carry the code.
        if (error instanceof CapabilityError) {
          return (reply as any).code(error.statusCode).send({
            partialSuccess: {
              rejectedDataPoints: -1,
              errorMessage,
            },
            code: error.code,
            ...upgradeHintFor(error),
          });
        }

        console.error('[OTLP Metrics] Ingestion error:', errorMessage);

        // Ours to fix, and retryable: a 400 makes OTLP exporters drop the batch.
        if (error instanceof StorageUnavailableError) {
          return (reply as any).code(503).header('Retry-After', String(error.retryAfterSeconds)).send({
            partialSuccess: {
              rejectedDataPoints: -1,
              errorMessage: 'temporary ingestion failure',
            },
          });
        }

        return reply.code(400).send({
          partialSuccess: {
            rejectedDataPoints: -1,
            errorMessage,
          },
        });
      }
    },
  });

  /**
   * Health check endpoint for OTLP metrics
   */
  fastify.get('/v1/otlp/metrics', async () => {
    return { status: 'ok' };
  });
};

export default otlpMetricRoutes;
