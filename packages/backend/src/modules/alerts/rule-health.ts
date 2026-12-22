import { sql, type Selectable, type Transaction, type Updateable } from 'kysely';
import { RegexNotSupportedError, asQueryTimeout } from '@logtide/reservoir';
import { db } from '../../database/connection.js';
import type { AlertRulesTable, Database } from '../../database/types.js';
import { untilHandedOver } from './query-limit.js';
import type { AlertChecksNotificationData } from './types.js';

/**
 * Rules whose evaluation fails (a query that times out, is refused or cannot run).
 *
 * - The reason is on the rule (`last_error`, `last_error_at`) and goes away with the
 *   first evaluation that works. The state and `last_evaluated_at` are left alone: a
 *   firing rule neither resolves nor notifies again until it is really checked.
 * - A rule that times out is tried less often (`timeoutPauseMinutes`).
 * - People are told once when a rule was not checked for 15 of the last 60 minutes, in a
 *   row or not, and once when it has worked again for a while (longer for a rule that
 *   already came back and failed again). What was told is in `alert_rules.metadata.checks`.
 * - A message counts as told once the queue has taken it (`settleChecksMessage`). One it
 *   refused is offered again every minute, for as long as it is true.
 *
 * Never one message per rule: an engine that is down fails every rule of an
 * organization, so the rules due at the same time share a message.
 */

type Rule = Selectable<AlertRulesTable>;

const MINUTE_MS = 60_000;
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
/** A message the queue has not taken is offered again after this long. */
const OFFER_AGAIN_MS = 50_000;

/** Longest wait between two attempts of a rule that keeps timing out. */
const MAX_TIMEOUT_PAUSE_MINUTES = 15;
const MAX_ERROR_LENGTH = 500;

/** `timeoutPauseMinutes`, never longer than `longest`. */
function pauseMinutes(timeouts: number, longest: number = MAX_TIMEOUT_PAUSE_MINUTES): number {
  return Math.min(longest, 2 ** Math.max(0, Math.min(timeouts, 10) - 1));
}

/** Minutes until the next attempt after this many timeouts in a row: 1, 2, 4, 8, then 15. */
export function timeoutPauseMinutes(timeouts: number): number {
  return pauseMinutes(timeouts);
}

export const minuteOf = (time: number) => Math.floor(time / MINUTE_MS);

const timeOf = (value: Date | string | null | undefined) => (value ? new Date(value).getTime() : 0);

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

export interface FailureTexts {
  timeout: string;
  other: string;
}

export const QUERY_FAILURE_TEXTS: FailureTexts = {
  timeout: 'The query took too long. Narrow its filters or its time window, or simplify the regex.',
  other: 'The query failed. The details are in the server log.',
};

function timeoutMessage(text: string, timeouts: number, longest: number = MAX_TIMEOUT_PAUSE_MINUTES): string {
  const pause = pauseMinutes(timeouts, longest);
  if (pause === 1) return text;
  return pause < longest
    ? `${text} It is checked again in ${pause} minutes.`
    : `${text} It is checked every ${pause} minutes until it succeeds.`;
}

type MessageKind = 'checks_failing' | 'checks_recovered';

/** What is remembered about a rule in `metadata.checks`. Times are ISO strings. */
interface Checks {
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
  /** A message offered to the queue, first at `at`. It stays until its outcome is known, whatever the rule does. */
  sending?: { kind: MessageKind; at: string; refused?: boolean };
}

function checksOf(rule: Pick<Rule, 'metadata'>): Checks {
  const checks = rule.metadata?.checks;
  return checks && typeof checks === 'object' ? (checks as Checks) : {};
}

function withChecks(metadata: Rule['metadata'], checks: Checks): Record<string, unknown> | null {
  const { checks: _replaced, ...rest } = metadata && typeof metadata === 'object' ? metadata : {};
  const next = Object.keys(checks).length > 0 ? { ...rest, checks } : rest;
  return Object.keys(next).length > 0 ? next : null;
}

/** Epoch milliseconds of the first failure in a row, 0 when the last evaluation worked. */
export const failingSince = (rule: Pick<Rule, 'metadata'>): number => timeOf(checksOf(rule).failingSince);

