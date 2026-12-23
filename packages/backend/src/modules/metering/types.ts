/**
 * Resource usage metering event types (#212).
 * The full set is declared up front so deferred recording sites
 * (spans, metric cardinality, storage snapshots) need no type change.
 * Wired recording sites: `logs.ingested.*`, `spans.ingested`, `spans.ingested.bytes`,
 * `metrics.ingested.datapoints` and `metrics.ingested.bytes` (billed, so no
 * `ingestion.` prefix).
 */
export type MeteringEventType =
  | 'logs.ingested.bytes'
  | 'logs.ingested.events'
  | 'spans.ingested'
  | 'spans.ingested.bytes'
  | 'metrics.ingested.datapoints'
  | 'metrics.ingested.bytes'
  | 'metrics.cardinality'
  | 'storage.snapshot'
  // Ingestion health counters (WS1): not billed, surfaced in admin stats.
  | 'ingestion.pii_rejected'
  | 'ingestion.detection_enqueue_failed'
  | 'ingestion.exception_enqueue_failed'
  | 'ingestion.identifier_failed'
  // Logs stored without the fields of a pipeline step that failed: one event per
  // batch, step and reason, metadata { pipelineId, stepIndex, reason }.
  | 'ingestion.pipeline_failed'
  // Logs, spans or data points the storage did not take: metadata { signal, reason }.
  // `unavailable` was answered with 503 and can arrive again; the others are lost.
  | 'ingestion.storage_failed'
  // Clock skew at ingestion (#279): not billed, surfaced in admin stats and per project.
  | 'ingestion.timestamp_skew'
  // Clock skew for spans/metrics (span-metric-skew): same rationale as above,
  // kept under the ingestion.* prefix (see breakdown.ts / recorder.ts).
  | 'ingestion.span_timestamp_skew'
  | 'ingestion.metric_timestamp_skew'
  // Spans dropped by the project's trace sampling rate: accepted but not stored,
  // so not billed. Shown on the project settings page.
  | 'ingestion.spans_sampled_out'
  // Data sent with a revoked API key (project health check).
  | 'ingestion.revoked_key';

export interface MeteringEvent {
  type: MeteringEventType;
  quantity: number;
  organizationId: string;
  projectId?: string;
  metadata?: Record<string, unknown>;
  /** Defaults to now() at flush time if omitted. */
  time?: Date;
}
