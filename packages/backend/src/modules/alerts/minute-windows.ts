import { sql, type Selectable } from 'kysely';
import type { AlertRulesTable } from '../../database/types.js';
import { minuteOf } from './rule-health.js';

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
