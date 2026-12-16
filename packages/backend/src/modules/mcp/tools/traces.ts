import { z } from 'zod';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { tracesService } from '../../traces/service.js';
import { queryService } from '../../query/service.js';
import { McpToolError, pickProject, requireScope, type McpAccessContext } from '../access-context.js';
import { MAX_RANGE_MS, asToolError, isoDate, inProject, runTool, truncateLog } from '../output.js';
import { SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS } from '@logtide/reservoir';
import { parseAttrFilters } from '../../traces/attr-filters.js';
import { SPAN_KINDS, SPAN_ORDER_BY, SPAN_STATUSES, parseGroupByParams } from '../../traces/span-params.js';
import { spansService } from '../../traces/span-service.js';
import { comparePeriods } from '../views/compare.js';
import { summarizeTrace, viewSpan, viewSpanAggregate } from '../views/traces.js';
import { fromArg, projectIdArg, resolveTimeRange, toArg } from './logs.js';

/** Most spans get_trace returns; the rest are reported through spanCount and spansTruncated. */
export const MAX_TRACE_SPANS = 500;

/** Operations find_slow_traces returns, and traces it ranks. */
const MAX_SLOW_OPERATIONS = 20;
const SLOWEST_TRACES = 5;
/** Operations read per window by compare_periods (the busiest 50 rows are kept after the join). */
const COMPARE_OPERATIONS_READ = 200;

/** `attr` as metadata filters; a bad expression is a tool error naming the position. */
function attrFilters(attr: string | undefined) {
  const parsed = parseAttrFilters(attr);
  if (!parsed.ok) throw new McpToolError(`Invalid attr: ${parsed.error} (at position ${parsed.position})`);
  return parsed.filters.length > 0 ? parsed.filters : undefined;
}

const ATTR_ARG = z
  .string()
  .max(4096)
  .optional()
  .describe('Span attribute filters, key:value clauses separated by spaces, for example: http.route:/users http.status_code:500. No free text.');

