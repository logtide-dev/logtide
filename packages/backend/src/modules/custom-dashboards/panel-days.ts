// ============================================================================
// Daily panel series in the viewer's time zone
// ============================================================================
//
// The UTC series come from the daily aggregates (panel-data-service). A zone
// with other day boundaries adds up hours, or quarter hours, into its own days.
// The first day is counted from the start of the window and marked as partial,
// as on every daily chart.

import { sql } from 'kysely';
import { dayIndex, type ZonedDays } from '@logtide/shared';
import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import { readLogBuckets } from '../query/log-buckets.js';

export const dayTimes = (plan: ZonedDays): string[] => plan.starts.map((s) => new Date(s).toISOString());

/** Log counts of [from, to] per day of the plan, level by level. */
export async function logsPerDay(
  plan: ZonedDays,
  from: Date,
  to: Date,
  projectIds: string[],
  service: string | undefined,
  add: (day: number, level: string, count: number) => void
): Promise<void> {
  const buckets = await readLogBuckets({
    projectIds,
    service,
    from,
    to,
    bucketSeconds: plan.stepSeconds,
  });
  for (const bucket of buckets) {
    // The first bucket can start before `from`: what it counts is from `from` on.
    const day = dayIndex(plan.starts, Math.max(bucket.time.getTime(), from.getTime()));
    if (day < 0) continue;
    for (const [level, count] of Object.entries(bucket.byLevel)) add(day, level, Number(count));
  }
}

/** Span volume per day from the engine's hourly totals. */
export async function spanVolumePerDay(
  plan: ZonedDays,
  from: Date,
  to: Date,
  projectIds: string[],
  serviceName: string | undefined
) {
  const rows = await reservoir.getSpanTimeseries({
    projectIds,
    from,
    to,
    bucket: 'hour',
    serviceName,
  });
  const days = plan.starts.map(() => ({ total: 0, errors: 0, rows: 0, estimated: false }));
  for (const row of rows) {
    const i = dayIndex(plan.starts, Math.max(row.time.getTime(), from.getTime()));
    if (i < 0) continue;
    days[i].total += row.spanCount;
    days[i].errors += row.errorCount;
    days[i].rows += 1;
    if (row.estimated) days[i].estimated = true;
  }
  return days;
}

export interface DetectionFilters {
  organizationId: string;
  projectId?: string | null;
  severities?: string[];
}

/**
 * Detections per day, counted like the SIEM timeline (security ones only). Only the days
 * with detections are listed, as that timeline does.
 */
export async function detectionsPerDay(
  plan: ZonedDays,
  from: Date,
  to: Date,
  filters: DetectionFilters,
  { securityOnly = true }: { securityOnly?: boolean } = {}
) {
  const hour = sql<Date>`time_bucket('1 hour', time)`;
  let query = db
    .selectFrom('detection_events')
    .select([hour.as('bucket'), sql<number>`count(*)::int`.as('count')])
    .where('organization_id', '=', filters.organizationId)
    .where('time', '>=', from)
    .where('time', '<=', to);
  if (securityOnly) query = query.where('category', '=', 'security');
  if (filters.projectId) query = query.where('project_id', '=', filters.projectId);
  if (filters.severities && filters.severities.length > 0) {
    query = query.where('severity', 'in', filters.severities as never);
  }
  const counts = plan.starts.map(() => 0);
  for (const row of await query.groupBy(hour).execute()) {
    const i = dayIndex(plan.starts, Math.max(new Date(row.bucket).getTime(), from.getTime()));
    if (i >= 0) counts[i] += Number(row.count);
  }
  return plan.starts
    .map((start, i) => ({ time: new Date(start).toISOString(), count: counts[i] }))
    .filter((point) => point.count > 0);
}