/** Whether something about this rule may still have to be told. */
export function hasOpenChecks(rule: Pick<Rule, 'metadata'>): boolean {
  const checks = checksOf(rule);
  return checks.failingSince !== undefined || checks.told === true || checks.sending !== undefined;
}

/** Whether a success has something to change on the rule. */
export function hasFailure(rule: Pick<Rule, 'metadata' | 'last_error_at'>): boolean {
  return rule.last_error_at !== null || checksOf(rule).failingSince !== undefined;
}

/** `metadata` without what the evaluation keeps there, for a rule that is turned off. */
export const WITHOUT_EVALUATION_STATE = sql<Record<string, unknown> | null>`CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata - 'checks' - 'sustained' ELSE metadata END`;

/** Checks in a row in which an anomaly was seen, in `metadata.sustained`: any worker can go on counting. */
export interface SustainedChecks {
  count: number;
  /** Epoch milliseconds. */
  lastCheck: number;
}

export function sustainedChecks(rule: Pick<Rule, 'metadata'>): SustainedChecks | null {
  const kept = rule.metadata?.sustained as SustainedChecks | null | undefined;
  return kept && typeof kept.count === 'number' && typeof kept.lastCheck === 'number' ? kept : null;
}

/** `metadata` without the count, for a rule whose definition changes. */
export const WITHOUT_SUSTAINED = sql<Record<string, unknown> | null>`CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata - 'sustained' ELSE metadata END`;

/** Keeps the count on the rule, or forgets it with null. */
export async function keepSustainedChecks(rule: Pick<Rule, 'id' | 'organization_id' | 'metadata'>, next: SustainedChecks | null): Promise<void> {
  if (!next && !sustainedChecks(rule)) return;
  const metadata = sql`CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END`;
  await db
    .updateTable('alert_rules')
    .set({
      metadata: next
        ? sql<Record<string, unknown>>`(${metadata}) || ${JSON.stringify({ sustained: next })}::jsonb`
        : sql<Record<string, unknown>>`(${metadata}) - 'sustained'`,
    })
    .where('id', '=', rule.id)
    .where('organization_id', '=', rule.organization_id)
    .execute();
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

/**
 * Changes a rule under its row lock, unless it was turned off or edited since it was read:
 * the outcome of the old definition says nothing about the new one.
 */
async function changeRule(
  rule: Pick<Rule, 'id' | 'organization_id' | 'updated_at'>,
  change: (row: Pick<Rule, 'metadata' | 'last_error_at'>) => Updateable<AlertRulesTable>
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('alert_rules')
      .select(['metadata', 'last_error_at', 'updated_at'])
      .where('id', '=', rule.id)
      .where('organization_id', '=', rule.organization_id)
      .where('enabled', '=', true)
      .forUpdate()
      .executeTakeFirst();
    if (!row || timeOf(row.updated_at) !== timeOf(rule.updated_at)) return;
    await trx
      .updateTable('alert_rules')
      .set(change(row))
      .where('id', '=', rule.id)
      .where('organization_id', '=', rule.organization_id)
      .execute();
  });
}

/**
 * Records why a rule could not be evaluated, unless it changed since it was read.
 * Every member of the organization can read it, so an engine error is not copied: it
 * can carry SQL or a host name. A RangeError is our own validation text and a
 * RegexNotSupportedError is written for the user.
 */
export async function recordRuleFailure(
  rule: Rule,
  err: unknown,
  now: Date,
  texts: FailureTexts,
  longestPause?: number
): Promise<void> {
  const timeouts = asQueryTimeout(err, 0) ? rule.consecutive_timeouts + 1 : 0;
  const message =
    timeouts > 0
      ? timeoutMessage(texts.timeout, timeouts, longestPause)
      : err instanceof RangeError || err instanceof RegexNotSupportedError
        ? err.message.slice(0, MAX_ERROR_LENGTH)
        : texts.other;
  try {
    await changeRule(rule, (row) => {
      const { okSince: _worked, ...checks } = checksOf(row);
      const minute = minuteOf(now.getTime());
      // Failing in a row: nothing was checked since the failure before either.
      const from = checks.failingSince && row.last_error_at ? Math.min(minute, minuteOf(timeOf(row.last_error_at))) : minute;
      checks.failingSince ??= now.toISOString();
      checks.blind = addBlind(checks.blind ?? [], from, minute + pauseMinutes(timeouts, longestPause) - 1, minute);
      return {
        last_error: message,
        last_error_at: now,
        consecutive_timeouts: timeouts,
        metadata: withChecks(row.metadata, checks),
      };
    });
  } catch (writeErr) {
    console.error(`[Alerts] Failed to record the error of rule ${rule.id}:`, writeErr);
  }
}

