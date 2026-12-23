// ============================================================================
// Panel Registry (backend)
// ============================================================================
//
// The backend registry's only job is to validate incoming panel configs at
// the API boundary. Each entry binds a PanelType to a Zod schema and a
// default layout. To add a new panel type:
//
//   1. Add the new type literal + interface to @logtide/shared/types/dashboard
//   2. Add an entry to `panelRegistry` here with its Zod schema
//   3. Add a fetcher in panel-data-service.ts
//   4. (frontend) add the component + config form + registry entry
//
// No other backend file needs to change.

import { z } from 'zod';
import { PANEL_TIME_RANGES, migrateLegacyMetricPanel } from '@logtide/shared';
import type {
  MetricChartConfig,
  MetricStatConfig,
  PanelType,
  PanelConfig,
  PanelLayout,
} from '@logtide/shared';
import { dashboardVariablesSchema, collectVariableRefs } from './variables.js';
import { metricExplorerQuerySchema } from '../metrics/query/schema.js';
import { PANEL_IDS_CEILING, PANELS_CEILING } from './limits.js';

const levelEnum = z.enum(['debug', 'info', 'warn', 'error', 'critical']);
// A list of choices never needs more entries than there are choices.
const levelList = z.array(levelEnum).max(levelEnum.options.length);

// One shared preset list for every window-scoped panel (#305). The catalog
// lives in @logtide/shared so the config forms and this validator can never
// drift apart.
const timeRangeEnum = z.enum(PANEL_TIME_RANGES);

const timeSeriesSchema = z.object({
  type: z.literal('time_series'),
  title: z.string().min(1).max(100),
  source: z.literal('logs'),
  projectId: z.string().guid().nullable(),
  interval: timeRangeEnum,
  levels: levelList.min(1),
  service: z.string().max(200).nullable(),
  // Optional per-level legend/tooltip labels. Absent on every dashboard saved
  // before this field existed, so it must stay optional. .strict() rejects
  // unknown level keys instead of silently stripping them.
  seriesLabels: z
    .object({
      debug: z.string().min(1).max(40).optional(),
      info: z.string().min(1).max(40).optional(),
      warn: z.string().min(1).max(40).optional(),
      error: z.string().min(1).max(40).optional(),
      critical: z.string().min(1).max(40).optional(),
    })
    .strict()
    .optional(),
});

const singleStatSchema = z.object({
  type: z.literal('single_stat'),
  title: z.string().min(1).max(100),
  source: z.literal('logs'),
  metric: z.enum(['total_logs', 'error_rate', 'active_services', 'throughput']),
  projectId: z.string().guid().nullable(),
  compareWithPrevious: z.boolean(),
});

// metadataField is interpolated into the metadata JSON key of the topValues SQL
// (via `metadata.${field}`). The charset here is the FIRST of two independent
// injection barriers; the fetcher re-check is the second and reservoir's
// validateFieldName is the third. Dots are allowed on purpose: reservoir treats
// the part after `metadata.` as one flat key on SQL engines and as a nested path
// on MongoDB, same as the Log Search metadata columns.
const TOP_N_METADATA_FIELD = /^[a-zA-Z_][a-zA-Z0-9_.]{0,63}$/;

const topNTableBaseSchema = z.object({
  type: z.literal('top_n_table'),
  title: z.string().min(1).max(100),
  source: z.literal('logs'),
  dimension: z.enum(['service', 'error_message', 'metadata']),
  metadataField: z.string().regex(TOP_N_METADATA_FIELD).nullable().optional(),
  limit: z.number().int().min(3).max(50),
  projectId: z.string().guid().nullable(),
  interval: timeRangeEnum,
  showLastSeen: z.boolean().optional(),
  levels: levelList.optional(),
  service: z.string().max(200).nullable().optional(),
});

type TopNTableShape = z.infer<typeof topNTableBaseSchema>;

function refineTopNTable(cfg: TopNTableShape, ctx: z.RefinementCtx): void {
  if (cfg.dimension === 'metadata' && !cfg.metadataField) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Metadata dimension requires a metadata field',
      path: ['metadataField'],
    });
  }
}

const topNTableSchema = topNTableBaseSchema.superRefine(refineTopNTable);

const liveLogStreamSchema = z.object({
  type: z.literal('live_log_stream'),
  title: z.string().min(1).max(100),
  source: z.literal('logs'),
  projectId: z.string().guid().nullable(),
  service: z.string().max(200).nullable(),
  levels: levelList.min(1),
  maxRows: z.number().int().min(10).max(100),
});

const alertStatusSchema = z.object({
  type: z.literal('alert_status'),
  title: z.string().min(1).max(100),
  source: z.literal('alerts'),
  projectId: z.string().guid().nullable(),
  ruleIds: z.array(z.string().guid()).max(PANEL_IDS_CEILING),
  showHistory: z.boolean(),
  limit: z.number().int().min(3).max(20),
});

