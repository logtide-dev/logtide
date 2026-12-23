import { z } from 'zod';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { queryService, LogNotFoundError } from '../../query/service.js';
import { LogQueryError } from '../../query/build-log-filter.js';
import { McpToolError, pickProject, requireScope, type McpAccessContext } from '../access-context.js';
import { inProject, isoDate, MAX_RANGE_MS, runTool, truncateLog } from '../output.js';
import { correlationService } from '../../correlation/service.js';
import { QueryTimeoutError, RegexNotSupportedError } from '@logtide/reservoir';
import { QUERY_TIMEOUT_MESSAGE } from '../../traces/query-errors.js';
import { acquireWaitSlot, waitForLogs } from '../wait-for-logs.js';
import { ExplorerParamError } from '../../query/explorer-params.js';
import { logPatternsService } from '../../log-patterns/service.js';
import { PatternsBusyError, PatternsCancelledError } from '../../log-patterns/run.js';
import { takePatternTurn } from '../../log-patterns/mcp-limit.js';

const DEFAULT_WINDOW_MS = 60 * 60 * 1000;

export const projectIdArg = z
  .string()
  .optional()
  .describe('Project id from list_projects. Optional when the credential reaches exactly one project.');

const logIdArg = (description: string) => z.string().uuid({ message: 'logId must be a UUID' }).describe(description);


export const fromArg = isoDate
  .optional()
  .describe('Start of the time range, ISO 8601 (for example 2026-01-31T10:00:00Z). Defaults to 1 hour before "to". The range cannot exceed 31 days.');
export const toArg = isoDate.optional().describe('End of the time range, ISO 8601. Defaults to now.');

/** from/to as dates. With neither given the range is the last hour. */
export function resolveTimeRange(from: string | undefined, to: string | undefined): { from: Date; to: Date } {
  const toDate = to ? new Date(to) : new Date();
  const fromDate = from ? new Date(from) : new Date(toDate.getTime() - DEFAULT_WINDOW_MS);
  if (fromDate.getTime() > toDate.getTime()) throw new McpToolError('from must be before to');
  if (toDate.getTime() - fromDate.getTime() > MAX_RANGE_MS) throw new McpToolError('Time range cannot exceed 31 days');
  return { from: fromDate, to: toDate };
}

const LEVELS = ['debug', 'info', 'warn', 'error', 'critical'] as const;