/** Filters search_spans and aggregate_spans share. */
const SPAN_FILTER_ARGS = {
  service: z.string().max(500).optional().describe('Only spans of this service name, matched exactly.'),
  operation: z.string().max(500).optional().describe('Only spans with this operation name, matched exactly.'),
  kind: z.array(z.enum(SPAN_KINDS as [string, ...string[]])).max(5).optional().describe('Only these span kinds.'),
  status: z.array(z.enum(SPAN_STATUSES as [string, ...string[]])).max(3).optional().describe('Only these status codes.'),
  attr: ATTR_ARG,
  minDurationMs: z.number().min(0).optional().describe('Only spans at least this long, in milliseconds.'),
  maxDurationMs: z.number().min(0).optional().describe('Only spans at most this long, in milliseconds.'),
};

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
        maxDurationMs: z.number().min(0).optional().describe('Only traces at most this long, in milliseconds.'),
        operation: z.string().max(500).optional().describe('Only traces with a span of this operation name.'),
        rootService: z.string().max(500).optional().describe('Only traces whose root span belongs to this service.'),
        attr: ATTR_ARG,
        sortBy: z
          .enum(['start_time', 'duration'])
          .optional()
          .describe('start_time (default) lists the newest first, duration lists the slowest first.'),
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
        const attributeFilters = attrFilters(args.attr);
        return inProject(base, project, () =>
          asToolError(() =>
            tracesService.listTraces({
              projectId: project.id,
              service: args.service,
              rootService: args.rootService,
              operation: args.operation,
              error: args.errorsOnly ? true : undefined,
              minDurationMs: args.minDurationMs,
              maxDurationMs: args.maxDurationMs,
              attributeFilters,
              sortBy: args.sortBy,
              sortOrder: args.sortBy === 'duration' ? 'desc' : undefined,
              from: range.from,
              to: range.to,
              limit: args.limit,
              offset: args.offset,
            }),
          ),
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
            spans: spans.slice(0, MAX_TRACE_SPANS).map((sp) => viewSpan(sp, { detail: true })),
            summary: summarizeTrace(spans.slice(0, MAX_TRACE_SPANS)),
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
  server.registerTool(
    'search_spans',
    {
      description:
        'Search individual spans of one project, newest first. Without from/to the last 1 hour is searched; a range cannot exceed 31 days. ' +
        'Durations are in milliseconds. Attributes over 2,000 characters are replaced by their key names; events and links are not included (use get_trace).',
      inputSchema: {
        projectId: projectIdArg,
        ...SPAN_FILTER_ARGS,
        sortBy: z.enum(['start_time', 'duration']).optional().describe('start_time (default, newest first) or duration (slowest first).'),
        from: fromArg,
        to: toArg,
        limit: z.number().int().min(1).max(100).default(20).describe('Maximum spans returned, 1 to 100. Default 20.'),
        offset: z.number().int().min(0).max(1000).default(0).describe('Spans to skip, for paging, 0 to 1000. Default 0.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('search_spans', async () => {
        requireScope(ctx, 'traces');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        const attributeFilters = attrFilters(args.attr);
        return inProject(base, project, () =>
          asToolError(async () => {
            const result = await spansService.search({
              projectId: project.id,
              service: args.service,
              operation: args.operation,
              kind: args.kind as never,
              status: args.status as never,
              attributeFilters,
              minDurationMs: args.minDurationMs,
              maxDurationMs: args.maxDurationMs,
              from: range.from,
              to: range.to,
              sortBy: args.sortBy,
              sortOrder: args.sortBy === 'duration' ? 'desc' : undefined,
              limit: args.limit,
              offset: args.offset,
            });
            return { spans: result.spans.map((sp) => viewSpan(sp)), total: result.total };
          }),
        );
      }),
  );

  server.registerTool(
    'aggregate_spans',
    {
      description:
        'Group spans of one project and measure them: count, error count and rate, average, p50, p95, p99 and total duration in milliseconds. ' +
        'groupBy takes up to 2 of service, operation, kind, status or attr:<attribute key>; spans without the attribute fall in the group with value null. ' +
        'Without from/to the last 1 hour is used; a range cannot exceed 31 days, and 7 days with an attr: group-by. percentiles says whether p50 to p99 are exact or approximate.',
      inputSchema: {
        projectId: projectIdArg,
        groupBy: z
          .array(z.string().min(1).max(210))
          .max(2)
          .default([])
          .describe('Up to 2 of: service, operation, kind, status, attr:<key>. Empty groups every span into one row.'),
        orderBy: z.enum(SPAN_ORDER_BY as [string, ...string[]]).optional().describe('Measure to order groups by, largest first. Default count.'),
        limit: z.number().int().min(1).max(50).default(20).describe('Groups returned, 1 to 50. Default 20.'),
        ...SPAN_FILTER_ARGS,
        from: fromArg,
        to: toArg,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('aggregate_spans', async () => {
        requireScope(ctx, 'traces');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        const attributeFilters = attrFilters(args.attr);
        const dimensions = parseGroupByParams(args.groupBy);
        if (!dimensions.ok) throw new McpToolError(dimensions.error);
        if (
          dimensions.dimensions.some((d) => 'attribute' in d) &&
          range.to.getTime() - range.from.getTime() > SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS
        ) {
          throw new McpToolError('A group-by on an attribute is limited to 7 days');
        }
        return inProject(base, project, () =>
          asToolError(async () =>
            viewSpanAggregate(
              await spansService.aggregate({
                projectId: project.id,
                service: args.service,
                operation: args.operation,
                kind: args.kind as never,
                status: args.status as never,
                attributeFilters,
                minDurationMs: args.minDurationMs,
                maxDurationMs: args.maxDurationMs,
                from: range.from,
                to: range.to,
                groupBy: dimensions.dimensions,
                orderBy: args.orderBy as never,
                limit: args.limit,
              }),
            ),
          ),
        );
      }),
  );

  server.registerTool(
    'find_slow_traces',
    {
      description:
        'Find what is slow for a service or an operation (at least one is required): its operations with count, error rate and p50, p95, p99 in milliseconds (at most 20, slowest p95 first), ' +
        'and its 5 slowest traces. Without from/to the last 1 hour is used; a range cannot exceed 31 days. Use get_trace on a returned trace_id.',
      inputSchema: {
        projectId: projectIdArg,
        service: z.string().min(1).max(500).optional().describe('Service name.'),
        operation: z.string().min(1).max(500).optional().describe('Operation name, matched exactly.'),
        from: fromArg,
        to: toArg,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('find_slow_traces', async () => {
        requireScope(ctx, 'traces');
        const project = pickProject(ctx, args.projectId);
        if (!args.service && !args.operation) throw new McpToolError('Give a service or operation to look at');
        const range = resolveTimeRange(args.from, args.to);
        return inProject(base, project, () =>
          asToolError(async () => {
            const [operations, slowest] = await Promise.all([
              tracesService.getOperations({
                projectId: project.id,
                service: args.service,
                operation: args.operation,
                from: range.from,
                to: range.to,
                limit: MAX_SLOW_OPERATIONS,
              }),
              tracesService.listTraces({
                projectId: project.id,
                service: args.service,
                operation: args.operation,
                from: range.from,
                to: range.to,
                sortBy: 'duration',
                sortOrder: 'desc',
                limit: SLOWEST_TRACES,
                offset: 0,
              }),
            ]);
            return { operations: operations.slice(0, MAX_SLOW_OPERATIONS), slowestTraces: slowest.traces };
          }),
        );
      }),
  );

  server.registerTool(
    'compare_periods',
    {
      description:
        'Compare the operations of a project between two windows: count, error rate (a fraction), p50 and p95 in milliseconds, each with baseline, current, absolute and percent change (percent is null without a baseline or when it is 0). ' +
        'The current window defaults to the last 1 hour and the baseline to the window of the same length right before it. Each window is at most 31 days. At most 50 rows, the busiest first.',
      inputSchema: {
        projectId: projectIdArg,
        service: z.string().min(1).max(500).optional().describe('Only operations of this service.'),
        operation: z.string().min(1).max(500).optional().describe('Only this operation, matched exactly.'),
        currentFrom: isoDate.optional().describe('Start of the current window, ISO 8601. Defaults to 1 hour before currentTo.'),
        currentTo: isoDate.optional().describe('End of the current window, ISO 8601. Defaults to now.'),
        baselineFrom: isoDate.optional().describe('Start of the baseline window, ISO 8601. Defaults to one current window length before baselineTo.'),
        baselineTo: isoDate.optional().describe('End of the baseline window, ISO 8601. Defaults to the start of the current window.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('compare_periods', async () => {
        requireScope(ctx, 'traces');
        const project = pickProject(ctx, args.projectId);
        const current = resolveTimeRange(args.currentFrom, args.currentTo);
        const length = current.to.getTime() - current.from.getTime();
        const baselineTo = args.baselineTo ? new Date(args.baselineTo) : current.from;
        const baselineFrom = args.baselineFrom ? new Date(args.baselineFrom) : new Date(baselineTo.getTime() - length);
        if (baselineFrom.getTime() > baselineTo.getTime()) throw new McpToolError('baselineFrom must be before baselineTo');
        if (baselineTo.getTime() - baselineFrom.getTime() > MAX_RANGE_MS) {
          throw new McpToolError('Time range cannot exceed 31 days');
        }
        const baseline = { from: baselineFrom, to: baselineTo };
        return inProject(base, project, () =>
          asToolError(async () => {
            const read = (w: { from: Date; to: Date }) =>
              tracesService.getOperations({
                projectId: project.id,
                service: args.service,
                operation: args.operation,
                from: w.from,
                to: w.to,
                limit: COMPARE_OPERATIONS_READ,
              });
            const [cur, bas] = await Promise.all([read(current), read(baseline)]);
            return comparePeriods(cur, bas, current, baseline);
          }),
        );
      }),
  );
}
