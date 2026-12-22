import type { Selectable } from 'kysely';
import type { AlertRulesTable } from '../../database/types.js';
import type { AlertChecksNotificationData } from './types.js';

/**
 * What is known about the checks of a rule, and what follows from it: when it may be tried
 * again, and what people are told. Pure functions of the rows and the time; rule-health.ts
 * applies them in the database, and the simulation in the tests runs them as they are.
 *
 * - People are told once when a rule was not checked for 15 of the last 60 minutes, in a
 *   row or not, and once when it has worked again for a while (longer for a rule that
 *   already came back and failed again).
 * - An organization has one message on its way at a time. It counts once the queue has taken
 *   it; one the queue refused is offered again every minute, for as long as it is true.
 * - All failing rules of an organization share one on-call incident. `paged` stays on the rules
 *   it was opened for until a message that closes it was taken, so whatever happens in between,
 *   an incident without a rule people were told about gets closed.
 */

type Rule = Selectable<AlertRulesTable>;

export const MINUTE_MS = 60_000;
/** Minutes without a check, among the last BLIND_WINDOW_MINUTES, before anybody is told. */
export const TELL_AFTER_MINUTES = 15;
const BLIND_WINDOW_MINUTES = 60;
/** Between two messages about failing rules of one organization; the rules of the meantime share the next one. */
export const TELL_GAP_MS = 10 * MINUTE_MS;
/** Before the same rule is told as failing again after it was told as working. */
export const TELL_AGAIN_MS = 60 * MINUTE_MS;
/** How long a rule works again before that is told: the first time in a day, the second, then every other. */
const STABLE_MS = [5 * MINUTE_MS, 20 * MINUTE_MS, 60 * MINUTE_MS];
const TELLS_FORGOTTEN_MS = 24 * 60 * MINUTE_MS;
/** How much longer the first rules that work again wait for the others of the same message. */
export const RECOVERY_WAIT_MS = 15 * MINUTE_MS;
/** A message with an unknown outcome (its worker went away), or a refused one, is offered again after this long. */
const OFFER_AGAIN_MS = 50_000;

/** Longest wait between two attempts of a rule that keeps timing out. */
export const MAX_TIMEOUT_PAUSE_MINUTES = 15;

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

/** `timeoutPauseMinutes`, never longer than `longest`. */
export function pauseMinutes(timeouts: number, longest: number = MAX_TIMEOUT_PAUSE_MINUTES): number {
  return Math.min(longest, 2 ** Math.max(0, Math.min(timeouts, 10) - 1));
}

/** Minutes until the next attempt after this many timeouts in a row: 1, 2, 4, 8, then 15. */
export function timeoutPauseMinutes(timeouts: number): number {
  return pauseMinutes(timeouts);
}

export const minuteOf = (time: number) => Math.floor(time / MINUTE_MS);

export const timeOf = (value: Date | string | null | undefined) => (value ? new Date(value).getTime() : 0);

/** Milliseconds since `time`; a time well in the future (the clock was moved back) is as good as long ago. */
function ageOf(time: number, now: number): number {
  return time === 0 || time > now + 2 * MINUTE_MS ? Infinity : now - time;
}

/** Time of the last attempt, failed or not; 0 for a rule that was never tried. */
export function lastAttempt(rule: Pick<Rule, 'last_evaluated_at' | 'last_error_at'>): number {
  return Math.max(timeOf(rule.last_evaluated_at), timeOf(rule.last_error_at));
}

/**
 * How much earlier than a whole number of minutes after its last attempt a rule may start:
 * its place in a pass differs from one to the next. The rest of a minute is more than half
 * of it, so two workers any number of seconds apart settle at one evaluation a minute.
 */
const EARLY_MS = 25_000;

/**
 * Whether a log rule was evaluated about a minute ago, by the time since the start of its own
 * evaluation. Never by calendar minutes: a pass that crosses one would make the next pass skip
 * its rules. Rules that read whole minutes have dueWindows instead (minute-windows.ts).
 */
export function minuteIsOver(rule: Pick<Rule, 'last_evaluated_at'>, now: Date): boolean {
  return ageOf(timeOf(rule.last_evaluated_at), now.getTime()) >= MINUTE_MS - EARLY_MS;
}

