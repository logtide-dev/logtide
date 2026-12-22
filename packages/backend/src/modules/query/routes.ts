import { ABSURD_DATE_MESSAGE, hasAbsurdDate } from '../../utils/date-range.js';
import { isValidTimeZone } from '@logtide/shared';
import type { FastifyPluginAsync } from 'fastify';
import { CONTEXT_DEFAULT_SIZE, CONTEXT_MAX_SIZE, LogNotFoundError, queryService } from './service.js';
import type { LogLevel } from '@logtide/shared';
import { db } from '../../database/index.js';
import { buildLogFilter, LogQueryError, type SearchMode } from './build-log-filter.js';
import { isEngineTimeout } from './explorer-routes.js';
import { logExplorerRoutes } from './explorer-routes.js';
import { logPatternsRoutes } from '../log-patterns/routes.js';
import {
  LOG_FILTER_QUERYSTRING_PROPERTIES,
  readLogFilterRequest,
  resolveAccessibleProjects,
} from './filter-params.js';
import { requireFullAccess, resolveQueryProjectId } from '../auth/guards.js';
import { auditLogService } from '../audit-log/service.js';
import { resolveTraceLookupProjects } from '../traces/trace-scope.js';
import { createSseStream } from '../streaming/bounded-stream.js';
import { takeStreamSlot, TOO_MANY_STREAMS } from '../streaming/stream-slots.js';
import { ACCESS_REMOVED, isActiveApiKey, isActiveUser, watchAccess } from '../streaming/access-watch.js';


async function verifyProjectAccess(projectId: string, userId: string): Promise<boolean> {
  const result = await db
    .selectFrom('projects')
    .innerJoin('organization_members', 'projects.organization_id', 'organization_members.organization_id')
    .select(['projects.id'])
    .where('projects.id', '=', projectId)
    .where('organization_members.user_id', '=', userId)
    .executeTakeFirst();

  return !!result;
}

