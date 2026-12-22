import { z } from 'zod';

export const webhookEventTypeSchema = z.enum([
  'alert.triggered',
  'alert.resolved',
  'incident.created',
  // Severity rose or a new critical or high rule joined (1.10).
  'incident.updated',
  'error.detected',
  'monitor.status_changed',
  'monitor.domain_expiry',
  'project.health.opened',
  'project.health.resolved',
  'hardware.health.degraded',
  'hardware.health.recovered',
  'channel.test',
  // Generic notification deliveries through notification channels.
  // Type-specific events (alert.triggered, etc.) use their own types via the queue jobs.
  'channel.notification',
]);
export type WebhookEventType = z.infer<typeof webhookEventTypeSchema>;

const organizationRefSchema = z.object({ id: z.string().guid(), name: z.string() });

/** Span alert rules (1.9): the span part of a metric alert instance. */
export const spanAlertInstanceContextSchema = z
  .object({
    measure: z.enum(['count', 'throughput', 'errorRate', 'avgMs', 'p50Ms', 'p95Ms', 'p99Ms']),
    stored: z.number(),
    estimated: z.boolean(),
    groups_capped: z.boolean(),
    window_from: z.string(),
    window_to: z.string(),
    analyze_query: z.string(),
  })
  .passthrough();

/**
 * Metric alert instance (1.8, alert_type 'metric'): the watched query or
 * formula, the window value of the group and its labels. Absent on log rules.
 */
export const metricAlertInstanceDataSchema = z
  .object({
    query_id: z.string(),
    source: z.string(),
    condition: z.enum(['above', 'below']),
    threshold: z.number(),
    value: z.number().nullable(),
    unit: z.string().nullable(),
    window: z.enum(['1m', '5m', '15m', '1h']),
    for_evaluations: z.number().int().min(1),
    labels: z.record(z.string(), z.string()),
    group_key: z.string(),
    reason: z.enum(['recovered', 'no_data']).optional(),
    // Span alert rules (1.9) only.
    span: spanAlertInstanceContextSchema.optional(),
  })
  .passthrough();
export type MetricAlertInstanceData = z.infer<typeof metricAlertInstanceDataSchema>;

export const alertTriggeredDataSchema = z
  .object({
    alert_name: z.string(),
    log_count: z.number(),
    threshold: z.number(),
    time_window: z.number(),
    baseline_metadata: z
      .object({
        baseline_value: z.number(),
        current_value: z.number(),
        deviation_ratio: z.number(),
        baseline_type: z.string(),
        evaluation_time: z.string(),
      })
      .nullable(),
    link: z.string(),
    /** Sigma detections only: author of the rule, when it has one. */
    rule_author: z.string().optional(),
    // Sigma detections: notices of the rule its cooldown held back since the last one.
    held_notices: z.number().int().positive().optional(),
    // 1.6 alert lifecycle fields. Optional so pre-1.6 payloads, Sigma
    // detections and replays of old deliveries stay valid.
    alert_rule_id: z.string().guid().optional(),
    renotify: z.boolean().optional(),
    firing_since: z.string().datetime().optional(),
    incident_id: z.string().guid().nullable().optional(),
    // 1.8 metric alert rules only.
    alert_type: z.enum(['threshold', 'rate_of_change', 'metric', 'span']).optional(),
    metric: metricAlertInstanceDataSchema.optional(),
  })
  .passthrough();

/**
 * A firing alert rule returned to OK. Sent only when the firing notification
 * was sent; snoozing does not suppress it. time_window is in minutes.
 */
export const alertResolvedDataSchema = z
  .object({
    alert_rule_id: z.string().guid(),
    alert_name: z.string(),
    alert_type: z.enum(['threshold', 'rate_of_change', 'metric', 'span']),
    title: z.string(),
    message: z.string(),
    log_count: z.number(),
    threshold: z.number(),
    time_window: z.number(),
    firing_since: z.string().datetime(),
    resolved_at: z.string().datetime(),
    duration_seconds: z.number().int().min(0),
    incident_id: z.string().guid().nullable(),
    link: z.string(),
    // 1.8 metric alert rules only: the instance that resolved.
    metric: metricAlertInstanceDataSchema.optional(),
  })
  .passthrough();
export type AlertResolvedData = z.infer<typeof alertResolvedDataSchema>;

export const errorDetectedDataSchema = z
  .object({
    title: z.string(),
    message: z.string(),
    severity: z.string(),
    organization: organizationRefSchema,
    // project is always sent by the producer; id may be null (ErrorNotificationJobData.projectId)
    project: z.object({ id: z.string().guid().nullable(), name: z.string() }),
    error_group_id: z.string(),
    exception_type: z.string().nullable().optional(),
    language: z.string().nullable().optional(),
    service: z.string().nullable().optional(),
    is_new: z.boolean(),
    link: z.string(),
  })
  .passthrough();