/** Leaves the last time a rule was not checked for on it. */
export async function recordGap(rule: Rule, gap: { from: string; to: string }): Promise<void> {
  try {
    await changeRule(rule, (row) => ({ metadata: { ...(row.metadata ?? {}), gap } }));
  } catch (writeErr) {
    console.error(`[Alerts] Failed to record a gap of rule ${rule.id}:`, writeErr);
  }
}

/** A rule that had failed was evaluated: its error goes away. */
export async function recordRuleSuccess(rule: Rule, now: Date): Promise<void> {
  try {
    await changeRule(rule, (row) => {
      const { failingSince: _failed, ...checks } = checksOf(row);
      if (checks.told) checks.okSince ??= now.toISOString();
      return {
        last_evaluated_at: now,
        last_error: null,
        last_error_at: null,
        consecutive_timeouts: 0,
        metadata: withChecks(row.metadata, checks),
      };
    });
  } catch (writeErr) {
    console.error(`[Alerts] Failed to clear the error of rule ${rule.id}:`, writeErr);
  }
}

type ToldRule = Pick<
  Rule,
  'id' | 'organization_id' | 'project_id' | 'name' | 'alert_type' | 'state' | 'snoozed_until' | 'last_error' | 'last_error_at' | 'metadata'
>;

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
      !checks.sending &&
      rule.last_error !== null &&
      timeOf(rule.snoozed_until) <= time &&
      blindMinutes(rule, minuteOf(time)) >= TELL_AFTER_MINUTES &&
      age(checks.toldAt) >= TELL_AGAIN_MS
  );
  const justTold = all.some(
    ({ checks }) => checks.sending?.kind === 'checks_failing' || age(checks.toldAt) < TELL_GAP_MS
  );

  const works = all.filter(({ checks }) => checks.told && checks.okSince !== undefined && !checks.sending);
  const stableFor = (checks: Checks) =>
    age(checks.okSince) - STABLE_MS[Math.min(Math.max(checks.tells ?? 1, 1), STABLE_MS.length) - 1];
  const recovered = works.filter(({ checks }) => stableFor(checks) >= 0);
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

const TOLD_COLUMNS = [
  'id', 'organization_id', 'project_id', 'name', 'alert_type', 'state', 'snoozed_until', 'last_error', 'last_error_at', 'metadata',
] as const;

/** Rows of an organization with something in `metadata.checks`, locked: of two workers one at a time. */
const lockedRules = (trx: Transaction<Database>, organizationId: string) =>
  trx
    .selectFrom('alert_rules')
    .select(TOLD_COLUMNS)
    .where('organization_id', '=', organizationId)
    .where('enabled', '=', true)
    .where(sql<boolean>`metadata->'checks' IS NOT NULL`)
    .orderBy('id')
    .forUpdate()
    .execute();

async function writeChecks(trx: Transaction<Database>, rule: ToldRule, checks: Checks): Promise<void> {
  await trx
    .updateTable('alert_rules')
    .set({ metadata: withChecks(rule.metadata, checks) })
    .where('id', '=', rule.id)
    .where('organization_id', '=', rule.organization_id)
    .execute();
}

