import { ABSURD_DATE_MESSAGE, hasAbsurdDate } from '../../utils/date-range.js';
import type { FastifyPluginAsync } from 'fastify';
import { tracesService } from './service.js';
import { requireFullAccess, resolveQueryProjectId } from '../auth/guards.js';
import { resolveProjectsAccess, verifyProjectAccess } from '../auth/verify-project-access.js';
import { sendQueryError } from './query-errors.js';
import { parseListScope, resolveScopeProjects, TRACE_FILTER_QUERY_PROPERTIES } from './list-params.js';
import { createLiveTailPoll } from './live-tail.js';
import { resolveTraceLookupProjects } from './trace-scope.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createSseStream } from '../streaming/bounded-stream.js';
import { leftBeforeSetup, takeStreamSlot, TOO_MANY_STREAMS } from '../streaming/stream-slots.js';
import { ACCESS_REMOVED, isActiveCaller, isActiveUser, watchAccess } from '../streaming/access-watch.js';

/** Span cap of GET /api/v1/traces/:traceId/spans (also the default limit). */
const TRACE_SPANS_MAX_LIMIT = 10000;

/** Most traces one list request returns. */
const TRACE_LIST_MAX_LIMIT = 200;

/** Facet values per list: default, and the cap larger requests are clamped to. */
const TRACE_FACETS_DEFAULT_LIMIT = 20;
const TRACE_FACETS_MAX_LIMIT = 100;

/**
 * Project scope of the APM read endpoints: one id, a comma list or a repeated
 * key, resolved and authorized by resolveScopeProjects (API key boundary,
 * session access, one organization, soft-deleted projects left out). One id
 * as a plain string, several as a list (the shape the reservoir takes). Sends
 * 400/403 itself and returns null when the request must stop.
 */
async function resolveProjectScope(
  request: FastifyRequest,
  reply: FastifyReply,
  queryProjectId: string | undefined
): Promise<string | string[] | null> {
  const projectIds = await resolveScopeProjects(request, reply, queryProjectId);
  if (!projectIds) return null;
  return projectIds.length === 1 ? projectIds[0] : projectIds;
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
          touches: scope.touches,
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
          touches: scope.touches,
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
          timezone: { type: 'string', maxLength: 64 },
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

      // Only the app sends a zone here; one this server does not know gives UTC days.
      const { timezone } = request.query as { timezone?: string };
      if (hasAbsurdDate(window.from!, window.to!)) {
        return reply.code(400).send({ error: ABSURD_DATE_MESSAGE });
      }

      try {
        return await tracesService.getVolume({
          timeZone: timezone,
          projectId: scope.projectId,
          service: scope.service,
          rootService: scope.rootService,
          touches: scope.touches,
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

      const release = await takeStreamSlot(request.user?.id ?? `key:${request.apiKeyId}`);
      if (!release) return reply.code(429).send({ error: TOO_MANY_STREAMS });
      if (leftBeforeSetup(reply, release)) return;
      reply.raw.once('close', release);

      reply.raw.setHeader('Access-Control-Allow-Origin', '*');
      reply.raw.setHeader('Access-Control-Allow-Credentials', 'false');
      reply.raw.setHeader('Content-Type', 'text/event-stream');
      reply.raw.setHeader('Cache-Control', 'no-cache');
      reply.raw.setHeader('Connection', 'keep-alive');

      const stream = createSseStream(reply.raw);
      stream.send(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date() })}\n\n`);

      const poll = createLiveTailPoll({
        list: async (from, to) =>
          (await tracesService.listTraces({
            projectId: scope.projectId,
            service: scope.service,
            rootService: scope.rootService,
            touches: scope.touches,
            error: scope.error,
            minDurationMs: scope.minDurationMs,
            maxDurationMs: scope.maxDurationMs,
            operation: scope.operation,
            operationExact: scope.operationExact,
            attributeFilters: scope.attributeFilters,
            durationComparisons: scope.durationComparisons,
            spanCountComparisons: scope.spanCountComparisons,
            from,
            to,
            limit: 100,
            offset: 0,
            // Only the rows are used: the count would run every second for nothing.
            skipTotal: true,
          })).traces,
        send: (t) => stream.send(`data: ${JSON.stringify({ type: 'trace', data: t })}\n\n`, 1),
        beat: () => stream.send(`: heartbeat\n\n`),
        stop: (reason) => {
          clearInterval(intervalId);
          stream.end(reason ? `data: ${JSON.stringify({ type: 'stopped', reason })}\n\n` : undefined);
        },
      });
      // A client that is behind is not read for: the next poll covers the gap.
      const intervalId = setInterval(() => {
        if (!stream.full()) void poll();
      }, 1000);

      const userId: string | undefined = request.user?.id;
      const unwatch = watchAccess({
        userId,
        stillAllowed: async () => {
          if (!userId) return isActiveCaller(request.apiKeyId, request.projectId);
          if (!(await isActiveUser(userId))) return false;
          return Array.isArray(scope.projectId)
            ? (await resolveProjectsAccess(scope.projectId, userId)) !== null
            : verifyProjectAccess(scope.projectId, userId);
        },
        revoke: () => {
          clearInterval(intervalId);
          stream.end(`data: ${JSON.stringify({ type: 'stopped', reason: ACCESS_REMOVED })}\n\n`);
        },
      });

      request.raw.on('close', () => {
        clearInterval(intervalId);
        unwatch();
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

      const projectId = await resolveProjectScope(request, reply, queryProjectId);
      if (!projectId) return;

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

      const projectId = await resolveProjectScope(request, reply, queryProjectId);
      if (!projectId) return;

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

      const projectId = await resolveProjectScope(request, reply, queryProjectId);
      if (!projectId) return;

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

      const projectId = await resolveProjectScope(request, reply, queryProjectId);
      if (!projectId) return;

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

  // Totals of the list under its filters, parsed by the same function.
  fastify.get('/api/v1/traces/stats/filtered', {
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
        return await tracesService.getFilteredStats({
          projectId: scope.projectId,
          service: scope.service,
          rootService: scope.rootService,
          touches: scope.touches,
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
