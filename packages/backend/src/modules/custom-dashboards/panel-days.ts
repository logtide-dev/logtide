// ============================================================================
// Daily panel series in the viewer's time zone
// ============================================================================
//
// The UTC series come from the daily aggregates (panel-data-service). A zone
// with other day boundaries adds up hours, or quarter hours, into its own days.
// Only whole days of the window are drawn, plus today: a day cut short by the
// window would read as a quiet one.

import { sql } from 'kysely';
import { dayIndex, type ZonedDays } from '@logtide/shared';
import { db } from '../../database/index.js';
import { reservoir } from '../../database/reservoir.js';
import { readLogBuckets } from '../query/log-buckets.js';
import { createLimiter } from '../metrics/query/service.js';

/** The plan without the first day when the window starts inside it; null when none is left. */
export function wholeDays(plan: ZonedDays, from: Date): ZonedDays | null {
  const starts = plan.starts.filter((start) => start >= from.getTime());
  return starts.length > 0 ? { ...plan, starts } : null;
}

export const dayTimes = (plan: ZonedDays): string[] => plan.starts.map((s) => new Date(s).toISOString());

/** Log counts per day of the plan, with the error and critical ones apart. */
export async function logsPerDay(
  plan: ZonedDays,
  to: Date,
  projectIds: string[],
  service: string | undefined,
  add: (day: number, level: string, count: number) => void
): Promise<void> {
  const buckets = await readLogBuckets({
    projectIds,
    service,
    from: new Date(plan.starts[0]),
    to,
    bucketSeconds: plan.stepSeconds,
  });
  for (const bucket of buckets) {
    const day = dayIndex(plan.starts, bucket.time.getTime());
    if (day < 0) continue;
    for (const [level, count] of Object.entries(bucket.byLevel)) add(day, level, Number(count));
  }
}

/** Span volume per day from the engine's hourly totals. */
export async function spanVolumePerDay(
  plan: ZonedDays,
  to: Date,
  projectIds: string[],
  serviceName: string | undefined
) {
  const rows = await reservoir.getSpanTimeseries({
    projectIds,
    from: new Date(plan.starts[0]),
    to,
    bucket: 'hour',
    serviceName,
  });
  const days = plan.starts.map(() => ({ total: 0, errors: 0, rows: 0, estimated: false }));
  for (const row of rows) {
    const i = dayIndex(plan.starts, row.time.getTime());
    if (i < 0) continue;
    days[i].total += row.spanCount;
    days[i].errors += row.errorCount;
    days[i].rows += 1;
    if (row.estimated) days[i].estimated = true;
  }
  return days;
}

/**
 * Latency per day. Percentiles cannot be added up from hours, so each day is
 * one aggregation of its own window.
 */
export async function spanLatencyPerDay(
  plan: ZonedDays,
  to: Date,
  projectIds: string[],
  serviceName: string | undefined
) {
  const limit = createLimiter(4);
  const days = await Promise.all(
    plan.starts.map((start, i) =>
      limit(async () => {
        const next = i + 1 < plan.starts.length ? plan.starts[i + 1] - 1 : to.getTime();
        const result = await reservoir.aggregateSpans({
          projectId: projectIds,
          from: new Date(start),
          to: new Date(Math.min(next, to.getTime())),
          ...(serviceName ? { serviceName } : {}),
        });
        const group = result.groups[0];
        return group && group.stored > 0 ? { time: new Date(start), ...group } : null;
      })
    )
  );
  return days.filter((d): d is NonNullable<typeof d> => d !== null);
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
  to: Date,
  filters: DetectionFilters,
  { securityOnly = true }: { securityOnly?: boolean } = {}
) {
  const hour = sql<Date>`time_bucket('1 hour', time)`;
  let query = db
    .selectFrom('detection_events')
    .select([hour.as('bucket'), sql<number>`count(*)::int`.as('count')])
    .where('organization_id', '=', filters.organizationId)
    .where('time', '>=', new Date(plan.starts[0]))
    .where('time', '<=', to);
  if (securityOnly) query = query.where('category', '=', 'security');
  if (filters.projectId) query = query.where('project_id', '=', filters.projectId);
  if (filters.severities && filters.severities.length > 0) {
    query = query.where('severity', 'in', filters.severities as never);
  }
  const counts = plan.starts.map(() => 0);
  for (const row of await query.groupBy(hour).execute()) {
    const i = dayIndex(plan.starts, new Date(row.bucket).getTime());
    if (i >= 0) counts[i] += Number(row.count);
  }
  return plan.starts
    .map((start, i) => ({ time: new Date(start).toISOString(), count: counts[i] }))
    .filter((point) => point.count > 0);
}
