import type { FastifyPluginAsync } from 'fastify';
import { LOG_FILTER_QUERYSTRING_PROPERTIES } from '../query/filter-params.js';
import { EXPLORER_MAX_RANGE_MS, handleQueryError, readLogRead, recordStatsViewed } from '../query/explorer-routes.js';
import { PatternsBusyError, PatternsCancelledError } from './run.js';
import { logPatternsService, PATTERN_COMPARISONS, type PatternComparison } from './service.js';

/** Each call reads up to two samples and takes a core for the grouping. */
const PATTERNS_RATE_LIMIT = { max: 30, timeWindow: '1 minute' };

export const logPatternsRoutes: FastifyPluginAsync = async (fastify) => {
  // GET /api/v1/logs/patterns - recurring messages of a search, over a random sample
  fastify.get('/api/v1/logs/patterns', {
    config: { rateLimit: PATTERNS_RATE_LIMIT },
    schema: {
      description: 'Recurring patterns of log messages, estimated over a random sample, optionally compared with another period',
      tags: ['query'],
      querystring: {
        type: 'object',
        properties: {
          ...LOG_FILTER_QUERYSTRING_PROPERTIES,
          compare: { type: 'string', enum: [...PATTERN_COMPARISONS] },
          compareFrom: { type: 'string', format: 'date-time' },
          compareTo: { type: 'string', format: 'date-time' },
        },
      },
    },
    handler: async (request, reply) => {
      const read = await readLogRead(request, reply);
      if (!read) return;
      const { compare, compareFrom, compareTo } = request.query as {
        compare?: PatternComparison;
        compareFrom?: string;
        compareTo?: string;
      };
      const from = compareFrom ? new Date(compareFrom) : undefined;
      const to = compareTo ? new Date(compareTo) : undefined;
      if (from && to && to.getTime() - from.getTime() > EXPLORER_MAX_RANGE_MS) {
        return reply.code(400).send({ error: 'The compared range can be at most 31 days' });
      }

      // A client that leaves frees its place.
      const gone = new AbortController();
      reply.raw.once('close', () => {
        if (!reply.raw.writableFinished) gone.abort();
      });

      let result;
      try {
        result = await logPatternsService.getPatterns(
          { ...read.params, compare, compareFrom: from, compareTo: to },
          { signal: gone.signal },
        );
      } catch (err) {
        // Nobody to answer.
        if (err instanceof PatternsCancelledError) return reply;
        if (err instanceof PatternsBusyError) return reply.code(err.statusCode).send({ error: err.message });
        return handleQueryError(reply, err);
      }

      recordStatsViewed(read.projectId, { kind: 'patterns', q: read.params.q });
      return result;
    },
  });
};