/** Whether the pause after the last failure is over, by the time since the start of that attempt. */
export function pauseIsOver(
  rule: Pick<Rule, 'last_error_at' | 'consecutive_timeouts'>,
  now: Date,
  longest?: number
): boolean {
  const pause = pauseMinutes(rule.consecutive_timeouts, longest) * MINUTE_MS - EARLY_MS;
  return ageOf(timeOf(rule.last_error_at), now.getTime()) >= pause;
}

// ---------------------------------------------------------------------------
// The checks of one rule
// ---------------------------------------------------------------------------

type MessageKind = 'checks_failing' | 'checks_recovered';

/** What is remembered about a rule in `metadata.checks`. Times are ISO strings. */
export interface Checks {
  /** First failure in a row; absent when the last evaluation worked. */
  failingSince?: string;
  /** First success in a row after people were told that it fails. */
  okSince?: string;
  /** Minutes without a check, as [first, last] ranges, the last hour of them. */
  blind?: Array<[number, number]>;
  /** People were told that it fails, and not yet that it works again. */
  told?: boolean;
  /** Last message saying that it fails, and how many there were within a day of each other. */
  toldAt?: string;
  tells?: number;
  /** The on-call incident of the organization was opened for this rule, among others, and nobody closed it yet. */
  paged?: boolean;
  /**
   * A message offered to the queue, first at `at`. It stays until its outcome is known, whatever the rule does.
   * `lost`: the outcome of an earlier offer never came, so people may have it even if this one is refused.
   */
  sending?: { kind: MessageKind; at: string; refused?: boolean; lost?: boolean };
}

export function checksOf(rule: Pick<Rule, 'metadata'>): Checks {
  const checks = rule.metadata?.checks;
  return checks && typeof checks === 'object' ? (checks as Checks) : {};
}

export function withChecks(metadata: Rule['metadata'], checks: Checks): Record<string, unknown> | null {
  const { checks: _replaced, ...rest } = metadata && typeof metadata === 'object' ? metadata : {};
  const next = Object.keys(checks).length > 0 ? { ...rest, checks } : rest;
  return Object.keys(next).length > 0 ? next : null;
}

/** Epoch milliseconds of the first failure in a row, 0 when the last evaluation worked. */
export const failingSince = (rule: Pick<Rule, 'metadata'>): number => timeOf(checksOf(rule).failingSince);

/** Whether something about this rule may still have to be told, or closed. */
export function hasOpenChecks(rule: Pick<Rule, 'metadata'>): boolean {
  const checks = checksOf(rule);
  return Boolean(checks.failingSince || checks.told || checks.paged || checks.sending);
}

/** Whether a success has something to change on the rule. */
export function hasFailure(rule: Pick<Rule, 'metadata' | 'last_error_at'>): boolean {
  return rule.last_error_at !== null || checksOf(rule).failingSince !== undefined;
}

/** `ranges` and [from, to], merged, without what is older than the window. */
function addBlind(ranges: Array<[number, number]>, from: number, to: number, minute: number): Array<[number, number]> {
  const oldest = minute - BLIND_WINDOW_MINUTES;
  const merged: Array<[number, number]> = [];
  for (const [first, last] of [...ranges, [from, to] as [number, number]].sort((a, b) => a[0] - b[0])) {
    if (last < oldest || last < first) continue;
    const previous = merged[merged.length - 1];
    if (previous && first <= previous[1] + 1) previous[1] = Math.max(previous[1], last);
    else merged.push([Math.max(first, oldest), last]);
  }
  return merged;
}

/**
 * Minutes without a check in the window that ends before `minute`. While a rule fails, all
 * the time since its last attempt counts: in a pause, or waiting in line for its turn.
 */
function blindMinutes(rule: Pick<Rule, 'metadata' | 'last_error_at'>, minute: number): number {
  const checks = checksOf(rule);
  const since = checks.failingSince ? timeOf(rule.last_error_at) || timeOf(checks.failingSince) : 0;
  const ranges = since > 0 ? addBlind(checks.blind ?? [], minuteOf(since), minute - 1, minute) : (checks.blind ?? []);
  return ranges.reduce((sum, [first, last]) => {
    const from = Math.max(first, minute - BLIND_WINDOW_MINUTES);
    return sum + Math.max(0, Math.min(last, minute - 1) - from + 1);
  }, 0);
}