export function registerLogTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('logs')) return;

  server.registerTool(
    'search_logs',
    {
      description:
        'Search logs of one project, newest first. Messages longer than 2,000 characters and oversized metadata are shortened: ' +
        'call get_log with the log id for the full record. Without from/to the last 1 hour is searched. ' +
        'Page with the returned nextCursor passed back as cursor.',
      inputSchema: {
        projectId: projectIdArg,
        query: z
          .string()
          .optional()
          .describe('LogTide query language expression, for example: error AND service:api. Groups and OR across fields: (level:error) OR (service:db timeout). Regex on the message or a field: ~("user [0-9]+ failed"), path:~i("^/api/"). Numeric comparisons on metadata fields: http.status_code:>=500 (two clauses give a range, plain numbers only, no units). Omit to match every log.'),
        service: z.string().optional().describe('Only logs of this service name.'),
        level: z.array(z.enum(LEVELS)).max(LEVELS.length).optional().describe('Only these levels, for example ["error","critical"].'),
        traceId: z.string().max(128).optional().describe('Only logs carrying this trace id.'),
        from: fromArg,
        to: toArg,
        limit: z.number().int().min(1).max(200).default(50).describe('Maximum logs returned, 1 to 200. Default 50.'),
        cursor: z.string().optional().describe('The nextCursor of a previous search_logs response, to fetch the next page.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('search_logs', async () => {
        requireScope(ctx, 'logs');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        let result;
        try {
          result = await inProject(base, project, () => queryService.queryLogs({
            projectId: project.id,
            q: args.query,
            service: args.service,
            level: args.level,
            traceId: args.traceId,
            from: range.from,
            to: range.to,
            limit: args.limit,
            cursor: args.cursor,
          }));
        } catch (err) {
          if (err instanceof LogQueryError) throw new McpToolError(`Invalid query: ${err.message}`);
          throw err;
        }
        return {
          logs: result.logs.map(truncateLog),
          nextCursor: result.nextCursor ?? null,
          hasMore: result.hasMore,
        };
      }),
  );

  server.registerTool(
    'get_log',
    {
      description: 'Get one complete log record by id (message and metadata are never shortened).',
      inputSchema: {
        projectId: projectIdArg,
        logId: logIdArg('The log id (UUID), as returned by search_logs.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_log', async () => {
        requireScope(ctx, 'logs');
        const project = pickProject(ctx, args.projectId);
        const log = await inProject(base, project, () => queryService.getLogById(args.logId, project.id));
        if (!log) throw new McpToolError('Log not found');
        return log;
      }),
  );

  server.registerTool(
    'get_log_context',
    {
      description:
        'Get the logs written just before and just after one log of a project, to see what led to it. ' +
        'Rows are ordered oldest first. The neighbouring logs may be shortened like in search_logs.',
      inputSchema: {
        projectId: projectIdArg,
        logId: logIdArg('The log id (UUID) to center on.'),
        before: z.number().int().min(0).max(50).default(10).describe('Logs to return before it, 0 to 50. Default 10.'),
        after: z.number().int().min(0).max(50).default(10).describe('Logs to return after it, 0 to 50. Default 10.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_log_context', async () => {
        requireScope(ctx, 'logs');
        const project = pickProject(ctx, args.projectId);
        try {
          const context = await inProject(base, project, () =>
            queryService.getLogContext({
              projectId: project.id,
              time: new Date(),
              logId: args.logId,
              before: args.before,
              after: args.after,
            }),
          );
          return {
            before: context.before.map(truncateLog),
            current: context.current ? truncateLog(context.current) : null,
            after: context.after.map(truncateLog),
          };
        } catch (err) {
          if (err instanceof LogNotFoundError) throw new McpToolError('Log not found');
          throw err;
        }
      }),
  );

  server.registerTool(
    'list_services',
    {
      description:
        'List the service names that wrote logs to a project in a time range. Without from/to the last 1 hour is used.',
      inputSchema: { projectId: projectIdArg, from: fromArg, to: toArg },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_services', async () => {
        requireScope(ctx, 'logs');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        return {
          services: await inProject(base, project, () => queryService.getDistinctServices(project.id, range.from, range.to)),
        };
      }),
  );

  server.registerTool(
    'top_errors',
    {
      description:
        'The most frequent error and critical log messages of a project in a time range, with counts. ' +
        'Without from/to the last 1 hour is used.',
      inputSchema: {
        projectId: projectIdArg,
        from: fromArg,
        to: toArg,
        limit: z.number().int().min(1).max(50).default(10).describe('Maximum distinct messages returned, 1 to 50. Default 10.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('top_errors', async () => {
        requireScope(ctx, 'logs');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        return {
          errors: await inProject(base, project, () => queryService.getTopErrors(project.id, args.limit, range.from, range.to)),
        };
      }),
  );

  server.registerTool(
    'log_patterns',
    {
      description:
        'The recurring patterns of the log messages of a project (variable parts replaced by <num>, <ip>, <id>, ...), largest first, ' +
        'with a count, one example and a query for search_logs per pattern. Computed over a random sample of 20,000 logs: ' +
        'when countsAreEstimates is true the counts are estimates. With compare, each pattern says whether it is new, gone, up, down ' +
        'or steady against that period (changeRatio is now over then); no change is given when there is too little data. ' +
        'Without from/to the last 1 hour is used.',
      inputSchema: {
        projectId: projectIdArg,
        query: z.string().optional().describe('LogTide query language expression limiting the logs, like in search_logs.'),
        service: z.string().optional().describe('Only logs of this service name.'),
        level: z.array(z.enum(LEVELS)).max(LEVELS.length).optional().describe('Only these levels.'),
        from: fromArg,
        to: toArg,
        compare: z
          .enum(['previous', 'day', 'week'])
          .optional()
          .describe('Compare with the period just before, the same period a day earlier (ranges up to 24 hours) or a week earlier.'),
        limit: z.number().int().min(1).max(100).default(30).describe('Maximum patterns returned, 1 to 100. Default 30.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args, extra) =>
      runTool('log_patterns', async () => {
        requireScope(ctx, 'logs');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        const release = takePatternTurn(ctx.credentialId);
        if (!release) {
          throw new McpToolError('log_patterns runs one at a time and at most 6 times a minute. Wait and try again.');
        }
        let result;
        try {
          result = await inProject(base, project, () => logPatternsService.getPatterns({
            projectId: project.id,
            q: args.query,
            service: args.service,
            level: args.level,
            from: range.from,
            to: range.to,
            compare: args.compare,
          }, { signal: extra?.signal }));
        } catch (err) {
          if (err instanceof LogQueryError) throw new McpToolError(`Invalid query: ${err.message}`);
          if (err instanceof QueryTimeoutError) throw new McpToolError(QUERY_TIMEOUT_MESSAGE);
          if (
            err instanceof PatternsBusyError ||
            err instanceof PatternsCancelledError ||
            err instanceof ExplorerParamError ||
            err instanceof RegexNotSupportedError
          ) {
            throw new McpToolError(err.message);
          }
          throw err;
        } finally {
          release();
        }
        const notes = [
          result.windowed ? 'The period was read from time windows: short bursts can be missed.' : '',
          result.comparison?.windowed
            ? 'Too large to compare everything: a pattern without change was not compared, and new or gone cannot be told. Filter or shorten the range.'
            : '',
          result.comparison?.partial ? 'The compared period is only partly covered by data, so no change is given.' : '',
        ].filter(Boolean);
        return {
          sampled: result.sampled,
          total: result.total,
          countsAreEstimates: !result.exact,
          ...(result.comparison ? { comparison: result.comparison.status } : {}),
          ...(notes.length > 0 ? { notes } : {}),
          patterns: result.patterns.slice(0, args.limit).map((pattern) => ({
            template: pattern.template,
            service: pattern.service,
            count: pattern.count,
            share: Math.round(pattern.share * 1000) / 1000,
            levels: pattern.levels,
            example: truncateLog({ message: pattern.examples[0] ?? '' }).message,
            query: pattern.query,
            queryIsApproximate: pattern.approximate,
            ...(pattern.change ? { change: pattern.change.kind, changeRatio: pattern.change.ratio } : {}),
          })),
          morePatterns: Math.max(0, result.patterns.length - args.limit) || undefined,
          otherCount: result.other?.count,
        };
      }),
  );

  server.registerTool(
    'wait_for_logs',
    {
      description:
        'Wait for new logs of a project to arrive, up to timeoutSeconds. Returns as soon as at least one log matching the filter ' +
        'is ingested (collecting for up to 0.5 seconds more to batch a burst), or { logs: [], timedOut: true }. ' +
        'incomplete: true means a regex took too long on some new logs, so matches may be missing: check with search_logs or simplify the regex. ' +
        'Only logs ingested after the call starts are returned. When live notifications are unavailable the wait polls by log timestamp, so a log shipped with a timestamp older than the call start can be missed. At most 2 waits run at once per credential.',
      inputSchema: {
        projectId: projectIdArg,
        service: z.string().optional().describe('Only logs of this service name.'),
        level: z.array(z.enum(LEVELS)).max(LEVELS.length).optional().describe('Only these levels, for example ["error","critical"].'),
        q: z.string().optional().describe('LogTide query language expression, for example: timeout AND service:api. Groups and OR across fields: (level:error) OR (service:db). Regex: ~("user [0-9]+ failed"). Numeric comparisons on metadata fields: http.status_code:>=500 (plain numbers only, no units).'),
        timeoutSeconds: z.number().int().min(1).max(30).default(10).describe('How long to wait, 1 to 30 seconds. Default 10.'),
        limit: z.number().int().min(1).max(50).default(20).describe('Maximum logs returned, 1 to 50. Default 20.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args, extra) =>
      runTool('wait_for_logs', async () => {
        requireScope(ctx, 'logs');
        const project = pickProject(ctx, args.projectId);
        const release = acquireWaitSlot(ctx.credentialId);
        try {
          const result = await waitForLogs({
            projectId: project.id,
            organizationId: project.organizationId,
            filter: { service: args.service, level: args.level, q: args.q },
            timeoutMs: args.timeoutSeconds * 1000,
            limit: args.limit,
            signal: extra?.signal,
            run: (fn) => inProject(base, project, fn),
          });
          return { logs: result.logs.map(truncateLog), timedOut: result.timedOut, incomplete: result.incomplete };
        } catch (err) {
          if (err instanceof LogQueryError) throw new McpToolError(`Invalid query: ${err.message}`);
          throw err;
        } finally {
          release();
        }
      }),
  );

  server.registerTool(
    'find_correlated_logs',
    {
      description:
        'Find logs of a project that share an identifier (trace id, request id, user id, UUID and similar values LogTide extracts from logs) ' +
        'within a window around a reference time. Rows are ordered oldest first and may be shortened like in search_logs.',
      inputSchema: {
        projectId: projectIdArg,
        identifier: z.string().min(1).max(500).describe('The identifier value to correlate on.'),
        referenceTime: isoDate.optional().describe('Center of the window, ISO 8601. Defaults to now.'),
        windowMinutes: z.number().int().min(1).max(120).default(15).describe('Minutes before and after the reference time, 1 to 120. Default 15.'),
        limit: z.number().int().min(1).max(100).default(50).describe('Maximum logs returned, 1 to 100. Default 50.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('find_correlated_logs', async () => {
        requireScope(ctx, 'logs');
        const project = pickProject(ctx, args.projectId);
        const result = await inProject(base, project, () =>
          correlationService.findCorrelatedLogs({
            projectId: project.id,
            identifierValue: args.identifier,
            referenceTime: args.referenceTime ? new Date(args.referenceTime) : undefined,
            timeWindowMinutes: args.windowMinutes,
            limit: args.limit,
          }),
        );
        return {
          identifier: result.identifier,
          total: result.total,
          timeWindow: result.timeWindow,
          logs: result.logs.map(truncateLog),
        };
      }),
  );
}
