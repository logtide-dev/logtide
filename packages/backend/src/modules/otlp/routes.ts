/**
 * OTLP Routes
 *
 * OpenTelemetry Protocol HTTP endpoints for log ingestion.
 *
 * Endpoint: POST /v1/otlp/logs
 * Content-Types: application/json, application/x-protobuf
 * Content-Encoding: gzip (supported)
 *
 * @see https://opentelemetry.io/docs/specs/otlp/
 */

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { parseOtlpRequest, detectContentType, decompressGzip, isGzipCompressed, PayloadTooLargeError } from './parser.js';
import { answerProtobufClients } from './replies.js';
import { boundMemory } from './bound.js';
import { assertParseable, needsCounting } from '../../utils/json-bounds.js';
import { ingestOtlpLogs } from './ingest-logs.js';
import { findProjectOrganization } from './project.js';
import { config } from '../../config/index.js';
import { RETRY_AFTER_SECONDS } from '../ingestion/storage-write.js';
import { upgradeHintFor } from '../organizations/upgrade-handoff.js';
import { CapabilityError } from '../../capabilities/index.js';

const otlpRoutes: FastifyPluginAsync = async (fastify) => {
  answerProtobufClients(fastify, 'logs');
  boundMemory(fastify, 'logs');
  // Remove default JSON parser to add our own with gzip support
  // This only affects routes registered in this plugin
  fastify.removeContentTypeParser('application/json');

  // Custom JSON parser with gzip decompression support
  // Handles both Content-Encoding header and magic byte detection
  fastify.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    async (request: FastifyRequest, body: Buffer) => {
      const contentEncoding = request.headers['content-encoding'] as string | undefined;
      let buffer = body;

      // Handle gzip decompression - check header OR magic bytes
      const needsDecompression = contentEncoding?.toLowerCase() === 'gzip' || isGzipCompressed(buffer);
      if (needsDecompression) {
        try {
          buffer = await decompressGzip(buffer);
        } catch (error) {
          if (error instanceof PayloadTooLargeError) throw error;
          const errMsg = error instanceof Error ? error.message : 'Unknown error';
          console.error('[OTLP] Gzip JSON decompression failed:', errMsg);
          const decompressError = new Error(`Failed to decompress gzip JSON data: ${errMsg}`) as Error & { statusCode: number };
          decompressError.statusCode = 400;
          throw decompressError;
        }
      }

      // Parse JSON
      const text = buffer.toString('utf-8');
      // What parsing costs follows the number of objects: counted first.
      if (needsCounting(text)) await assertParseable(text);

      try {
        return JSON.parse(text);
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : 'Invalid JSON';
        console.error('[OTLP] Request body is not valid JSON:', errMsg);
        // Create an error that Fastify will recognize as a 400 error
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
   * POST /v1/otlp/logs
   *
   * Ingest logs via OpenTelemetry Protocol.
   * Accepts both JSON and Protobuf content types.
   */
  fastify.post('/v1/otlp/logs', {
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
                rejectedLogRecords: { type: 'number' },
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
                rejectedLogRecords: { type: 'number' },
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
                rejectedLogRecords: { type: 'number' },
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

      // Auth check (handled by auth plugin, but double-check)
      if (!projectId) {
        return reply.code(401).send({
          partialSuccess: {
            rejectedLogRecords: -1,
            errorMessage: 'Unauthorized: Missing or invalid API key',
          },
        });
      }

      // Get organization_id for the project so quota enforcement has org context.
      const organizationId = await findProjectOrganization(projectId);

      if (!organizationId) {
        return reply.code(401).send({
          partialSuccess: {
            rejectedLogRecords: -1,
            errorMessage: 'Unauthorized: Project not found',
          },
        });
      }

      const contentType = request.headers['content-type'] as string | undefined;
      const contentEncoding = request.headers['content-encoding'] as string | undefined;
      const detectedType = detectContentType(contentType);

      // Validate content type
      if (detectedType === 'unknown' && contentType) {
        console.warn('[OTLP] Unknown content type, attempting JSON parse:', contentType);
      }

      try {
        // Handle gzip decompression if needed (for protobuf - JSON is handled by content parser)
        // Check both Content-Encoding header AND magic bytes for auto-detection
        let body = request.body;
        if (Buffer.isBuffer(body)) {
          const needsDecompression = contentEncoding?.toLowerCase() === 'gzip' || isGzipCompressed(body);
          if (needsDecompression) {
            try {
              body = await decompressGzip(body);
            } catch (decompressError) {
              if (decompressError instanceof PayloadTooLargeError) throw decompressError;
              const errMsg = decompressError instanceof Error ? decompressError.message : 'Unknown error';
              console.error('[OTLP] Gzip decompression failed:', errMsg);
              throw new Error(`Failed to decompress gzip data: ${errMsg}`);
            }
          }
        }

        // Parse OTLP request
        const otlpRequest = await parseOtlpRequest(body, contentType);

        const outcome = await ingestOtlpLogs(otlpRequest, projectId, organizationId);

        return {
          partialSuccess: {
            rejectedLogRecords: outcome.rejected,
            errorMessage: outcome.errorMessage,
          },
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        const statusCode = typeof (error as { statusCode?: unknown }).statusCode === 'number'
          ? (error as { statusCode: number }).statusCode
          : undefined;

        // Client-addressable rejections (quota 429, hook policy 4xx) keep
        // their status so OTLP exporters can react appropriately.
        if (statusCode && statusCode >= 400 && statusCode < 500) {
          // Cast needed: schema only enumerates 400/401/429 but hook
          // rejections can carry arbitrary 4xx codes (e.g. 403).
          return (reply as any).code(statusCode).send({
            partialSuccess: {
              rejectedLogRecords: -1,
              errorMessage,
            },
            ...(error instanceof CapabilityError ? { code: error.code } : {}),
            ...upgradeHintFor(error),
          });
        }

        console.error('[OTLP] Ingestion error:', errorMessage);

        // Server-side failures (e.g. a broken hook failing closed) are
        // retryable: 503, not 400 (400 makes OTLP exporters drop the batch).
        if (statusCode && statusCode >= 500) {
          return (reply as any).code(503).header('Retry-After', String(RETRY_AFTER_SECONDS)).send({
            partialSuccess: {
              rejectedLogRecords: -1,
              errorMessage: 'temporary ingestion failure',
            },
          });
        }

        return reply.code(400).send({
          partialSuccess: {
            rejectedLogRecords: -1,
            errorMessage,
          },
        });
      }
    },
  });

  /**
   * Health check endpoint for OTLP
   * Some OTLP clients check this before sending data
   */
  fastify.get('/v1/otlp/logs', async () => {
    return { status: 'ok' };
  });
};

export default otlpRoutes;
