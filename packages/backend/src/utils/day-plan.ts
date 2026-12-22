import { planZonedDays, type ZonedDays } from '@logtide/shared';

const DAY_MS = 86_400_000;
/** How far back zones with 30 or 45 minutes get their own days from logs (the minute aggregates). */
const QUARTER_HOUR_DAYS = 31;

/**
 * Days of the viewer's zone for a daily series, null for UTC days.
 * 'logs' and 'events' (rows read one by one) can be cut every quarter hour,
 * 'hourly' sources (spans, metrics, detections) only on whole hours.
 */
export function planDays(
  from: Date,
  to: Date,
  timeZone: string | null | undefined,
  source: 'logs' | 'events' | 'hourly',
  now: Date = new Date()
): ZonedDays | null {
  const recent = from.getTime() >= now.getTime() - QUARTER_HOUR_DAYS * DAY_MS;
  const finest = source === 'events' || (source === 'logs' && recent) ? 900 : 3600;
  return planZonedDays(from.getTime(), to.getTime(), timeZone, finest);
}