/** A domain monitor reached an expiry phase, or the domain was renewed. */
export const monitorDomainExpiryDataSchema = z
  .object({
    monitor_id: z.string(),
    monitor_name: z.string(),
    domain: z.string(),
    change: z.enum(['expiring', 'expired', 'renewed']),
    phase: z.enum(['ok', 'warning', 'critical', 'expired']),
    expires_at: z.string().datetime(),
    days_remaining: z.number().int(),
    // Set when the registry gave no answer since and the date is an earlier read.
    last_read_at: z.string().datetime().nullable().optional(),
    severity: z.string(),
    title: z.string(),
    message: z.string(),
    organization: organizationRefSchema,
    incident_id: z.string().guid().nullable(),
    link: z.string(),
  })
  .passthrough();

export const monitorStatusChangedDataSchema = z
  .object({
    monitor_id: z.string(),
    monitor_name: z.string(),
    status: z.string(),
    severity: z.string(),
    title: z.string(),
    message: z.string(),
    organization: organizationRefSchema,
    target: z.string().nullable().optional(),
    error_code: z.string().nullable().optional(),
    response_time_ms: z.number().nullable().optional(),
    consecutive_failures: z.number().optional(),
    downtime_duration: z.string().nullable().optional(),
    link: z.string(),
  })
  .passthrough();

export const incidentCreatedDataSchema = z
  .object({
    title: z.string(),
    message: z.string(),
    severity: z.string(),
    organization: organizationRefSchema,
    incident_id: z.string(),
    affected_services: z.array(z.string()).optional(),
    /** Security incidents: authors of the rules that matched, when they have one. */
    rule_authors: z.array(z.string()).optional(),
    link: z.string(),
  })
  .passthrough();

/** Project health issue opened or resolved. resolved_at is null while open. */
export const projectHealthDataSchema = z
  .object({
    project_id: z.string().guid(),
    project_name: z.string(),
    check_key: z.string(),
    severity: z.enum(['critical', 'warning']),
    title: z.string(),
    message: z.string(),
    opened_at: z.string().datetime(),
    resolved_at: z.string().datetime().nullable(),
    details: z.record(z.string(), z.unknown()),
    link: z.string(),
  })
  .passthrough();
export type ProjectHealthData = z.infer<typeof projectHealthDataSchema>;

/**
 * Hardware host health got worse (degraded: ok to warning or critical, or
 * warning to critical) or came back to ok (recovered). `findings` are the
 * evaluator findings at that moment, worst first (empty on recovered).
 */
export const hardwareHealthDataSchema = z
  .object({
    host_id: z.string().guid(),
    host_name: z.string(),
    project_id: z.string().guid(),
    project_name: z.string(),
    status: z.enum(['ok', 'warning', 'critical']),
    previous_status: z.string(),
    severity: z.enum(['critical', 'warning', 'ok']),
    title: z.string(),
    message: z.string(),
    findings: z.array(
      z
        .object({
          component: z.string(),
          hw_id: z.string(),
          severity: z.string(),
          code: z.string(),
          message: z.string(),
        })
        .passthrough()
    ),
    incident_id: z.string().guid().nullable(),
    changed_at: z.string().datetime(),
    link: z.string(),
  })
  .passthrough();
export type HardwareHealthData = z.infer<typeof hardwareHealthDataSchema>;

export const channelNotificationDataSchema = z
  .object({
    title: z.string(),
    message: z.string(),
    severity: z.string().optional(),
    organization: z.object({ id: z.string().guid(), name: z.string() }).optional(),
    link: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export const webhookEnvelopeSchema = z.object({
  id: z.string().regex(/^evt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  type: webhookEventTypeSchema,
  version: z.literal(1),
  occurredAt: z.string().datetime(),
  organizationId: z.string().guid(),
  projectId: z.string().guid().nullable(),
  data: z.record(z.string(), z.unknown()),
});
export type WebhookEnvelope = z.infer<typeof webhookEnvelopeSchema>;

export const WEBHOOK_EVENT_DATA_SCHEMAS = {
  'alert.triggered': alertTriggeredDataSchema,
  'alert.resolved': alertResolvedDataSchema,
  'incident.created': incidentCreatedDataSchema,
  'incident.updated': incidentCreatedDataSchema,
  'error.detected': errorDetectedDataSchema,
  'monitor.status_changed': monitorStatusChangedDataSchema,
  'monitor.domain_expiry': monitorDomainExpiryDataSchema,
  'project.health.opened': projectHealthDataSchema,
  'project.health.resolved': projectHealthDataSchema,
  'hardware.health.degraded': hardwareHealthDataSchema,
  'hardware.health.recovered': hardwareHealthDataSchema,
  'channel.test': channelNotificationDataSchema,
  'channel.notification': channelNotificationDataSchema,
} as const;

/** Parse an envelope AND validate its per-type data schema. */
export function parseWebhookEvent(input: unknown): WebhookEnvelope {
  const envelope = webhookEnvelopeSchema.parse(input);
  WEBHOOK_EVENT_DATA_SCHEMAS[envelope.type].parse(envelope.data);
  return envelope;
}