const queryRoutes: FastifyPluginAsync = async (fastify) => {
  await fastify.register(logExplorerRoutes);
  await fastify.register(logPatternsRoutes);

  // GET /api/v1/logs - Search and filter logs
  fastify.get('/api/v1/logs', {
    schema: {
      description: 'Search and filter logs',
      tags: ['query'],
      querystring: {
        type: 'object',
        properties: {
          ...LOG_FILTER_QUERYSTRING_PROPERTIES,
          limit: { type: 'number', minimum: 1, maximum: 1000, default: 100 },
          offset: { type: 'number', minimum: 0, default: 0 },
          cursor: { type: 'string' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const query = request.query as Record<string, unknown> & {
        limit?: number;
        offset?: number;
        cursor?: string;
        projectId?: string | string[];
      };

      const read = readLogFilterRequest(query);
      if (!read.ok) return reply.code(400).send(read.body);

      // Resolve projectId enforcing API-key tenant boundary and membership
      const projectId = await resolveAccessibleProjects(request, reply, query.projectId);
      if (projectId === null) return;

      let logs;
      try {
        logs = await queryService.queryLogs({
          ...read.value,
          projectId,
          limit: query.limit || 100,
          offset: query.offset || 0,
          cursor: query.cursor,
        });
      } catch (err) {
        if (err instanceof LogQueryError) {
          return reply.code(400).send({ error: err.message, position: err.position });
        }
        // A read that reaches the engine's own limit is the same answer to the user.
        if (isEngineTimeout(err)) {
          return reply.code(503).send({
            error: 'The query took too long to run. Narrow the time range or pick a service and try again.',
          });
        }
        throw err;
      }

      const { q, service, level, traceId, sessionId, searchMode } = read.value;
      void auditLogService.record({
        action: 'data.logs_searched',
        target: { type: 'project', id: Array.isArray(projectId) ? projectId.join(',') : projectId },
        metadata: { q, service, level, traceId, sessionId, searchMode },
        organizationId: null,
      }, { buffered: true });

      return logs;
    },
  });

  // GET /api/v1/logs/trace/:traceId - Get logs by trace ID
  fastify.get('/api/v1/logs/trace/:traceId', {
    schema: {
      description: 'Get logs by trace ID',
      tags: ['query'],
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
      const resolvedProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedProjectId === null) return; // 403 already sent
      const projectId = resolvedProjectId as string | undefined;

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

      // Same lookup as the trace detail: every readable project of the organization.
      const projects = await resolveTraceLookupProjects(projectId, request.user?.id);
      const logs = await queryService.getLogsByTraceId(projects.map((p) => p.id), traceId);

      void auditLogService.record({
        action: 'data.trace_viewed',
        target: { type: 'trace', id: traceId },
        metadata: { projectId },
        organizationId: null,
      }, { buffered: true });

      return { logs };
    },
  });

  // GET /api/v1/logs/context - Logs before and after a reference log
  fastify.get('/api/v1/logs/context', {
    schema: {
      description: 'Get log context (logs before and after a reference log)',
      tags: ['query'],
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          time: { type: 'string', format: 'date-time' },
          logId: { type: 'string', format: 'uuid' },
          before: { type: 'integer', minimum: 0, maximum: CONTEXT_MAX_SIZE, default: CONTEXT_DEFAULT_SIZE },
          after: { type: 'integer', minimum: 0, maximum: CONTEXT_MAX_SIZE, default: CONTEXT_DEFAULT_SIZE },
          sameService: { type: 'boolean', default: false },
          sameHost: { type: 'boolean', default: false },
        },
        required: ['time'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      // service / hostname are never read from the client: sameService and
      // sameHost use the reference log's own values.
      const { time, logId, before, after, sameService, sameHost, projectId: queryProjectId } = request.query as {
        time: string;
        logId?: string;
        before?: number;
        after?: number;
        sameService?: boolean;
        sameHost?: boolean;
        projectId?: string;
      };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedProjectId === null) return; // 403 already sent
      const projectId = resolvedProjectId as string | undefined;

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

      let context;
      try {
        context = await queryService.getLogContext({
          projectId,
          time: new Date(time),
          logId,
          before: before ?? CONTEXT_DEFAULT_SIZE,
          after: after ?? CONTEXT_DEFAULT_SIZE,
          sameService: sameService ?? false,
          sameHost: sameHost ?? false,
        });
      } catch (err) {
        if (err instanceof LogNotFoundError) {
          return reply.code(404).send({ error: err.message });
        }
        throw err;
      }

      void auditLogService.record({
        action: 'data.log_context_viewed',
        target: { type: 'project', id: projectId },
        metadata: { time, logId, before, after, sameService, sameHost },
        organizationId: null,
      }, { buffered: true });

      return context;
    },
  });

  // GET /api/v1/logs/:logId - Get a single log by ID
  fastify.get('/api/v1/logs/:logId', {
    schema: {
      description: 'Get a single log entry by ID',
      tags: ['query'],
      params: {
        type: 'object',
        properties: {
          logId: { type: 'string', format: 'uuid' },
        },
        required: ['logId'],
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

      const { logId } = request.params as { logId: string };
      const { projectId: queryProjectId } = request.query as { projectId?: string };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedProjectId === null) return; // 403 already sent
      const projectId = resolvedProjectId as string | undefined;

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

      const log = await queryService.getLogById(logId, projectId);

      if (!log) {
        return reply.code(404).send({
          error: 'Log not found',
        });
      }

      void auditLogService.record({
        action: 'data.log_viewed',
        target: { type: 'log', id: logId },
        metadata: { projectId, service: log.service, level: log.level },
        organizationId: null,
      }, { buffered: true });

      return { log };
    },
  });

  // GET /api/v1/logs/aggregated - Get aggregated statistics
  fastify.get('/api/v1/logs/aggregated', {
    schema: {
      description: 'Get aggregated statistics with time buckets',
      tags: ['query'],
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          service: { type: 'string' },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
          interval: { type: 'string', enum: ['1m', '5m', '1h', '1d'], default: '1h' },
          timezone: { type: 'string', maxLength: 64 },
        },
        required: ['from', 'to'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { service, from, to, interval, timezone, projectId: queryProjectId } = request.query as {
        projectId?: string;
        service?: string;
        from: string;
        to: string;
        interval: '1m' | '5m' | '1h' | '1d';
        timezone?: string;
      };
      if (timezone !== undefined && !isValidTimeZone(timezone)) {
        return reply.code(400).send({ error: 'Unknown time zone' });
      }

      if (hasAbsurdDate(new Date(from), new Date(to))) {
        return reply.code(400).send({ error: ABSURD_DATE_MESSAGE });
      }

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedProjectId === null) return; // 403 already sent
      const projectId = resolvedProjectId as string | undefined;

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

      const stats = await queryService.getAggregatedStats({
        projectId,
        service,
        from: new Date(from),
        to: new Date(to),
        interval: interval || '1h',
        timeZone: timezone,
      });

      void auditLogService.record({
        action: 'data.stats_viewed',
        target: { type: 'project', id: projectId },
        metadata: { service, from, to, interval },
        organizationId: null,
      }, { buffered: true });

      return stats;
    },
  });

  // GET /api/v1/logs/top-services - Get top services by log count
  fastify.get('/api/v1/logs/top-services', {
    schema: {
      description: 'Get top services by log count',
      tags: ['query'],
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          limit: { type: 'number', minimum: 1, maximum: 50, default: 5 },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { limit, from, to, projectId: queryProjectId } = request.query as {
        projectId?: string;
        limit?: number;
        from?: string;
        to?: string;
      };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedProjectId === null) return; // 403 already sent
      const projectId = resolvedProjectId as string | undefined;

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

      const services = await queryService.getTopServices(
        projectId,
        limit || 5,
        from ? new Date(from) : undefined,
        to ? new Date(to) : undefined
      );

      void auditLogService.record({
        action: 'data.top_services_viewed',
        target: { type: 'project', id: projectId },
        metadata: { limit, from, to },
        organizationId: null,
      }, { buffered: true });

      return { services };
    },
  });

  // GET /api/v1/logs/services - Get all distinct services
  fastify.get('/api/v1/logs/services', {
    schema: {
      description: 'Get all distinct services for filter dropdowns',
      tags: ['query'],
      querystring: {
        type: 'object',
        properties: {
          projectId: {
            anyOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } }
            ]
          },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { from, to, projectId: queryProjectId } = request.query as {
        projectId?: string | string[];
        from?: string;
        to?: string;
      };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedProjectId === null) return; // 403 already sent
      const projectId = resolvedProjectId;

      if (!projectId) {
        return reply.code(400).send({
          error: 'Project context missing - provide projectId query parameter',
        });
      }

      if (request.user?.id) {
        const projectIds = Array.isArray(projectId) ? projectId : [projectId];
        for (const pid of projectIds) {
          const hasAccess = await verifyProjectAccess(pid, request.user.id);
          if (!hasAccess) {
            return reply.code(403).send({
              error: `Access denied - you do not have access to project ${pid}`,
            });
          }
        }
      }

      // Validate date parameters
      let fromDate: Date | undefined;
      let toDate: Date | undefined;

      if (from) {
        fromDate = new Date(from);
        if (isNaN(fromDate.getTime())) {
          return reply.code(400).send({
            error: 'Invalid date format for "from" parameter',
          });
        }
      }

      if (to) {
        toDate = new Date(to);
        if (isNaN(toDate.getTime())) {
          return reply.code(400).send({
            error: 'Invalid date format for "to" parameter',
          });
        }
      }

      const services = await queryService.getDistinctServices(
        projectId,
        fromDate,
        toDate
      );

      void auditLogService.record({
        action: 'data.services_listed',
        target: { type: 'project', id: Array.isArray(projectId) ? projectId.join(',') : projectId },
        metadata: { from, to },
        organizationId: null,
      }, { buffered: true });

      return { services };
    },
  });

  // GET /api/v1/logs/hostnames - Get all distinct hostnames
  fastify.get('/api/v1/logs/hostnames', {
    schema: {
      description: 'Get all distinct hostnames for filter dropdowns',
      tags: ['query'],
      querystring: {
        type: 'object',
        properties: {
          projectId: {
            anyOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } }
            ]
          },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { from, to, projectId: queryProjectId } = request.query as {
        projectId?: string | string[];
        from?: string;
        to?: string;
      };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedProjectId === null) return; // 403 already sent
      const projectId = resolvedProjectId;

      if (!projectId) {
        return reply.code(400).send({
          error: 'Project context missing - provide projectId query parameter',
        });
      }

      if (request.user?.id) {
        const projectIds = Array.isArray(projectId) ? projectId : [projectId];
        for (const pid of projectIds) {
          const hasAccess = await verifyProjectAccess(pid, request.user.id);
          if (!hasAccess) {
            return reply.code(403).send({
              error: `Access denied - you do not have access to project ${pid}`,
            });
          }
        }
      }

      // Validate date parameters
      let fromDate: Date | undefined;
      let toDate: Date | undefined;

      if (from) {
        fromDate = new Date(from);
        if (isNaN(fromDate.getTime())) {
          return reply.code(400).send({
            error: 'Invalid date format for "from" parameter',
          });
        }
      }

      if (to) {
        toDate = new Date(to);
        if (isNaN(toDate.getTime())) {
          return reply.code(400).send({
            error: 'Invalid date format for "to" parameter',
          });
        }
      }

      const hostnames = await queryService.getDistinctHostnames(
        projectId,
        fromDate,
        toDate
      );

      void auditLogService.record({
        action: 'data.hostnames_listed',
        target: { type: 'project', id: Array.isArray(projectId) ? projectId.join(',') : projectId },
        metadata: { from, to },
        organizationId: null,
      }, { buffered: true });

      return { hostnames };
    },
  });

  // GET /api/v1/logs/stream - Live tail logs with Server-Sent Events
  fastify.get('/api/v1/logs/stream', {
    schema: {
      description: 'Live tail logs via Server-Sent Events',
      tags: ['query'],
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          service: { type: 'string' },
          level: { type: 'string', enum: ['debug', 'info', 'warn', 'error', 'critical'] },
          // No schema length limit: buildLogFilter rejects a too long q with a
          // position, like every other q problem.
          q: { type: 'string' },
          searchMode: { type: 'string', enum: ['fulltext', 'substring'], default: 'fulltext' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { service, level, q, searchMode, projectId: queryProjectId } = request.query as {
        service?: string;
        level?: LogLevel;
        q?: string;
        searchMode?: SearchMode;
        projectId?: string;
      };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedProjectId === null) return; // 403 already sent
      const projectId = resolvedProjectId as string | undefined;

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

      // Validate q before any SSE header goes out, so a bad query is a plain
      // 400 with the same body as GET /api/v1/logs. The filtering itself
      // happens in the engine on every poll (queryLogs -> prepare), so the
      // 100-row poll limit applies after the query, not before it.
      try {
        buildLogFilter({ q, searchMode, service, level });
      } catch (err) {
        if (err instanceof LogQueryError) {
          return reply.code(400).send({ error: err.message, position: err.position });
        }
        throw err;
      }

      void auditLogService.record({
        action: 'data.logs_streamed',
        target: { type: 'project', id: projectId },
        metadata: { service, level, q, searchMode },
        organizationId: null,
      }, { buffered: true });

      const release = await takeStreamSlot(request.user?.id ?? `key:${request.apiKeyId}`);
      if (!release) return reply.code(429).send({ error: TOO_MANY_STREAMS });
      reply.raw.once('close', release);
      if (reply.raw.destroyed) release();

      reply.raw.setHeader('Access-Control-Allow-Origin', '*');
      reply.raw.setHeader('Access-Control-Allow-Credentials', 'false');

      // Set headers for SSE
      reply.raw.setHeader('Content-Type', 'text/event-stream');
      reply.raw.setHeader('Cache-Control', 'no-cache');
      reply.raw.setHeader('Connection', 'keep-alive');

      // Track last timestamp and sent IDs to avoid duplicates
      let lastTimestamp = new Date();
      let sentIds = new Set<string>();

      // Send initial connection message
      const stream = createSseStream(reply.raw);
      stream.send(`data: ${JSON.stringify({ type: 'connected', timestamp: new Date() })}\n\n`);

      // Poll for new logs every second
      let polling = false;
      const intervalId = setInterval(async () => {
        // Re-entrancy guard: skip this tick if the previous poll is still running
        // (a slow query must not overlap and corrupt lastTimestamp/sentIds).
        // A client that is behind is not read for: the next poll covers the gap.
        if (polling || stream.full()) return;
        polling = true;
        try {
          const newLogs = await queryService.queryLogs({
            projectId,
            service,
            level,
            q,
            searchMode,
            from: lastTimestamp,
            to: new Date(),
            limit: 100,
            offset: 0,
            // Live tail must see fresh data; the 60s query cache would stall it.
            skipCache: true,
          });

          if (newLogs.logs.length > 0) {
            // Filter out already-sent logs
            const unseenLogs = newLogs.logs.filter((log: any) => !sentIds.has(log.id));

            if (unseenLogs.length > 0) {
              // Update last timestamp from the max time across all fetched logs.
              // queryLogs returns DESC-sorted by default, but compute max
              // defensively so this doesn't silently break if the sort changes.
              let maxTimeMs = lastTimestamp.getTime();
              for (const log of newLogs.logs) {
                const t = new Date(log.time).getTime();
                if (t > maxTimeMs) maxTimeMs = t;
              }
              lastTimestamp = new Date(maxTimeMs);

              // Rebuild sentIds with only logs at the latest timestamp to bound memory
              sentIds = new Set<string>();
              for (const log of newLogs.logs) {
                if (new Date(log.time).getTime() === maxTimeMs) {
                  sentIds.add(log.id);
                }
              }

              // Send each new log as separate event
              for (const log of unseenLogs) {
                stream.send(`data: ${JSON.stringify({ type: 'log', data: log })}\n\n`, 1);
              }
            }
          }

          // Send heartbeat to keep connection alive
          stream.send(`: heartbeat\n\n`);
        } catch (error) {
          console.error('Error in SSE stream:', error);
          clearInterval(intervalId);
          stream.end();
        } finally {
          polling = false;
        }
      }, 1000);

      const userId: string | undefined = request.user?.id;
      const unwatch = watchAccess({
        userId,
        stillAllowed: async () =>
          userId
            ? (await isActiveUser(userId)) && (await verifyProjectAccess(projectId, userId))
            : isActiveApiKey(request.apiKeyId, request.projectId),
        revoke: () => {
          clearInterval(intervalId);
          stream.end(`data: ${JSON.stringify({ type: 'stopped', reason: ACCESS_REMOVED })}\n\n`);
        },
      });

      // Clean up on client disconnect
      request.raw.on('close', () => {
        clearInterval(intervalId);
        unwatch();
        console.log('SSE client disconnected');
      });
    },
  });

  // GET /api/v1/logs/top-errors - Get top error messages
  fastify.get('/api/v1/logs/top-errors', {
    schema: {
      description: 'Get top error messages',
      tags: ['query'],
      querystring: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          limit: { type: 'number', minimum: 1, maximum: 50, default: 10 },
          from: { type: 'string', format: 'date-time' },
          to: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const { limit, from, to, projectId: queryProjectId } = request.query as {
        projectId?: string;
        limit?: number;
        from?: string;
        to?: string;
      };

      // Resolve projectId enforcing API-key tenant boundary
      const resolvedProjectId = await resolveQueryProjectId(request, reply, queryProjectId);
      if (resolvedProjectId === null) return; // 403 already sent
      const projectId = resolvedProjectId as string | undefined;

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

      const errors = await queryService.getTopErrors(
        projectId,
        limit || 10,
        from ? new Date(from) : undefined,
        to ? new Date(to) : undefined
      );

      void auditLogService.record({
        action: 'data.top_errors_viewed',
        target: { type: 'project', id: projectId },
        metadata: { limit, from, to },
        organizationId: null,
      }, { buffered: true });

      return { errors };
    },
  });
};

export default queryRoutes;
