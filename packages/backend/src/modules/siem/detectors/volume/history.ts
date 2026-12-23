/** How far back the logs of an organization can be read. */
import { WINDOW_MS } from '../../../anomaly/types.js';

const DAY_MS = 86_400_000;
/** Counts are kept, and read back, for five weeks. */
export const HISTORY_DAYS = 35;

/**
 * Start of the logs that can be counted: five weeks, or what retention leaves.
 * The oldest day of retention is being deleted and would read as fewer logs.
 */
export function readableFrom(now: Date, retentionDays: number): Date {
  const days = Math.min(HISTORY_DAYS, Math.max(1, retentionDays - 1));
  return new Date(Math.ceil((now.getTime() - days * DAY_MS) / WINDOW_MS) * WINDOW_MS);
}
