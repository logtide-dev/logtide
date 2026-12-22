import type { Selectable } from 'kysely';
import type { AlertRulesTable } from '../../database/types.js';
import { failingSince, MINUTE_MS, timeOf } from './checks-state.js';

/**
 * The line of the rules that timed out last time. They share few places, so who goes next matters.
 *
 * It works in rounds. In a round every rule gets one try. The number of the round is written on the
 * rule when its try starts (`metadata.slowRound`), and only a rule with a lower number can be next.
 * The round is over when no rule that is due has a lower number, and the next number begins. So
 * nobody has a second try before everybody had the first, whatever the order, the number of
 * organizations or the worker: all that is needed to go on is on the rules. A rule marked while a
 * round is going joins it, unless it had a try in it.
 *
 * The order inside a round cannot take a try from anybody, it only says who is first: the
 * organizations take turns of half a minute, and in each the rules that worked most recently come
 * first. After an outage those are the healthy ones, which are quick.
 */

type Rule = Selectable<AlertRulesTable>;

const TURN_MS = 30_000;

/** Number of the last round a rule had a try in, 0 for none. */
export function roundOf(rule: Pick<Rule, 'metadata'>): number {
  const round = rule.metadata?.slowRound;
  return typeof round === 'number' ? round : 0;
}

/** How recently a rule was fine: it worked then, or it only began to fail. */
const fineAt = (rule: Pick<Rule, 'metadata' | 'last_evaluated_at'>) => Math.max(timeOf(rule.last_evaluated_at), failingSince(rule));

/**
 * Who is next, and in which round; null when nobody can start now.
 * `due` are the rules in line whose pause is over, `lastRound` the highest number on any rule,
 * `busy` the organizations with a try going on, `usedMs` the time each had in the round `lastRound`.
 */
export function nextTry<T extends Pick<Rule, 'id' | 'organization_id' | 'metadata' | 'last_evaluated_at'>>(
  due: T[],
  lastRound: number,
  busy: ReadonlySet<string>,
  usedMs: ReadonlyMap<string, number>
): { rule: T; round: number } | null {
  const left = due.filter((rule) => roundOf(rule) < lastRound);
  const round = left.length > 0 ? lastRound : lastRound + 1;
  const turns = (rule: T) => (round === lastRound ? Math.floor((usedMs.get(rule.organization_id) ?? 0) / TURN_MS) : 0);
  let next: T | null = null;
  for (const rule of left.length > 0 ? left : due) {
    if (busy.has(rule.organization_id)) continue;
    if (!next || (turns(rule) - turns(next) || fineAt(next) - fineAt(rule) || (rule.id < next.id ? -1 : 1)) < 0) next = rule;
  }
  return next && { rule: next, round };
}

const OUTAGE_RULES = 3;
/** Starts of queries are not exact to the minute. */
const SLACK_MS = 2 * MINUTE_MS;

/**
 * Notices the end of an outage: several rules timed out with no answer of the storage in between,
 * then it answers. The rules that began to fail in that time are not slow, and need not wait in line.
 */
export class OutageWatch {
  private readonly timedOut = new Set<string>();
  private answeredAt = 0;
  private last: { from: number; to: number } | null = null;

  /** At the start of a pass. In a new process, or after the clock was moved back, the rules say what happened before. */
  begin(rules: Rule[], now: Date): void {
    if (this.answeredAt !== 0 && this.answeredAt <= now.getTime() + SLACK_MS) return;
    this.last = null;
    this.timedOut.clear();
    this.answeredAt = rules.reduce((last, rule) => {
      const at = timeOf(rule.last_evaluated_at);
      return at <= now.getTime() ? Math.max(last, at) : last;
    }, 0);
    for (const rule of rules) {
      if (rule.consecutive_timeouts > 0 && timeOf(rule.last_error_at) > this.answeredAt) this.timedOut.add(rule.id);
    }
  }

  timeout(ruleId: string): void {
    this.timedOut.add(ruleId);
  }

  answer(at: Date): void {
    if (this.timedOut.size >= OUTAGE_RULES) this.last = { from: this.answeredAt - SLACK_MS, to: at.getTime() };
    this.timedOut.clear();
    this.answeredAt = Math.max(this.answeredAt, at.getTime());
  }

  /** Marked by the last outage and not tried since. */
  marked(rule: Pick<Rule, 'metadata' | 'last_error_at'>, now: Date): boolean {
    if (!this.last || this.last.to > now.getTime()) return false;
    return timeOf(rule.last_error_at) <= this.last.to && failingSince(rule) >= this.last.from;
  }
}
