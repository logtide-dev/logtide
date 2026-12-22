/** The window a security view asks for: a preset, or two instants chosen by hand. */

import { z } from 'zod';
import { TIME_RANGE_PRESETS, timeRangePresetToMs, type TimeRangePreset } from '@logtide/shared';

/** Longest window accepted, a little over a year. */
export const MAX_WINDOW_MS = 400 * 24 * 60 * 60 * 1000;

export const windowFields = {
  timeRange: z.enum(TIME_RANGE_PRESETS as unknown as [TimeRangePreset, ...TimeRangePreset[]]).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
};

export function windowIsValid(q: { timeRange?: string; from?: Date; to?: Date }): boolean {
  if (q.from || q.to) {
    if (!q.from || !q.to) return false;
    const span = q.to.getTime() - q.from.getTime();
    return span > 0 && span <= MAX_WINDOW_MS;
  }
  return true;
}

export const WINDOW_ERROR = 'Give both "from" and "to", in order, at most 400 days apart';

/** The two instants of a valid window; 24 hours when nothing was asked. */
export function resolveWindow(q: { timeRange?: TimeRangePreset; from?: Date; to?: Date }): { from: Date; to: Date } {
  if (q.from && q.to) return { from: q.from, to: q.to };
  const to = new Date();
  return { from: new Date(to.getTime() - timeRangePresetToMs(q.timeRange ?? '24h')), to };
}
