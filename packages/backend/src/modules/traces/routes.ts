import type { FastifyPluginAsync } from 'fastify';
import { tracesService } from './service.js';
import { requireFullAccess, resolveQueryProjectId } from '../auth/guards.js';
import { verifyProjectAccess } from '../auth/verify-project-access.js';
import { QueryTimeoutError } from '@logtide/reservoir';
import { sendQueryError } from './query-errors.js';
import { parseListScope, TRACE_FILTER_QUERY_PROPERTIES } from './list-params.js';
import { resolveTraceLookupProjects } from './trace-scope.js';
import type { FastifyReply, FastifyRequest } from 'fastify';

/** Span cap of GET /api/v1/traces/:traceId/spans (also the default limit). */
const TRACE_SPANS_MAX_LIMIT = 10000;

/** Most traces one list request returns. */
const TRACE_LIST_MAX_LIMIT = 200;

/** Facet values per list: default, and the cap larger requests are clamped to. */
const TRACE_FACETS_DEFAULT_LIMIT = 20;
const TRACE_FACETS_MAX_LIMIT = 100;

/**
 * Single-project scope for the APM read endpoints: API-key boundary via
 * resolveQueryProjectId, then session project access. Sends 400/403 itself
 * and returns null when the request must stop.
 */
async function resolveProjectScope(
  request: FastifyRequest,
  reply: FastifyReply,
  queryProjectId: string | undefined
): Promise<string | null> {
  const resolved = await resolveQueryProjectId(request, reply, queryProjectId);
  if (resolved === null) return null; // 403 already sent

  const projectId = Array.isArray(resolved) ? resolved[0] : resolved;
  if (!projectId) {
    reply.code(400).send({ error: 'Project context missing - provide projectId query parameter' });
    return null;
  }

  const user = (request as any).user;
  if (user?.id) {
    const hasAccess = await verifyProjectAccess(projectId, user.id);
    if (!hasAccess) {
      reply.code(403).send({ error: 'Access denied - you do not have access to this project' });
      return null;
    }
  }

  return projectId;
}

/** Parses an optional from/to pair; sends 400 and returns null when from is after to. */
function resolveWindow(
  reply: FastifyReply,
  from: string | undefined,
  to: string | undefined
): { from?: Date; to?: Date } | null {
  const fromDate = from ? new Date(from) : undefined;
  const toDate = to ? new Date(to) : undefined;
  if (fromDate && toDate && fromDate.getTime() > toDate.getTime()) {
    reply.code(400).send({ error: 'from must not be after to' });
    return null;
  }
  return { from: fromDate, to: toDate };
}

const tracesRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/v1/traces', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          ...TRACE_FILTER_QUERY_PROPERTIES,
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
          sortBy: { type: 'string', enum: ['start_time', 'duration'] },
          sortOrder: { type: 'string', enum: ['asc', 'desc'] },
          limit: { type: 'number', minimum: 1, maximum: TRACE_LIST_MAX_LIMIT, default: 50 },
          offset: { type: 'number', minimum: 0, default: 0 },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { sortBy, sortOrder, limit, offset } = request.query as {
        sortBy?: 'start_time' | 'duration';
        sortOrder?: 'asc' | 'desc';
        limit?: number;
        offset?: number;
      };

      const scope = await parseListScope(request, reply);
      if (!scope) return;

      try {
        return await tracesService.listTraces({
          projectId: scope.projectId,
          service: scope.service,
          rootService: scope.rootService,
          error: scope.error,
          from: scope.from,
          to: scope.to,
          minDurationMs: scope.minDurationMs,
          maxDurationMs: scope.maxDurationMs,
          operation: scope.operation,
          operationExact: scope.operationExact,
          attributeFilters: scope.attributeFilters,
          durationComparisons: scope.durationComparisons,
          spanCountComparisons: scope.spanCountComparisons,
          sortBy,
          sortOrder,
          limit: limit || 50,
          offset: offset || 0,
        });
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  fastify.get('/api/v1/traces/facets', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          ...TRACE_FILTER_QUERY_PROPERTIES,
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
          // Values above the cap are clamped, not refused.
          limit: { type: 'integer', minimum: 1, default: TRACE_FACETS_DEFAULT_LIMIT },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { limit } = request.query as { limit?: number };

      const scope = await parseListScope(request, reply);
      if (!scope) return;

      const window = resolveWindow(reply, request.query.from, request.query.to);
      if (!window) return;

      try {
        return await tracesService.getFacets({
          projectId: scope.projectId,
          service: scope.service,
          rootService: scope.rootService,
          error: scope.error,
          from: scope.from,
          to: scope.to,
          minDurationMs: scope.minDurationMs,
          maxDurationMs: scope.maxDurationMs,
          operation: scope.operation,
          operationExact: scope.operationExact,
          attributeFilters: scope.attributeFilters,
          durationComparisons: scope.durationComparisons,
          spanCountComparisons: scope.spanCountComparisons,
          limit: Math.min(limit ?? TRACE_FACETS_DEFAULT_LIMIT, TRACE_FACETS_MAX_LIMIT),
        });
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  fastify.get('/api/v1/traces/volume', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          ...TRACE_FILTER_QUERY_PROPERTIES,
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
        required: ['from', 'to'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const scope = await parseListScope(request, reply);
      if (!scope) return;

      const window = resolveWindow(reply, request.query.from, request.query.to);
      if (!window) return;

      try {
        return await tracesService.getVolume({
          projectId: scope.projectId,
          service: scope.service,
          rootService: scope.rootService,
          error: scope.error,
          from: window.from!,
          to: window.to!,
          minDurationMs: scope.minDurationMs,
          maxDurationMs: scope.maxDurationMs,
          operation: scope.operation,
          operationExact: scope.operationExact,
          attributeFilters: scope.attributeFilters,
          durationComparisons: scope.durationComparisons,
          spanCountComparisons: scope.spanCountComparisons,
        });
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  // Live tail stream (SSE) - must be registered before :traceId wildcard
  fastify.get('/api/v1/traces/stream', {
    schema: {
      description: 'Live tail traces via Server-Sent Events',
      tags: ['traces'],
      // The same filters as the list, parsed by the same function, so the tail and the list agree.
      querystring: {
        type: 'object',
        properties: { ...TRACE_FILTER_QUERY_PROPERTIES },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      // Project boundary, access check and filter parsing (400 / 403 already sent when null).
      const scope = await parseListScope(request, reply);
      if (!scope) return;

      reply.raw.setHeader('Access-Control-Allow-Origin', '*');
      reply.raw.setHeader('Access-Control-Allow-Credentials', 'false');
      reply.raw.setHeader('Content-Type', 'text/event-stream');
      reply.raw.setHeader('Cache-Control', 'no-cache');
      reply.raw.setHeader('Connection', 'keep-alive');

      let lastTimestamp = new Date();
      let sentIds = new Set<string>();

      reply.raw.write(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date() })}\n\n`);

      const intervalId = setInterval(async () => {
        try {
          const result = await tracesService.listTraces({
            projectId: scope.projectId,
            service: scope.service,
            rootService: scope.rootService,
            error: scope.error,
            minDurationMs: scope.minDurationMs,
            maxDurationMs: scope.maxDurationMs,
            operation: scope.operation,
            operationExact: scope.operationExact,
            attributeFilters: scope.attributeFilters,
            durationComparisons: scope.durationComparisons,
            spanCountComparisons: scope.spanCountComparisons,
            from: lastTimestamp,
            to: new Date(),
            limit: 100,
            offset: 0,
            // Only the rows are used: the count would run every second for nothing.
            skipTotal: true,
          });

          if (result.traces.length > 0) {
            const fresh = result.traces.filter((t) => !sentIds.has(t.trace_id));
            if (fresh.length > 0) {
              let maxTimeMs = lastTimestamp.getTime();
              for (const t of result.traces) {
                const tMs = new Date(t.start_time).getTime();
                if (tMs > maxTimeMs) maxTimeMs = tMs;
              }
              lastTimestamp = new Date(maxTimeMs);

              // Rebuild sentIds with just the latest-bucket trace_ids to bound memory.
              sentIds = new Set<string>();
              for (const t of result.traces) {
                if (new Date(t.start_time).getTime() === maxTimeMs) {
                  sentIds.add(t.trace_id);
                }
              }

              for (const t of fresh) {
                reply.raw.write(`data: ${JSON.stringify({ type: 'trace', data: t })}\n\n`);
              }
            }
          }

          reply.raw.write(`: heartbeat\n\n`);
        } catch (e) {
          // A poll stopped by the time limit sent nothing and moved nothing: the next one covers its window.
          if (e instanceof QueryTimeoutError) {
            reply.raw.write(`: heartbeat\n\n`);
            return;
          }
          console.error('Error in traces SSE stream:', e);
          clearInterval(intervalId);
          reply.raw.end();
        }
      }, 1000);

      request.raw.on('close', () => {
        clearInterval(intervalId);
      });
    },
  });

  // Static routes MUST be registered before :traceId wildcard
  fastify.get('/api/v1/traces/operations', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          service: { type: 'string' },
          operation: { type: 'string', maxLength: 500 },
          kinds: { type: 'string', enum: ['all'] },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { projectId: queryProjectId, service, operation, kinds, from, to, limit } = request.query as {
        projectId?: string;
        service?: string;
        operation?: string;
        kinds?: 'all';
        from?: string;
        to?: string;
        limit?: number;
      };

      const projectId = await resolveProjectScope(request, reply, queryProjectId);
      if (!projectId) return;

      const window = resolveWindow(reply, from, to);
      if (!window) return;

      try {
        const operations = await tracesService.getOperations({
          projectId,
          service: service || undefined,
          operation: operation || undefined,
          allKinds: kinds === 'all',
          from: window.from,
          to: window.to,
          limit: limit || 50,
        });

        return { operations };
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  fastify.get('/api/v1/traces/latency-histogram', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          service: { type: 'string' },
          operation: { type: 'string', maxLength: 500 },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { projectId: queryProjectId, service, operation, from, to } = request.query as {
        projectId?: string;
        service?: string;
        operation?: string;
        from?: string;
        to?: string;
      };

      const projectId = await resolveProjectScope(request, reply, queryProjectId);
      if (!projectId) return;

      const window = resolveWindow(reply, from, to);
      if (!window) return;

      return tracesService.getLatencyHistogram({
        projectId,
        service: service || undefined,
        operation: operation || undefined,
        from: window.from,
        to: window.to,
      });
    },
  });

  fastify.get('/api/v1/traces/services', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { projectId: queryProjectId } = request.query as { projectId?: string };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedServicesProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedServicesProjectId === null) return; // 403 already sent
      const projectId = resolvedServicesProjectId as string | undefined;

      if (!projectId) {
        return reply.code(400).send({
          error: 'Project context missing - provide projectId query parameter',
        });
      }

      if (request.user?.id) {
        const hasAccess = await verifyProjectAccess(projectId, request.user.id);
        if (!hasAccess) {
          return reply.code(403).send({
            error: 'Access denied - you do not have access to this project',
          });
        }
      }

      const services = await tracesService.getServices(projectId);

      return { services };
    },
  });

  fastify.get('/api/v1/traces/dependencies', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { projectId: queryProjectId, from, to } = request.query as {
        projectId?: string;
        from?: string;
        to?: string;
      };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedDepsProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedDepsProjectId === null) return; // 403 already sent
      const projectId = resolvedDepsProjectId as string | undefined;

      if (!projectId) {
        return reply.code(400).send({
          error: 'Project context missing - provide projectId query parameter',
        });
      }

      if (request.user?.id) {
        const hasAccess = await verifyProjectAccess(projectId, request.user.id);
        if (!hasAccess) {
          return reply.code(403).send({
            error: 'Access denied - you do not have access to this project',
          });
        }
      }

      const dependencies = await tracesService.getServiceDependencies(
        projectId,
        from ? new Date(from) : undefined,
        to ? new Date(to) : undefined
      );

      return dependencies;
    },
  });

  fastify.get('/api/v1/traces/service-map', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { projectId: queryProjectId, from, to } = request.query as {
        projectId?: string;
        from?: string;
        to?: string;
      };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedSvcMapProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedSvcMapProjectId === null) return; // 403 already sent
      const projectId = resolvedSvcMapProjectId as string | undefined;

      if (!projectId) {
        return reply.code(400).send({
          error: 'Project context missing - provide projectId query parameter',
        });
      }

      if (request.user?.id) {
        const hasAccess = await verifyProjectAccess(projectId, request.user.id);
        if (!hasAccess) {
          return reply.code(403).send({
            error: 'Access denied - you do not have access to this project',
          });
        }
      }

      const data = await tracesService.getEnrichedServiceDependencies(
        projectId,
        from ? new Date(from) : undefined,
        to ? new Date(to) : undefined
      );

      return data;
    },
  });

  fastify.get('/api/v1/traces/stats', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          service: { type: 'string' },
          operation: { type: 'string', maxLength: 500 },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { projectId: queryProjectId, from, to, service, operation } = request.query as {
        projectId?: string;
        from?: string;
        to?: string;
        service?: string;
        operation?: string;
      };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedStatsProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedStatsProjectId === null) return; // 403 already sent
      const projectId = resolvedStatsProjectId as string | undefined;

      if (!projectId) {
        return reply.code(400).send({
          error: 'Project context missing - provide projectId query parameter',
        });
      }

      if (request.user?.id) {
        const hasAccess = await verifyProjectAccess(projectId, request.user.id);
        if (!hasAccess) {
          return reply.code(403).send({
            error: 'Access denied - you do not have access to this project',
          });
        }
      }

      try {
        return await tracesService.getStats(
          projectId,
          from ? new Date(from) : undefined,
          to ? new Date(to) : undefined,
          { service: service || undefined, operation: operation || undefined }
        );
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  // Wildcard routes AFTER static routes
  fastify.get('/api/v1/traces/:traceId', {
    schema: {
      params: {
        type: 'object',
        properties: {
          traceId: { type: 'string' },
        },
        required: ['traceId'],
      },
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { traceId } = request.params as { traceId: string };
      const { projectId: queryProjectId } = request.query as { projectId?: string };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedTraceProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedTraceProjectId === null) return; // 403 already sent
      const projectId = resolvedTraceProjectId as string | undefined;

      if (!projectId) {
        return reply.code(400).send({
          error: 'Project context missing - provide projectId query parameter',
        });
      }

      if (request.user?.id) {
        const hasAccess = await verifyProjectAccess(projectId, request.user.id);
        if (!hasAccess) {
          return reply.code(403).send({
            error: 'Access denied - you do not have access to this project',
          });
        }
      }

      // projectId is the entry point: the trace is read from every project of
      // its organization the user can read (an API key stays on its project).
      const projects = await resolveTraceLookupProjects(projectId, request.user?.id);
      const trace = await tracesService.getTrace(traceId, projects.map((p) => p.id));

      if (!trace) {
        return reply.code(404).send({
          error: 'Trace not found',
        });
      }

      return trace;
    },
  });

  fastify.get('/api/v1/traces/:traceId/spans', {
    schema: {
      params: {
        type: 'object',
        properties: {
          traceId: { type: 'string' },
        },
        required: ['traceId'],
      },
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: TRACE_SPANS_MAX_LIMIT, default: TRACE_SPANS_MAX_LIMIT },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { traceId } = request.params as { traceId: string };
      const { projectId: queryProjectId, limit } = request.query as { projectId?: string; limit: number };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedSpansProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedSpansProjectId === null) return; // 403 already sent
      const projectId = resolvedSpansProjectId as string | undefined;

      if (!projectId) {
        return reply.code(400).send({
          error: 'Project context missing - provide projectId query parameter',
        });
      }

      if (request.user?.id) {
        const hasAccess = await verifyProjectAccess(projectId, request.user.id);
        if (!hasAccess) {
          return reply.code(403).send({
            error: 'Access denied - you do not have access to this project',
          });
        }
      }

      // Same lookup as GET /traces/:traceId: every readable project of the organization.
      const projects = await resolveTraceLookupProjects(projectId, request.user?.id);
      const projectIds = projects.map((p) => p.id);
      const names = new Map(projects.map((p) => [p.id, p.name]));
      const [spans, trace] = await Promise.all([
        tracesService.getTraceSpans(traceId, projectIds, { limit }),
        tracesService.getTrace(traceId, projectIds),
      ]);

      // total = spans in the whole trace (summary), so a capped response can say so.
      // Below the cap every span is here: the summary also counts repeated span
      // ids, which the lookup returns once.
      return {
        spans: spans.map((s) => ({ ...s, project_name: names.get(s.project_id) ?? '' })),
        total: spans.length < limit ? spans.length : Math.max(trace?.span_count ?? 0, spans.length),
      };
    },
  });

};

export default tracesRoutes;
