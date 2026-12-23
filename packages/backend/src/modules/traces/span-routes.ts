import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { SpanAggregateOrderBy, SpanConversationSortBy } from '@logtide/reservoir';
import { requireFullAccess } from '../auth/guards.js';
import { sendQueryError } from './query-errors.js';
import {
  SPAN_FILTER_QUERY_PROPERTIES,
  SPAN_GROUP_BY_MAX,
  SPAN_ORDER_BY,
  parseGroupByParams,
  parseSpanScope,
} from './span-params.js';
import { spansService } from './span-service.js';
import { isValidTimeZone } from '@logtide/shared';
import { conversationsService } from './conversation-service.js';
import { tracesService } from './service.js';
import { resolveScopeProjects } from './list-params.js';
import { spanCosts } from '../ai-prices/service.js';
import { parseConversationScope } from './conversation-params.js';

const SPAN_LIST_MAX_LIMIT = 200;
const SPAN_LIST_MAX_OFFSET = 10_000;
const SPAN_AGGREGATE_MAX_LIMIT = 100;
const CONVERSATIONS_MAX_LIMIT = 100;
const CONVERSATIONS_MAX_OFFSET = 10_000;
const CONVERSATION_ID_MAX_LENGTH = 500;
const CONVERSATION_TURNS_MAX_LIMIT = 50;
const CONVERSATION_TURNS_MAX_OFFSET = 1000;
const SPAN_COSTS_MAX_SPANS = 2000;
const SPAN_RANK_PROPERTIES = {
  projectId: SPAN_FILTER_QUERY_PROPERTIES.projectId,
  from: SPAN_FILTER_QUERY_PROPERTIES.from,
  to: SPAN_FILTER_QUERY_PROPERTIES.to,
  service: { type: 'string', minLength: 1, maxLength: 500 },
  operation: { type: 'string', minLength: 1, maxLength: 500 },
  durationMs: { type: 'number', minimum: 0 },
} as const;

/** Sends the 400 and answers false for a `timezone` that is not a zone. */
function knownZone(request: { query: unknown }, reply: FastifyReply): boolean {
  const { timezone } = request.query as { timezone?: string };
  if (timezone === undefined || isValidTimeZone(timezone)) return true;
  reply.code(400).send({ error: 'Unknown time zone' });
  return false;
}

const spanRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/v1/spans', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          ...SPAN_FILTER_QUERY_PROPERTIES,
          sortBy: { type: 'string', enum: ['start_time', 'duration'] },
          sortOrder: { type: 'string', enum: ['asc', 'desc'] },
          limit: { type: 'integer', minimum: 1, maximum: SPAN_LIST_MAX_LIMIT, default: 50 },
          offset: { type: 'integer', minimum: 0, maximum: SPAN_LIST_MAX_OFFSET, default: 0 },
        },
        required: ['from', 'to'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;
      const { sortBy, sortOrder, limit, offset } = request.query;

      const scope = await parseSpanScope(request, reply);
      if (!scope) return;

      try {
        return await spansService.search({ ...scope, sortBy, sortOrder, limit: limit ?? 50, offset: offset ?? 0 });
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  fastify.get('/api/v1/spans/aggregate', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          ...SPAN_FILTER_QUERY_PROPERTIES,
          groupBy: { type: 'array', items: { type: 'string', maxLength: 210 }, maxItems: SPAN_GROUP_BY_MAX },
          orderBy: { type: 'string', enum: SPAN_ORDER_BY },
          limit: { type: 'integer', minimum: 1, maximum: SPAN_AGGREGATE_MAX_LIMIT },
          series: { type: 'boolean' },
          // Checked like on the other charts. Daily series carry percentiles and stay in UTC days.
          timezone: { type: 'string', maxLength: 64 },
        },
        required: ['from', 'to'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;
      const { groupBy, orderBy, limit, series } = request.query as {
        groupBy?: string[];
        orderBy?: SpanAggregateOrderBy;
        limit?: number;
        series?: boolean;
      };
      if (!knownZone(request, reply)) return;

      const scope = await parseSpanScope(request, reply);
      if (!scope) return;

      const dimensions = parseGroupByParams(groupBy);
      if (!dimensions.ok) return reply.code(400).send({ error: dimensions.error });

      try {
        return await spansService.aggregate({
          ...scope,
          groupBy: dimensions.dimensions,
          orderBy,
          limit,
          series: series === true,
        });
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  // The cost of the model calls of one trace, by span id.
  fastify.get('/api/v1/spans/costs', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: SPAN_FILTER_QUERY_PROPERTIES.projectId,
          traceId: { type: 'string', minLength: 1, maxLength: 128 },
        },
        required: ['traceId'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;
      const { projectId, traceId } = request.query as { projectId?: string; traceId: string };
      const projectIds = await resolveScopeProjects(request, reply, projectId);
      if (!projectIds) return;

      try {
        const spans = await tracesService.getTraceSpans(traceId, projectIds, { limit: SPAN_COSTS_MAX_SPANS });
        const costs = await spanCosts(spans.map((s) => ({ projectId: s.project_id, spanId: s.span_id, time: s.start_time, attributes: s.attributes })));
        return { costs: Object.fromEntries(costs) };
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  fastify.get('/api/v1/spans/conversations', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: SPAN_FILTER_QUERY_PROPERTIES.projectId,
          from: SPAN_FILTER_QUERY_PROPERTIES.from,
          to: SPAN_FILTER_QUERY_PROPERTIES.to,
          service: SPAN_FILTER_QUERY_PROPERTIES.service,
          hasService: { type: 'string', minLength: 1, maxLength: 500 },
          model: { type: 'string', minLength: 1, maxLength: 500 },
          hasErrors: { type: 'boolean' },
          q: { type: 'string', maxLength: CONVERSATION_ID_MAX_LENGTH },
          sortBy: { type: 'string', enum: ['lastAt', 'turns', 'calls', 'tokens', 'errors'] },
          sortOrder: { type: 'string', enum: ['asc', 'desc'] },
          limit: { type: 'integer', minimum: 1, maximum: CONVERSATIONS_MAX_LIMIT, default: 50 },
          offset: { type: 'integer', minimum: 0, maximum: CONVERSATIONS_MAX_OFFSET, default: 0 },
        },
        required: ['from', 'to'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;
      const { q, hasService, model, hasErrors, sortBy, sortOrder, limit, offset } = request.query as {
        q?: string;
        hasService?: string;
        model?: string;
        hasErrors?: boolean;
        sortBy?: SpanConversationSortBy;
        sortOrder?: 'asc' | 'desc';
        limit?: number;
        offset?: number;
      };

      // One conversation per id across the projects read.
      const scope = await parseConversationScope(request, reply);
      if (!scope) return;

      try {
        return await conversationsService.list({
          projectId: scope.projectId,
          from: scope.from,
          to: scope.to,
          service: scope.service,
          q: q || undefined,
          hasService,
          model,
          hasErrors,
          sortBy,
          sortOrder,
          limit: limit ?? 50,
          offset: offset ?? 0,
        });
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  // What the list can be filtered by: the services with traces and the models seen.
  fastify.get('/api/v1/spans/conversations/filters', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: SPAN_FILTER_QUERY_PROPERTIES.projectId,
          from: SPAN_FILTER_QUERY_PROPERTIES.from,
          to: SPAN_FILTER_QUERY_PROPERTIES.to,
        },
        required: ['from', 'to'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;

      const scope = await parseConversationScope(request, reply);
      if (!scope) return;

      try {
        return await conversationsService.filters({ projectId: scope.projectId, from: scope.from, to: scope.to });
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  // `id` is free text, so it travels as a query parameter and not in the path.
  fastify.get('/api/v1/spans/conversations/turns', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: SPAN_FILTER_QUERY_PROPERTIES.projectId,
          from: SPAN_FILTER_QUERY_PROPERTIES.from,
          to: SPAN_FILTER_QUERY_PROPERTIES.to,
          id: { type: 'string', minLength: 1, maxLength: CONVERSATION_ID_MAX_LENGTH },
          limit: { type: 'integer', minimum: 0, maximum: CONVERSATION_TURNS_MAX_LIMIT, default: 20 },
          offset: { type: 'integer', minimum: 0, maximum: CONVERSATION_TURNS_MAX_OFFSET, default: 0 },
        },
        required: ['from', 'to', 'id'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;
      const { id, limit, offset } = request.query as { id: string; limit?: number; offset?: number };

      const scope = await parseConversationScope(request, reply);
      if (!scope) return;

      try {
        return await conversationsService.turns({
          projectId: scope.projectId,
          id,
          from: scope.from,
          to: scope.to,
          limit: limit ?? 20,
          offset: offset ?? 0,
        });
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  fastify.get('/api/v1/spans/heatmap', {
    schema: {
      querystring: {
        type: 'object',
        // `timezone`: daily columns (ranges over 14 days) by the days of this IANA zone.
        properties: { ...SPAN_FILTER_QUERY_PROPERTIES, timezone: { type: 'string', maxLength: 64 } },
        required: ['from', 'to'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;
      if (!knownZone(request, reply)) return;

      const scope = await parseSpanScope(request, reply);
      if (!scope) return;

      try {
        return await spansService.heatmap(scope, request.query.timezone);
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  fastify.get('/api/v1/spans/attribute-keys', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          projectId: SPAN_FILTER_QUERY_PROPERTIES.projectId,
          from: SPAN_FILTER_QUERY_PROPERTIES.from,
          to: SPAN_FILTER_QUERY_PROPERTIES.to,
          service: { type: 'string', maxLength: 500 },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
        required: ['from', 'to'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;
      const { service, limit } = request.query as { service?: string; limit?: number };

      const scope = await parseSpanScope(request, reply);
      if (!scope) return;

      try {
        const keys = await spansService.attributeKeys({
          projectId: scope.projectId,
          from: scope.from,
          to: scope.to,
          service,
          limit,
        });
        return { keys };
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });

  fastify.get('/api/v1/spans/rank', {
    schema: {
      querystring: {
        type: 'object',
        properties: { ...SPAN_RANK_PROPERTIES },
        required: ['from', 'to', 'service', 'operation', 'durationMs'],
      },
    },
    handler: async (request: any, reply) => {
      if (!await requireFullAccess(request, reply)) return;
      const { service, operation, durationMs } = request.query as {
        service: string;
        operation: string;
        durationMs: number;
      };

      const scope = await parseSpanScope(request, reply);
      if (!scope) return;

      try {
        return await spansService.rank({
          projectId: scope.projectId,
          service,
          operation,
          durationMs,
          from: scope.from,
          to: scope.to,
        });
      } catch (err) {
        if (sendQueryError(reply, err)) return;
        throw err;
      }
    },
  });
};

export default spanRoutes;