type Outcome = Pick<Rule, 'last_error' | 'last_error_at' | 'consecutive_timeouts' | 'metadata'>;

/** The columns of a rule after an attempt of `now` that failed. */
export function afterFailure(
  row: Pick<Rule, 'metadata' | 'last_error_at' | 'last_evaluated_at' | 'updated_at'>,
  now: Date,
  failure: { message: string; timeouts: number; longestPause?: number }
): Outcome {
  const { okSince: _worked, ...checks } = checksOf(row);
  const minute = minuteOf(now.getTime());
  // Nothing was checked before either: since the failure before, the last check, or since it was switched on.
  const checked = timeOf(row.last_evaluated_at);
  const before = timeOf(row.last_error_at) || (checked ? checked + MINUTE_MS : timeOf(row.updated_at));
  const from = Math.min(minute, minuteOf(before));
  const to = minute + pauseMinutes(failure.timeouts, failure.longestPause) - 1;
  checks.failingSince ??= now.toISOString();
  checks.blind = addBlind(checks.blind ?? [], from, to, minute);
  return {
    last_error: failure.message,
    last_error_at: now,
    consecutive_timeouts: failure.timeouts,
    metadata: withChecks(row.metadata, checks),
  };
}

/** The columns of a rule after an attempt of `now` that worked. */
export function afterSuccess(row: Pick<Rule, 'metadata'>, now: Date): Outcome & Pick<Rule, 'last_evaluated_at'> {
  const { failingSince: _failed, ...checks } = checksOf(row);
  if (checks.told) checks.okSince ??= now.toISOString();
  return {
    last_evaluated_at: now,
    last_error: null,
    last_error_at: null,
    consecutive_timeouts: 0,
    metadata: withChecks(row.metadata, checks),
  };
}

// ---------------------------------------------------------------------------
// Messages of one organization
// ---------------------------------------------------------------------------

export type ToldRule = Pick<
  Rule,
  'id' | 'organization_id' | 'project_id' | 'name' | 'alert_type' | 'state' | 'snoozed_until' | 'last_error' | 'last_error_at' | 'metadata'
>;

/** What to write: the new `checks` of some of the rules. */
export type ChecksWrites = Map<ToldRule, Checks>;

/** Which rules of one organization are due in a new message now. */
export function dueMessages<T extends Pick<Rule, 'metadata' | 'last_error' | 'last_error_at' | 'snoozed_until'>>(
  rules: T[],
  now: Date
): { failing: T[]; recovered: T[] } {
  const time = now.getTime();
  const age = (iso: string | undefined) => ageOf(timeOf(iso), time);
  const all = rules.map((rule) => ({ rule, checks: checksOf(rule) }));

  const failing = all.filter(
    ({ rule, checks }) =>
      checks.failingSince !== undefined &&
      !checks.told &&
      rule.last_error !== null &&
      timeOf(rule.snoozed_until) <= time &&
      blindMinutes(rule, minuteOf(time)) >= TELL_AFTER_MINUTES &&
      age(checks.toldAt) >= TELL_AGAIN_MS
  );
  const justTold = all.some(({ checks }) => age(checks.toldAt) < TELL_GAP_MS);

  const stableFor = (checks: Checks) =>
    age(checks.okSince) - STABLE_MS[Math.min(Math.max(checks.tells ?? 1, 1), STABLE_MS.length) - 1];
  const recovered = all.filter(({ checks }) => checks.told && checks.okSince !== undefined && stableFor(checks) >= 0);
  // One that only seems to work, for a check or two, is still one to wait for.
  const others = all.some((one) => one.checks.told && !recovered.includes(one));
  const waitedEnough = recovered.some(({ checks }) => stableFor(checks) >= RECOVERY_WAIT_MS);

  return {
    failing: justTold ? [] : failing.map(({ rule }) => rule),
    recovered: others && !waitedEnough ? [] : recovered.map(({ rule }) => rule),
  };
}