/** What is remembered once people have the message `kind` of `at`. The rule may have changed since. */
function afterMessage({ sending: _sent, ...checks }: Checks, kind: MessageKind, at: string, now: Date): Checks {
  if (kind === 'checks_recovered') {
    const { told: _told, okSince: _worked, ...rest } = checks;
    return rest;
  }
  const recent = ageOf(timeOf(checks.toldAt), timeOf(at)) < TELLS_FORGOTTEN_MS;
  const works = checks.failingSince === undefined;
  return {
    ...checks,
    told: true,
    toldAt: at,
    tells: (recent ? (checks.tells ?? 0) : 0) + 1,
    // It works again already: that is told too, once it has lasted.
    ...(works ? { okSince: checks.okSince ?? now.toISOString() } : {}),
  };
}

/**
 * People were told, or are being told, that the rule fails, and nobody is telling them that it
 * works again. What its last check said does not matter: until then the incident is about it too.
 */
function isOpen(checks: Checks): boolean {
  if (checks.sending?.kind === 'checks_failing') return true;
  return checks.told === true && !(checks.sending?.kind === 'checks_recovered' && !checks.sending.refused);
}

const stillTrue = (checks: Checks, kind: MessageKind) => (kind === 'checks_failing') === (checks.failingSince !== undefined);

/** Messages handed over by this process whose outcome is not known yet. */
const inFlight = new Set<string>();
const messageKey = (organizationId: string, { kind, at }: { kind: string; at: string }) => `${organizationId} ${kind} ${at}`;

/**
 * The messages about the rules of one organization to offer to the queue now: the new
 * ones, and those it did not take before (the same rules and the same `at`, so that the
 * queue drops one it had taken after all).
 */
export async function claimChecksMessages(organizationId: string, now: Date): Promise<AlertChecksNotificationData[]> {
  return db.transaction().execute(async (trx) => {
    const rules = await lockedRules(trx, organizationId);
    const keep = async (rule: ToldRule, checks: Checks) => {
      await writeChecks(trx, rule, checks);
      rule.metadata = withChecks(rule.metadata, checks);
    };

    const offered = new Map<string, { kind: MessageKind; at: string; rules: ToldRule[] }>();
    for (const rule of rules) {
      const { sending, ...checks } = checksOf(rule);
      if (!sending || ageOf(timeOf(sending.at), now.getTime()) < OFFER_AGAIN_MS) continue;
      const key = messageKey(organizationId, sending);
      if (inFlight.has(key)) continue;
      if (!stillTrue(checks, sending.kind)) {
        // Refused: nobody has it, and it is no longer true. Not known (the worker went away): as if they had it.
        // A refused "works again" of a rule that fails again: another message may have closed the
        // incident meanwhile, so it is told from the start.
        const { told: _told, toldAt: _at, okSince: _worked, ...anew } = checks;
        const refused = sending.kind === 'checks_recovered' ? anew : checks;
        await keep(rule, sending.refused ? refused : afterMessage(checks, sending.kind, sending.at, now));
        continue;
      }
      if (sending.refused) await keep(rule, { ...checks, sending: { kind: sending.kind, at: sending.at } });
      const group = offered.get(key);
      if (group) group.rules.push(rule);
      else offered.set(key, { kind: sending.kind, at: sending.at, rules: [rule] });
    }

    const due = dueMessages(rules, now);
    const at = now.toISOString();
    for (const [kind, wanted] of [['checks_failing', due.failing], ['checks_recovered', due.recovered]] as const) {
      if (wanted.length === 0) continue;
      for (const rule of wanted) await keep(rule, { ...checksOf(rule), sending: { kind, at } });
      offered.set(messageKey(organizationId, { kind, at }), { kind, at, rules: wanted });
    }

    const stillFailing = rules.filter((rule) => isOpen(checksOf(rule))).length;
    return [...offered.values()].map((m) => message(m.kind, m.rules, now, m.at, stillFailing));
  });
}

/** The queue took the message or refused it. */
export async function settleChecksMessage(about: AlertChecksNotificationData, taken: boolean, now: Date): Promise<void> {
  const ids = new Set(about.rules.map((rule) => rule.id));
  await db.transaction().execute(async (trx) => {
    for (const rule of await lockedRules(trx, about.organization_id)) {
      const checks = checksOf(rule);
      const { sending } = checks;
      if (!ids.has(rule.id) || !sending || sending.kind !== about.kind || sending.at !== about.at) continue;
      await writeChecks(
        trx,
        rule,
        taken ? afterMessage(checks, sending.kind, sending.at, now) : { ...checks, sending: { ...sending, refused: true } }
      );
    }
  });
}