// The explorer query schema is shared with the query routes and metric
// alerts (metrics/query/schema.ts): a query saved anywhere validates the same.

const metricsSchema = z.object({
  type: z.literal('metrics'),
  title: z.string().min(1).max(100),
  source: z.literal('metrics'),
  query: metricExplorerQuerySchema,
  timeRange: timeRangeEnum,
});

const traceLatencySchema = z.object({
  type: z.literal('trace_latency'),
  title: z.string().min(1).max(100),
  source: z.literal('traces'),
  projectId: z.string().guid().nullable(),
  serviceName: z.string().max(200).nullable(),
  timeRange: timeRangeEnum,
  showPercentiles: z.array(z.enum(['p50', 'p95', 'p99'])).min(1).max(3),
});

const traceVolumeSchema = z.object({
  type: z.literal('trace_volume'),
  title: z.string().min(1).max(100),
  source: z.literal('traces'),
  projectId: z.string().guid().nullable(),
  serviceName: z.string().max(200).nullable(),
  timeRange: timeRangeEnum,
  showErrors: z.boolean(),
});

const detectionEventsSchema = z.object({
  type: z.literal('detection_events'),
  title: z.string().min(1).max(100),
  source: z.literal('detections'),
  projectId: z.string().guid().nullable(),
  timeRange: timeRangeEnum,
  severities: z
    .array(z.enum(['critical', 'high', 'medium', 'low', 'informational']))
    .min(1)
    .max(5),
});

const monitorStatusSchema = z.object({
  type: z.literal('monitor_status'),
  title: z.string().min(1).max(100),
  source: z.literal('monitors'),
  projectId: z.string().guid().nullable(),
  monitorIds: z.array(z.string().guid()).max(PANEL_IDS_CEILING),
  limit: z.number().int().min(3).max(20),
});

const systemStatusSchema = z.object({
  type: z.literal('system_status'),
  title: z.string().min(1).max(100),
  source: z.literal('monitors'),
  projectId: z.string().guid().nullable(),
  showCounts: z.boolean(),
});

const activityOverviewSeriesEnum = z.enum([
  'logs',
  'log_errors',
  'spans',
  'span_errors',
  'detections',
  'alerts',
]);

const activityOverviewSchema = z.object({
  type: z.literal('activity_overview'),
  title: z.string().min(1).max(100),
  source: z.literal('mixed'),
  projectId: z.string().guid().nullable(),
  timeRange: timeRangeEnum,
  series: z.array(activityOverviewSeriesEnum).min(1).max(activityOverviewSeriesEnum.options.length),
});

// fieldPrefix is interpolated into the metadata JSON key of the topValues SQL
// (via `metadata.${prefix}_country_code`). The charset here is the FIRST of two
// independent injection barriers; reservoir's validateFieldName is the second.
// No dots: a dot would let a prefix masquerade as a nested metadata path.
const geoMapSchema = z.object({
  type: z.literal('geo_map'),
  title: z.string().min(1).max(100),
  source: z.literal('logs'),
  projectId: z.string().guid().nullable(),
  interval: timeRangeEnum,
  mode: z.enum(['country', 'points']),
  limit: z.number().int().min(10).max(500),
  fieldPrefix: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/),
  // Metadata key holding the client IP, located at read time when the GeoIP
  // fields are missing. Absent or null = try the usual names. Same charset as
  // reservoir's metadata key check (a second barrier).
  ipField: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_.]{0,63}$/).nullable().optional(),
  levels: levelList,
  service: z.string().max(200).nullable(),
  hostname: z.string().max(200).nullable(),
});

const builtinLogColumnEnum = z.enum(['time', 'level', 'service', 'message']);

// Unlike geo_map's fieldPrefix, column paths are NEVER interpolated into SQL:
// the fetcher pulls whole rows via reservoir.query and resolves paths in
// memory. Bounds (count/length) are the only enforcement needed here.
const logTableBaseSchema = z.object({
  type: z.literal('log_table'),
  title: z.string().min(1).max(100),
  source: z.literal('logs'),
  projectId: z.string().guid().nullable(),
  mode: z.enum(['snapshot', 'live']),
  timeRange: timeRangeEnum,
  levels: levelList,
  service: z.string().max(200).nullable(),
  maxRows: z.number().int().min(10).max(100),
  columns: z.array(z.string().min(1).max(200)).max(10),
  builtinColumns: z.array(builtinLogColumnEnum).max(builtinLogColumnEnum.options.length),
  wrapCells: z.boolean(),
});

type LogTableShape = z.infer<typeof logTableBaseSchema>;

function refineLogTable(cfg: LogTableShape, ctx: z.RefinementCtx): void {
  if (cfg.mode === 'live' && cfg.projectId === null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Live mode requires a specific project',
      path: ['projectId'],
    });
  }
  if (cfg.builtinColumns.length + cfg.columns.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'At least one column (built-in or metadata) is required',
      path: ['columns'],
    });
  }
}

