import { sql, type Selectable } from 'kysely';
import type { AlertRulesTable } from '../../database/types.js';
import { minuteOf } from './checks-state.js';

/**
 * Metric and span rules read windows of whole minutes and count breaches in a row, so each
 * minute has one window and every window has to be evaluated once: skipping one loses a
 * breach, reading one twice counts it twice.
 *
 * The minute of `last_evaluated_at` is the last window evaluated. It is written in the
 * transaction that applies the window, which also refuses a second evaluation. A pass that
 * starts late, or one that failed, leaves windows behind: the next one takes them first,
 * each at its own time.
 */

const MINUTE_MS = 60_000;
/** Most windows taken at once. After a longer gap the older ones are left out: nobody needs old notices. */
export const MAX_WINDOWS = 3;

/**
 * `last_evaluated_at` for every write that switches a rule on: a rule that was off starts from
 * now, and does not go back for the minutes it was off. One that is on already goes on.
 */
export const NOT_EVALUATED_WHILE_OFF = sql<Date | null>`CASE WHEN enabled THEN last_evaluated_at ELSE NULL END`;

/** A time a rule was not checked for, kept in `metadata.gap` for its owner. ISO strings. */
export interface CheckGap {
  from: string;
  to: string;
}

/** The hole before the window of `now`, when windows were left out since the last one evaluated. */
export function windowsLost(lastEvaluatedAt: Date | null, now: Date): CheckGap | null {
  if (!lastEvaluatedAt) return null;
  const lost = minuteOf(now.getTime()) - minuteOf(lastEvaluatedAt.getTime()) - 1;
  return lost > 0 ? { from: lastEvaluatedAt.toISOString(), to: now.toISOString() } : null;
}

/** The same for a log rule: its window slides, so only a hole longer than the window loses logs. */
export function logsLost(rule: Pick<Selectable<AlertRulesTable>, 'last_evaluated_at' | 'time_window'>, now: Date): CheckGap | null {
  if (!rule.last_evaluated_at) return null;
  const last = new Date(rule.last_evaluated_at).getTime();
  const from = now.getTime() - rule.time_window * MINUTE_MS;
  return from - last >= MINUTE_MS ? { from: new Date(last).toISOString(), to: new Date(from).toISOString() } : null;
}

export function withGap(metadata: Record<string, unknown> | null, gap: CheckGap): Record<string, unknown> {
  return { ...(metadata && typeof metadata === 'object' ? metadata : {}), gap };
}

/** The last hole of a rule, null when there was none. */
export function gapOf(metadata: unknown): CheckGap | null {
  const gap = (metadata as { gap?: CheckGap } | null)?.gap;
  return gap && typeof gap.from === 'string' && typeof gap.to === 'string' ? { from: gap.from, to: gap.to } : null;
}

/** The times at which a rule is still to be evaluated, oldest first, the last one in the minute of `now`. */
export function dueWindows(rule: Pick<Selectable<AlertRulesTable>, 'last_evaluated_at'>, now: Date): Date[] {
  const current = minuteOf(now.getTime());
  const last = rule.last_evaluated_at ? minuteOf(new Date(rule.last_evaluated_at).getTime()) : null;
  // Never evaluated, or the clock was moved back: only now. Two workers never differ by more than a little.
  if (last === null || last > current + 2) return [now];
  const first = Math.max(last + 1, current - MAX_WINDOWS + 1);
  const times: Date[] = [];
  for (let minute = first; minute <= current; minute++) times.push(new Date(now.getTime() - (current - minute) * MINUTE_MS));
  return times;
}