/** Longest wait for the queue; a message it takes later still counts, in the background. */
const HAND_OVER_WAIT_MS = 10_000;

/**
 * Offers the due messages of an organization to `offer`, which says whether the queue took
 * them, and returns those it took in time. `inPlace` bounds the database work of the caller;
 * the wait for the queue stays out of it.
 */
export async function tellAboutChecks(
  organizationId: string,
  clock: () => Date,
  offer: (message: AlertChecksNotificationData) => Promise<boolean>,
  inPlace: <T>(work: () => Promise<T>) => Promise<T> = (work) => work()
): Promise<AlertChecksNotificationData[]> {
  const taken: AlertChecksNotificationData[] = [];
  for (const next of await inPlace(() => claimChecksMessages(organizationId, clock()))) {
    const key = messageKey(organizationId, next);
    inFlight.add(key);
    const outcome = untilHandedOver(async () => {
      try {
        const accepted = await offer(next);
        await inPlace(() => settleChecksMessage(next, accepted, clock()));
        return accepted;
      } catch (err) {
        console.error(`[Alerts] Failed to settle a message about the rules of organization ${organizationId}:`, err);
        return false;
      } finally {
        inFlight.delete(key);
      }
    });
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), HAND_OVER_WAIT_MS);
    });
    if (await Promise.race([outcome, waited])) taken.push(next);
    clearTimeout(timer);
  }
  return taken;
}

/** Open rules of an organization (isOpen), without `exceptId`: what the on-call incident is still about. */
export async function countOpenChecks(organizationId: string, exceptId?: string): Promise<number> {
  let query = db
    .selectFrom('alert_rules')
    .select((eb) => eb.fn.countAll().as('count'))
    .where('organization_id', '=', organizationId)
    .where('enabled', '=', true)
    .where(
      sql<boolean>`(metadata->'checks'->'sending'->>'kind' = 'checks_failing' OR (
        metadata->'checks'->>'told' = 'true' AND NOT COALESCE(
          metadata->'checks'->'sending'->>'kind' = 'checks_recovered' AND metadata->'checks'->'sending'->>'refused' IS DISTINCT FROM 'true', false)))`
    );
  if (exceptId) query = query.where('id', '!=', exceptId);
  return Number((await query.executeTakeFirstOrThrow()).count);
}

/** A message was dropped before anybody got it: rules that still fail are told again. */
export async function forgetChecksMessage(dropped: AlertChecksNotificationData): Promise<void> {
  if (dropped.kind !== 'checks_failing') return;
  const ids = new Set(dropped.rules.map((rule) => rule.id));
  await db.transaction().execute(async (trx) => {
    for (const rule of await lockedRules(trx, dropped.organization_id)) {
      if (!ids.has(rule.id)) continue;
      const { sending, ...kept } = checksOf(rule);
      // The pass that offered it may not have noted yet that the queue took it: then it will find nothing to note.
      const onItsWay = sending?.kind === 'checks_failing' && sending.at === dropped.at;
      const { told: _told, toldAt, okSince: _worked, ...checks } = kept;
      if (toldAt === dropped.at) await writeChecks(trx, rule, { ...checks, ...(sending && !onItsWay ? { sending } : {}) });
      else if (onItsWay) await writeChecks(trx, rule, kept);
    }
  });
}

/**
 * A rule people were told about is turned off or deleted: nothing is left to recover.
 * Returns the message that closes what the failure opened (on-call services), or null.
 */
export async function checksStopped(
  rule: Omit<ToldRule, 'snoozed_until' | 'last_error' | 'last_error_at'>,
  now: Date
): Promise<AlertChecksNotificationData | null> {
  const { told, sending } = checksOf(rule);
  if (!told && sending?.kind !== 'checks_failing') return null;
  const others = await countOpenChecks(rule.organization_id, rule.id);
  return message('checks_stopped', [{ ...rule, snoozed_until: null, last_error: null, last_error_at: null }], now, now.toISOString(), others);
}