const logTableSchema = logTableBaseSchema.superRefine(refineLogTable);

// API and YAML clients written for 1.7 still send metric_chart / metric_stat.
// They are upgraded to the metrics panel before validation, the same way
// stored v1 documents are migrated on read; anything that cannot be upgraded
// falls through and is rejected by the union.
function upgradeLegacyMetricPanel(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input;
  const type = (input as { type?: unknown }).type;
  if (type !== 'metric_chart' && type !== 'metric_stat') return input;
  try {
    return migrateLegacyMetricPanel(input as MetricChartConfig | MetricStatConfig);
  } catch {
    return input;
  }
}

// The union members must stay plain ZodObjects (discriminatedUnion cannot
// contain refined schemas), so log_table's and top_n_table's cross-field rules
// are re-applied on top of the union.
const currentPanelConfigSchema = z
  .discriminatedUnion('type', [
    timeSeriesSchema,
    singleStatSchema,
    topNTableBaseSchema,
    liveLogStreamSchema,
    alertStatusSchema,
    metricsSchema,
    traceLatencySchema,
    traceVolumeSchema,
    detectionEventsSchema,
    monitorStatusSchema,
    systemStatusSchema,
    activityOverviewSchema,
    geoMapSchema,
    logTableBaseSchema,
  ])
  .superRefine((cfg, ctx) => {
    if (cfg.type === 'log_table') refineLogTable(cfg, ctx);
    if (cfg.type === 'top_n_table') refineTopNTable(cfg, ctx);
  });

export const panelConfigSchema = z.preprocess(upgradeLegacyMetricPanel, currentPanelConfigSchema);

export interface BackendPanelDefinition {
  readonly type: PanelType;
  readonly schema: z.ZodType<PanelConfig>;
  readonly defaultLayout: Pick<PanelLayout, 'w' | 'h'>;
}

/** metric_chart / metric_stat only exist as v1 documents (migrated on read/import). */
export type RegisteredPanelType = Exclude<PanelType, 'metric_chart' | 'metric_stat'>;

export const panelRegistry: Record<RegisteredPanelType, BackendPanelDefinition> = {
  metrics: {
    type: 'metrics',
    schema: metricsSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 6, h: 4 },
  },
  time_series: {
    type: 'time_series',
    schema: timeSeriesSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 8, h: 3 },
  },
  single_stat: {
    type: 'single_stat',
    schema: singleStatSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 3, h: 2 },
  },
  top_n_table: {
    type: 'top_n_table',
    schema: topNTableSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 6, h: 3 },
  },
  live_log_stream: {
    type: 'live_log_stream',
    schema: liveLogStreamSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 6, h: 4 },
  },
  alert_status: {
    type: 'alert_status',
    schema: alertStatusSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 4, h: 3 },
  },
  trace_latency: {
    type: 'trace_latency',
    schema: traceLatencySchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 6, h: 4 },
  },
  trace_volume: {
    type: 'trace_volume',
    schema: traceVolumeSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 8, h: 3 },
  },
  detection_events: {
    type: 'detection_events',
    schema: detectionEventsSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 6, h: 4 },
  },
  monitor_status: {
    type: 'monitor_status',
    schema: monitorStatusSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 6, h: 3 },
  },
  system_status: {
    type: 'system_status',
    schema: systemStatusSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 12, h: 2 },
  },
  activity_overview: {
    type: 'activity_overview',
    schema: activityOverviewSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 12, h: 4 },
  },
  geo_map: {
    type: 'geo_map',
    schema: geoMapSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 6, h: 4 },
  },
  log_table: {
    type: 'log_table',
    schema: logTableSchema as unknown as z.ZodType<PanelConfig>,
    defaultLayout: { w: 12, h: 4 },
  },
};

const panelLayoutSchema = z.object({
  x: z.number().int().min(0).max(11),
  y: z.number().int().min(0).max(1_000_000),
  w: z.number().int().min(1).max(12),
  h: z.number().int().min(1).max(20),
});

export const panelInstanceSchema = z.object({
  id: z.string().min(1).max(64),
  layout: panelLayoutSchema,
  config: panelConfigSchema,
});

export const dashboardDocumentSchema = z
  .object({
    schema_version: z.number().int().min(1),
    panels: z.array(panelInstanceSchema).max(PANELS_CEILING),
    variables: dashboardVariablesSchema.optional(),
  })
  .superRefine((doc, ctx) => {
    const declared = new Set((doc.variables ?? []).map((v) => v.name));
    doc.panels.forEach((panel, i) => {
      for (const name of collectVariableRefs(panel.config as PanelConfig)) {
        if (!declared.has(name)) {
          ctx.addIssue({
            code: 'custom',
            message: `Unknown variable "$${name}"`,
            path: ['panels', i, 'config'],
          });
        }
      }
    });
  });