function message(
  kind: AlertChecksNotificationData['kind'],
  about: ToldRule[],
  now: Date,
  at: string,
  stillFailing: number
): AlertChecksNotificationData {
  // For people: the names in order.
  const rules = [...about].sort((a, b) => a.name.localeCompare(b.name, 'en') || (a.id < b.id ? -1 : 1));
  return {
    kind,
    rule_id: rules[0].id,
    rule_name: rules[0].name,
    organization_id: rules[0].organization_id,
    at,
    offered_at: now.toISOString(),
    still_failing: stillFailing,
    rules: rules.map((rule) => ({
      id: rule.id,
      name: rule.name,
      project_id: rule.project_id ?? null,
      alert_type: rule.alert_type,
      firing: rule.state === 'firing',
      since: checksOf(rule).failingSince ?? null,
      error: rule.last_error,
    })),
  };
}

/** Whether people may believe that the rule fails: they were told, or the message about it may have reached them. */
const isOpen = (checks: Checks) =>
  checks.told === true || (checks.sending?.kind === 'checks_failing' && !checks.sending.refused);

const isTrue = (checks: Checks, kind: MessageKind) => (kind === 'checks_failing') === (checks.failingSince !== undefined);

/** What is remembered once people have the message `kind` of `at`. The rule may have changed since. */
function afterMessage({ sending: _sent, ...checks }: Checks, kind: MessageKind, at: string, now: Date): Checks {
  if (kind === 'checks_recovered') {
    const { told: _told, okSince: _worked, ...rest } = checks;
    return rest;
  }
  const recent = ageOf(timeOf(checks.toldAt), timeOf(at)) < TELLS_FORGOTTEN_MS;
  return {
    ...checks,
    told: true,
    paged: true,
    toldAt: at,
    tells: (recent ? (checks.tells ?? 0) : 0) + 1,
    // It works again already: that is told too, once it has lasted.
    ...(checks.failingSince === undefined ? { okSince: checks.okSince ?? now.toISOString() } : {}),
  };
}

/**
 * The next message about the rules of one organization, null when there is none now, and what to
 * write before it is offered. `rules` are the enabled ones with something in `checks`.
 */
export function nextMessage(rules: ToldRule[], now: Date): { message: AlertChecksNotificationData | null; writes: ChecksWrites } {
  const writes: ChecksWrites = new Map();
  const checksNow = (rule: ToldRule) => writes.get(rule) ?? checksOf(rule);
  const openWithout = (about: ToldRule[]) => rules.filter((rule) => !about.includes(rule) && isOpen(checksNow(rule))).length;
  const offer = (kind: MessageKind, about: ToldRule[], at: string) => {
    for (const rule of about) {
      const earlier = checksOf(rule).sending;
      const lost = earlier !== undefined && !earlier.refused;
      writes.set(rule, { ...checksNow(rule), sending: { kind, at, ...(lost && { lost }) } });
    }
    const others = openWithout(about);
    return { message: message(kind, about, now, at, kind === 'checks_failing' ? others + about.length : others), writes };
  };

  // One that was offered before: refused, or its worker went away.
  const before = rules.filter((rule) => checksOf(rule).sending);
  if (before.length > 0) {
    const { kind, at } = checksOf(before[0]).sending!;
    if (before.some((rule) => ageOf(timeOf(checksOf(rule).sending!.at), now.getTime()) < OFFER_AGAIN_MS)) {
      return { message: null, writes };
    }
    const again: ToldRule[] = [];
    for (const rule of before) {
      const { sending, ...checks } = checksOf(rule);
      // "Works again" with an unknown outcome is offered also when the rule fails again: people may wait for it.
      const wanted = isTrue(checks, kind) || (kind === 'checks_recovered' && !sending!.refused);
      if (sending!.kind === kind && sending!.at === at && wanted) again.push(rule);
      // Refused: nobody has it, and it is no longer true. Not known: as if they had it.
      else writes.set(rule, sending!.refused ? checks : afterMessage(checks, sending!.kind, sending!.at, now));
    }
    if (again.length > 0) return offer(kind, again, at);
  }

  const settled = rules.map((rule) => (writes.has(rule) ? { ...rule, metadata: withChecks(rule.metadata, writes.get(rule)!) } : rule));
  const due = dueMessages(settled, now);
  const original = (some: ToldRule[]) => some.map((rule) => rules[settled.indexOf(rule)]);
  if (due.failing.length > 0) return offer('checks_failing', original(due.failing), now.toISOString());
  if (due.recovered.length > 0) return offer('checks_recovered', original(due.recovered), now.toISOString());

  const paged = rules.filter((rule) => checksNow(rule).paged);
  if (paged.length > 0 && openWithout([]) === 0) {
    return { message: message('checks_stopped', paged, now, now.toISOString(), 0), writes };
  }
  return { message: null, writes };
}

