import type { Selectable } from 'kysely';
import type { AlertRulesTable } from '../../database/types.js';
import { failingSince, MINUTE_MS, timeOf } from './checks-state.js';

/**
 * The line of the rules that timed out last time. They share few places, so who goes next matters.
 *
 * Every organization has rounds of its own. In a round each of its rules gets one try. The number
 * of the round is written on the rule when its try starts (`metadata.slowRound`), and only a rule
 * with a lower number can be next. The round is over when no rule of the organization that is due
 * has a lower number, and the next number begins. So nobody has a second try before everybody had
 * the first, whatever the order or the worker: all that is needed to go on is on the rules. A rule
 * marked while a round is going joins it, unless it had a try in it.
 *
 * The organizations take turns of half a minute (OrganizationTurns), one try at a time each. How
 * long a rule waits therefore depends on the slow rules of its own organization and on how many
 * organizations have some, never on how many another one has.
 *
 * Inside an organization the rules that worked most recently come first: after an outage those are
 * the healthy ones, which are quick.
 */

type Rule = Selectable<AlertRulesTable>;

const TURN_MS = 30_000;

/** Number of the last round a rule had a try in, 0 for none. */
export function roundOf(rule: Pick<Rule, 'metadata'>): number {
  const round = rule.metadata?.slowRound;
  return typeof round === 'number' ? round : 0;
}

/** The highest round number on any rule of each organization. */
export function lastRoundsOf(rules: Pick<Rule, 'organization_id' | 'metadata'>[]): Map<string, number> {
  const last = new Map<string, number>();
  for (const rule of rules) last.set(rule.organization_id, Math.max(last.get(rule.organization_id) ?? 0, roundOf(rule)));
  return last;
}

/** How recently a rule was fine: it worked then, or it only began to fail. */
const fineAt = (rule: Pick<Rule, 'metadata' | 'last_evaluated_at'>) => Math.max(timeOf(rule.last_evaluated_at), failingSince(rule));

/** Who had its turn longest ago comes first. In memory: a new worker starts with everybody equal. */
export class OrganizationTurns {
  private count = 0;
  private readonly of = new Map<string, { since: number; ms: number }>();

  /** The organizations with slow rules now. A new one goes behind those that wait already. */
  look(organizationIds: Iterable<string>): void {
    const now = new Set(organizationIds);
    for (const id of this.of.keys()) if (!now.has(id)) this.of.delete(id);
    this.count++;
    for (const id of now) if (!this.of.has(id)) this.of.set(id, { since: this.count, ms: 0 });
  }

  /** A try took this long. The turn is over after half a minute, however many tries that was. */
  used(organizationId: string, ms: number): void {
    const turn = this.of.get(organizationId);
    if (!turn) return;
    turn.ms += ms;
    if (turn.ms >= TURN_MS) this.of.set(organizationId, { since: ++this.count, ms: 0 });
  }

  /** Lower goes first. */
  place(organizationId: string): number {
    return this.of.get(organizationId)?.since ?? 0;
  }
}

/**
 * Who is next, and in which round of its organization; null when nobody can start now.
 * `due` are the rules in line whose pause is over, `lastRounds` the highest number on any rule of
 * each organization, `busy` the organizations with a try going on.
 */
export function nextTry<T extends Pick<Rule, 'id' | 'organization_id' | 'metadata' | 'last_evaluated_at'>>(
  due: T[],
  lastRounds: ReadonlyMap<string, number>,
  busy: ReadonlySet<string>,
  turns: Pick<OrganizationTurns, 'place'>
): { rule: T; round: number } | null {
  const lastRound = (rule: T) => lastRounds.get(rule.organization_id) ?? 0;
  const hadItsTry = (rule: T) => (roundOf(rule) < lastRound(rule) ? 0 : 1);
  const order = (a: T, b: T) =>
    turns.place(a.organization_id) - turns.place(b.organization_id) ||
    (a.organization_id === b.organization_id ? hadItsTry(a) - hadItsTry(b) : 0) ||
    fineAt(b) - fineAt(a) ||
    (a.id < b.id ? -1 : 1);
  // Per organization first: across them the order is not one of rounds.
  const firsts = new Map<string, T>();
  for (const rule of due) {
    if (busy.has(rule.organization_id)) continue;
    const first = firsts.get(rule.organization_id);
    if (!first || order(rule, first) < 0) firsts.set(rule.organization_id, rule);
  }
  let next: T | null = null;
  for (const rule of firsts.values()) if (!next || order(rule, next) < 0) next = rule;
  return next && { rule: next, round: lastRound(next) + hadItsTry(next) };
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
