import type { IngestionRange, IngestionStats, IngestionVolumes } from '$lib/api/admin';

export const INGESTION_RANGES: Array<{ value: IngestionRange; label: string; seconds: number; previous: string }> = [
  { value: '1h', label: 'Last hour', seconds: 3600, previous: 'previous hour' },
  { value: '24h', label: 'Last 24 hours', seconds: 86_400, previous: 'previous 24 hours' },
  { value: '7d', label: 'Last 7 days', seconds: 7 * 86_400, previous: 'previous 7 days' },
  { value: '30d', label: 'Last 30 days', seconds: 30 * 86_400, previous: 'previous 30 days' },
];

export function ingestionRange(value: string | null): (typeof INGESTION_RANGES)[number] {
  return INGESTION_RANGES.find((r) => r.value === value) ?? INGESTION_RANGES[1];
}

export const totalBytes = (v: IngestionVolumes): number => v.logs.bytes + v.spans.bytes + v.metrics.bytes;

/** Events per second: two decimals under 10, so a quiet instance does not read as zero. */
export function formatRate(events: number, seconds: number): string {
  const rate = events / seconds;
  if (rate > 0 && rate < 0.01) return '<0.01';
  return Number(rate.toFixed(rate < 10 ? 2 : rate < 100 ? 1 : 0)).toLocaleString('en-US');
}

/** "+12% vs previous 24 hours", or null with nothing to compare to. */
export function changeText(current: number, previous: number, label: string): string | null {
  if (previous <= 0) return null;
  const pct = Math.round(((current - previous) / previous) * 100);
  return `${pct > 0 ? '+' : ''}${pct.toLocaleString('en-US')}% vs ${label}`;
}

interface ProblemMeta {
  label: string;
  help: string;
  /** Data was lost or not processed. */
  alarm: boolean;
}

const SKEW_HELP = 'The time sent was far from the server time.';

const PROBLEMS: Record<string, ProblemMeta> = {
  'ingestion.pii_rejected': { label: 'Rejected by PII masking', help: 'Records refused at the masking step, not stored.', alarm: true },
  'ingestion.storage_failed': { label: 'Not stored', help: 'Writes the storage did not take. Senders were asked to send again, except for records it can never hold.', alarm: true },
  'ingestion.detection_enqueue_failed': { label: 'Not queued for detection', help: 'Logs stored but not checked against Sigma rules.', alarm: true },
  'ingestion.exception_enqueue_failed': { label: 'Not queued for error grouping', help: 'Logs stored but missing from Errors.', alarm: true },
  'ingestion.identifier_failed': { label: 'Identifier extraction failed', help: 'Logs stored without extracted identifiers.', alarm: false },
  'ingestion.pipeline_failed': { label: 'Pipeline step failed', help: 'Logs stored without some of the fields of their pipeline.', alarm: false },
  'ingestion.timestamp_skew': { label: 'Log timestamps out of range', help: SKEW_HELP, alarm: false },
  'ingestion.span_timestamp_skew': { label: 'Span timestamps out of range', help: SKEW_HELP, alarm: false },
  'ingestion.metric_timestamp_skew': { label: 'Metric timestamps out of range', help: SKEW_HELP, alarm: false },
  'ingestion.spans_sampled_out': { label: 'Spans dropped by sampling', help: 'Received and not stored, as set by the sampling rate of the project.', alarm: false },
  'ingestion.revoked_key': { label: 'Sends with a revoked API key', help: 'Refused. Counted at most once a minute per key.', alarm: true },
};

export type IngestionProblemRow = ProblemMeta & IngestionStats['problems'][number];

/** Only what happened in the range, data loss first. */
export function problemRows(problems: IngestionStats['problems']): IngestionProblemRow[] {
  return problems
    .filter((p) => p.count > 0)
    .map((p) => ({ ...p, ...(PROBLEMS[p.type] ?? { label: p.type, help: '', alarm: false }) }))
    .sort((a, b) => Number(b.alarm) - Number(a.alarm) || b.count - a.count);
}