/** What to write once the queue took the message, or refused it. */
export function afterOffer(rules: ToldRule[], offered: AlertChecksNotificationData, taken: boolean, now: Date): ChecksWrites {
  const writes: ChecksWrites = new Map();
  const about = new Set(offered.rules.map((rule) => rule.id));
  // One offered again may be a duplicate to the queue, which then keeps the first: that one closed
  // nothing if another rule still failed at the time. A message of its own closes the incident then.
  const again = rules.some((rule) => about.has(rule.id) && checksOf(rule).sending?.lost);
  const closes = taken && !again && offered.kind !== 'checks_failing' && offered.still_failing === 0;
  for (const rule of rules) {
    let checks = checksOf(rule);
    const { sending } = checks;
    if (about.has(rule.id) && sending && sending.kind === offered.kind && sending.at === offered.at) {
      checks = taken ? afterMessage(checks, sending.kind, sending.at, now) : { ...checks, sending: { ...sending, refused: !sending.lost } };
    }
    if (closes && checks.paged) {
      const { paged: _closed, ...rest } = checks;
      checks = rest;
    }
    if (checks !== checksOf(rule)) writes.set(rule, checks);
  }
  return writes;
}

/** What to write when a message was dropped before anybody got it: rules that still fail are told again. */
export function afterDrop(rules: ToldRule[], dropped: AlertChecksNotificationData): ChecksWrites {
  const writes: ChecksWrites = new Map();
  if (dropped.kind !== 'checks_failing') return writes;
  const about = new Set(dropped.rules.map((rule) => rule.id));
  for (const rule of rules) {
    const { sending, ...kept } = checksOf(rule);
    if (!about.has(rule.id)) continue;
    // The pass that offered it may not have noted yet that the queue took it: then it will find nothing to note.
    const onItsWay = sending?.kind === 'checks_failing' && sending.at === dropped.at;
    const { told: _told, toldAt, okSince: _worked, ...checks } = kept;
    if (toldAt === dropped.at) writes.set(rule, { ...checks, ...(sending && !onItsWay ? { sending } : {}) });
    else if (onItsWay) writes.set(rule, kept);
  }
  return writes;
}

/** Whether nobody of these rules is still believed to fail. */
export const noneOpen = (rules: Array<Pick<Rule, 'metadata'>>): boolean => !rules.some((rule) => isOpen(checksOf(rule)));

/**
 * A rule is turned off or deleted. The incident it may have opened passes to another rule of the
 * organization, whose next pass closes it when nothing else keeps it open; `message` closes it at
 * once when there is no other. `others` are the other enabled rules.
 */
export function afterStop(
  stopped: Omit<ToldRule, 'snoozed_until' | 'last_error' | 'last_error_at'>,
  others: ToldRule[],
  now: Date
): { message: AlertChecksNotificationData | null; writes: ChecksWrites } {
  const checks = checksOf(stopped);
  const writes: ChecksWrites = new Map();
  if (!checks.paged && !isOpen(checks)) return { message: null, writes };
  if (others.length > 0) {
    writes.set(others[0], { ...checksOf(others[0]), paged: true });
    return { message: null, writes };
  }
  const gone = { ...stopped, snoozed_until: null, last_error: null, last_error_at: null };
  return { message: message('checks_stopped', [gone], now, now.toISOString(), 0), writes };
}
