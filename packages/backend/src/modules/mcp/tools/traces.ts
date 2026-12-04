import { z } from 'zod';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { tracesService } from '../../traces/service.js';
import { queryService } from '../../query/service.js';
import { McpToolError, pickProject, requireScope, type McpAccessContext } from '../access-context.js';
import { inProject, runTool, truncateLog } from '../output.js';
import { fromArg, projectIdArg, resolveTimeRange, toArg } from './logs.js';

/** Most spans get_trace returns; the rest are reported through spanCount and spansTruncated. */
export const MAX_TRACE_SPANS = 500;

export function registerTraceTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('traces')) return;

  server.registerTool(
    'search_traces',
    {
      description:
        'Search distributed traces of one project, newest first. Without from/to the last 1 hour is searched; a range cannot exceed 31 days. ' +
        'Durations are in milliseconds. Use get_trace with a trace_id for its spans.',
      inputSchema: {
        projectId: projectIdArg,
        service: z.string().optional().describe('Only traces involving this service name.'),
        errorsOnly: z.boolean().optional().describe('When true, only traces that contain an error.'),
        minDurationMs: z.number().min(0).optional().describe('Only traces at least this long, in milliseconds.'),
        from: fromArg,
        to: toArg,
        limit: z.number().int().min(1).max(100).default(20).describe('Maximum traces returned, 1 to 100. Default 20.'),
        offset: z.number().int().min(0).max(1000).default(0).describe('Traces to skip, for paging, 0 to 1000. Default 0.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('search_traces', async () => {
        requireScope(ctx, 'traces');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        return inProject(base, project, () =>
          tracesService.listTraces({
            projectId: project.id,
            service: args.service,
            error: args.errorsOnly ? true : undefined,
            minDurationMs: args.minDurationMs,
            from: range.from,
            to: range.to,
            limit: args.limit,
            offset: args.offset,
          }),
        );
      }),
  );

  server.registerTool(
    'get_trace',
    {
      description:
        'Get one trace with its spans (durations in milliseconds). At most 500 spans are returned: spanCount is the total and spansTruncated tells whether some were left out. When includeLogs is true and the credential may read logs, ' +
        'the logs carrying the trace id are included under "logs" (long messages shortened).',
      inputSchema: {
        projectId: projectIdArg,
        traceId: z.string().min(1).max(128).describe('The trace id, as returned by search_traces.'),
        includeLogs: z
          .boolean()
          .default(true)
          .describe('Include the correlated logs. Default true. Ignored without the logs data kind.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_trace', async () => {
        requireScope(ctx, 'traces');
        const project = pickProject(ctx, args.projectId);
        return inProject(base, project, async () => {
          const trace = await tracesService.getTrace(args.traceId, project.id);
          if (!trace) throw new McpToolError('Trace not found');
          const spans = await tracesService.getTraceSpans(args.traceId, project.id);
          const out: Record<string, unknown> = {
            trace,
            spans: spans.slice(0, MAX_TRACE_SPANS),
            spanCount: spans.length,
            spansTruncated: spans.length > MAX_TRACE_SPANS,
          };
          if (args.includeLogs && ctx.scopes.has('logs')) {
            const logs = await queryService.getLogsByTraceId(project.id, args.traceId);
            out.logs = logs.map(truncateLog);
          }
          return out;
        });
      }),
  );
}
