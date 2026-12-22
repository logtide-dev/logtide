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
import { parseOtlpTracesJson, parseOtlpTracesProtobuf, transformOtlpToSpans } from './trace-transformer.js';
import { detectContentType, isGzipCompressed, decompressGzip } from './parser.js';
import { tracesService } from '../traces/service.js';
import { config } from '../../config/index.js';
import { getIngestProject } from '../projects/trace-sampling.js';
import { context } from '@logtide/shared/context';
import { assertOrganizationActive, assertWithinUsageQuota, CapabilityError } from '../../capabilities/index.js';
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

/**
 * Success body of an export: spans dropped for invalid ids plus spans dropped
 * because PII masking failed and spans the storage did not take. errorMessage is present only when something was
 * rejected, built from the non-zero parts.
 */
export function buildPartialSuccess(
  invalidIds: number,
  maskingDropped: number,
  storageRejected = 0,
  /** How many of storageRejected are for an id that is taken. */
  idTaken = 0
): { partialSuccess: { rejectedSpans: number; errorMessage?: string } } {
  const rejectedSpans = invalidIds + maskingDropped + storageRejected;
  if (rejectedSpans === 0) return { partialSuccess: { rejectedSpans: 0 } };
  const parts: string[] = [];
  const spans = (n: number) => `${n} ${n === 1 ? 'span' : 'spans'}`;
  if (invalidIds > 0) parts.push(`${spans(invalidIds)} with invalid ids`);
  if (maskingDropped > 0) parts.push(`${spans(maskingDropped)} failed PII masking`);
  if (idTaken > 0) parts.push(`${spans(idTaken)} with the id and start time of a span of another project`);
  if (storageRejected > idTaken) parts.push(`${spans(storageRejected - idTaken)} not stored`);
  return { partialSuccess: { rejectedSpans, errorMessage: parts.join(', ') } };
}

const otlpTraceRoutes: FastifyPluginAsync = async (fastify) => {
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

        // Transform to LogTide format
        const { spans, traces, skipped } = transformOtlpToSpans(otlpRequest);

        if (spans.length === 0) {
          // Empty request is valid per OTLP spec; report spans dropped for bad ids.
          return buildPartialSuccess(skipped, 0);
        }

        // Capability: hard-block span ingestion when over the tracing quota (#214)
        // or the combined telemetry byte quota.
        // Establish the org context so assertWithinUsageQuota can read it, then ingest.
        // The quotas are checked after sampling: a request with nothing left to
        // store uses none. Sampled out spans are accepted, so not reported below.
        const outcome = await context.runAsSystem('otlp:trace-ingest', async () => {
          return context.with({ organizationId: project.organizationId }, async () => {
            await assertOrganizationActive(project.organizationId);
            return tracesService.ingestSpans(spans, traces, projectId, project.organizationId, {
              traceSampleRate: project.traceSampleRate,
              beforeStore: async () => {
                await assertWithinUsageQuota('tracing.max_spans_monthly');
                await assertWithinUsageQuota('telemetry.max_bytes_monthly');
              },
            });
          });
        }).catch((err: unknown) => {
          throw asIngestError(err);
        });

        return buildPartialSuccess(skipped, outcome.maskingDropped, outcome.storageRejected, outcome.idTaken);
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
