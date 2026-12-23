import { timeZoneSchema } from '../../../utils/time-zone-param.js';
import { z } from 'zod';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { metricsService } from '../../metrics/service.js';
import { McpToolError, pickProject, requireScope, type McpAccessContext } from '../access-context.js';
import { inProject, runTool } from '../output.js';
import { viewMetricSeries, viewMetricsOverview } from '../views/metrics.js';
import { fromArg, projectIdArg, resolveTimeRange, toArg } from './logs.js';

const MAX_METRIC_NAMES = 500;
const MAX_LABEL_VALUES = 200;

const AGGREGATIONS = ['avg', 'sum', 'min', 'max', 'count', 'last', 'p50', 'p95', 'p99', 'rate'] as const;

export function registerMetricTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('metrics')) return;

  server.registerTool(
    'list_metrics',
    {
      description:
        `List the metric names a project received in a time range (at most ${MAX_METRIC_NAMES}), with their type. ` +
        'Without from/to the last 1 hour is used.',
      inputSchema: {
        projectId: projectIdArg,
        from: fromArg,
        to: toArg,
        search: z.string().max(200).optional().describe('Only names containing this text (case-insensitive).'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_metrics', async () => {
        requireScope(ctx, 'metrics');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        const result = await inProject(base, project, () => metricsService.listMetricNames(project.id, range.from, range.to));
        const needle = args.search?.toLowerCase();
        const all = (result?.names ?? []).filter((m) => !needle || m.name.toLowerCase().includes(needle));
        return {
          metrics: all.slice(0, MAX_METRIC_NAMES).map((m) => ({ name: m.name, type: m.type })),
          truncated: all.length > MAX_METRIC_NAMES,
        };
      }),
  );

  server.registerTool(
    'get_metric_labels',
    {
      description:
        'The label keys of one metric, or, with labelKey, the values that label takes (at most ' +
        `${MAX_LABEL_VALUES}). Without from/to the last 1 hour is used.`,
      inputSchema: {
        projectId: projectIdArg,
        metricName: z.string().min(1).max(500).describe('Metric name from list_metrics.'),
        labelKey: z.string().min(1).max(200).optional().describe('Return the values of this label instead of the keys.'),
        from: fromArg,
        to: toArg,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_metric_labels', async () => {
        requireScope(ctx, 'metrics');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        if (args.labelKey === undefined) {
          const r = await inProject(base, project, () =>
            metricsService.getLabelKeys(project.id, args.metricName, range.from, range.to),
          );
          return { metricName: args.metricName, labelKeys: r?.keys ?? [] };
        }
        const labelKey = args.labelKey;
        const r = await inProject(base, project, () =>
          metricsService.getLabelValues(project.id, args.metricName, labelKey, range.from, range.to),
        );
        const values = r?.values ?? [];
        return {
          metricName: args.metricName,
          labelKey,
          values: values.slice(0, MAX_LABEL_VALUES),
          truncated: values.length > MAX_LABEL_VALUES,
        };
      }),
  );

  server.registerTool(
    'query_metric',
    {
      description:
        'Aggregate one metric over a time range into series of points (bucket size is chosen automatically). ' +
        'Without from/to the last 1 hour is used. At most 20 series and 300 points per series are returned; ' +
        'truncated is true when something was cut: narrow the range or add filters.',
      inputSchema: {
        projectId: projectIdArg,
        metricName: z.string().min(1).max(500).describe('Metric name from list_metrics.'),
        from: fromArg,
        to: toArg,
        aggregation: z.enum(AGGREGATIONS).describe('How points in a bucket are combined. "rate" is per second, for counters.'),
        groupBy: z.array(z.string().min(1).max(200)).max(2).optional().describe('Up to 2 label keys, one series per combination.'),
        filters: z
          .record(z.string().max(200), z.array(z.string().max(500)).min(1).max(50))
          .optional()
          .describe('Label filters: key to the allowed values, for example {"host":["web-1","web-2"]}.'),
        serviceName: z.string().max(200).optional().describe('Only data points of this service.'),
        timezone: timeZoneSchema
          .optional()
          .describe('IANA time zone whose days are used when the buckets are days. Default UTC.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('query_metric', async () => {
        requireScope(ctx, 'metrics');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        if (args.filters && Object.keys(args.filters).length > 20) {
          throw new McpToolError('At most 20 filter keys are allowed');
        }
        const result = await inProject(base, project, () =>
          metricsService.aggregateWithOptions({
            projectId: project.id,
            metricName: args.metricName,
            from: range.from,
            to: range.to,
            interval: 'auto',
            aggregation: args.aggregation,
            groupBy: args.groupBy,
            attributes: args.filters,
            serviceName: args.serviceName,
            timeZone: args.timezone,
          }),
        );
        const { series, truncated } = viewMetricSeries(result.timeseries ?? [], result.seriesTotal);
        return {
          metricName: result.metricName,
          metricType: result.metricType,
          aggregation: args.aggregation,
          interval: result.interval,
          ...('dayZone' in result ? { dayZone: result.dayZone } : {}),
          series,
          truncated,
        };
      }),
  );

  server.registerTool(
    'metrics_overview',
    {
      description:
        'Per service, each metric with its latest, average, minimum and maximum value and point count over a time range. ' +
        'Without from/to the last 1 hour is used. At most 50 services and 50 metrics per service are returned; truncated is true when something was cut.',
      inputSchema: {
        projectId: projectIdArg,
        from: fromArg,
        to: toArg,
        serviceName: z.string().max(200).optional().describe('Only this service.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('metrics_overview', async () => {
        requireScope(ctx, 'metrics');
        const project = pickProject(ctx, args.projectId);
        const range = resolveTimeRange(args.from, args.to);
        const result = await inProject(base, project, () =>
          metricsService.getOverview({ projectId: project.id, from: range.from, to: range.to, serviceName: args.serviceName }),
        );
        return viewMetricsOverview(result);
      }),
  );
}
