import { sql, type Selectable } from 'kysely';
import { RegexNotSupportedError, asQueryTimeout } from '@logtide/reservoir';
import { db } from '../../database/connection.js';
import type { AlertRulesTable } from '../../database/types.js';
import type { AlertChecksNotificationData } from './types.js';

/**
 * Rules whose evaluation fails (a query that times out, is refused or cannot run).
 *
 * - The reason is on the rule (`last_error`, `last_error_at`) and goes away with the
 *   first evaluation that works. The state and `last_evaluated_at` are left alone: a
 *   firing rule neither resolves nor notifies again until it is really checked.
 * - A rule that times out is tried less often (`timeoutPauseMinutes`).
 * - People are told once when a rule has been failing for a while and once when it
 *   works again. What was told is kept in `alert_rules.metadata.checks`.
 *
 * Never one message per rule: an engine that is down fails every rule of an
 * organization, so the rules due at the same time share a message.
 */

type Rule = Selectable<AlertRulesTable>;

const MINUTE_MS = 60_000;
/** A rule fails this long before anybody is told. */
export const TELL_AFTER_MS = 15 * MINUTE_MS;
/** Between two messages about failing rules of one organization; the rules of the meantime share the next one. */
export const TELL_GAP_MS = 30 * MINUTE_MS;
/** Before the same rule is told as failing again, for one that fails on and off. */
export const TELL_AGAIN_MS = 6 * 60 * MINUTE_MS;
/** How long the first rules that work again wait for the others of the same message. */
export const RECOVERY_WAIT_MS = 15 * MINUTE_MS;

/** Longest wait between two attempts of a rule that keeps timing out. */
const MAX_TIMEOUT_PAUSE_MINUTES = 15;
const MAX_ERROR_LENGTH = 500;

/** Minutes until the next attempt after this many timeouts in a row: 1, 2, 4, 8, then 15. */
export function timeoutPauseMinutes(timeouts: number): number {
  return Math.min(MAX_TIMEOUT_PAUSE_MINUTES, 2 ** Math.max(0, Math.min(timeouts, 10) - 1));
}

export const minuteOf = (time: number) => Math.floor(time / MINUTE_MS);

const timeOf = (value: Date | string | null | undefined) => (value ? new Date(value).getTime() : 0);

/** Time of the last attempt, failed or not; 0 for a rule that was never tried. */
export function lastAttempt(rule: Pick<Rule, 'last_evaluated_at' | 'last_error_at'>): number {
  return Math.max(timeOf(rule.last_evaluated_at), timeOf(rule.last_error_at));
}

/** Whether the pause after the last failure is over. Whole minutes, so timer jitter skips no run. */
export function pauseIsOver(rule: Pick<Rule, 'last_error_at' | 'consecutive_timeouts'>, now: Date): boolean {
  if (!rule.last_error_at) return true;
  return minuteOf(timeOf(rule.last_error_at)) + timeoutPauseMinutes(rule.consecutive_timeouts) <= minuteOf(now.getTime());
}

export interface FailureTexts {
  timeout: string;
  other: string;
}

export const QUERY_FAILURE_TEXTS: FailureTexts = {
  timeout: 'The query took too long. Narrow its filters or its time window, or simplify the regex.',
  other: 'The query failed. The details are in the server log.',
};

function timeoutMessage(text: string, timeouts: number): string {
  const pause = timeoutPauseMinutes(timeouts);
  if (pause === 1) return text;
  return pause < MAX_TIMEOUT_PAUSE_MINUTES
    ? `${text} It is checked again in ${pause} minutes.`
    : `${text} It is checked every ${pause} minutes until it succeeds.`;
}

/** What is remembered about a rule in `metadata.checks`. Times are ISO strings. */
interface Checks {
  /** First failure in a row; absent when the last evaluation worked. */
  failingSince?: string;
  /** People were told that it fails, and not yet that it works again. */
  told?: boolean;
  /** Last message saying that it fails. */
  toldAt?: string;
  /** A told rule works again since. */
  recoveredAt?: string;
}

function checksOf(rule: Pick<Rule, 'metadata'>): Checks {
  const checks = rule.metadata?.checks;
  return checks && typeof checks === 'object' ? (checks as Checks) : {};
}

/** Whether something about this rule may still have to be told. */
export function hasOpenChecks(rule: Pick<Rule, 'metadata'>): boolean {
  const checks = checksOf(rule);
  return checks.failingSince !== undefined || checks.told === true;
}

/** Whether a success has something to clear on the rule. */
export function hasFailure(rule: Pick<Rule, 'metadata' | 'last_error_at'>): boolean {
  return rule.last_error_at !== null || checksOf(rule).failingSince !== undefined;
}

const STORED = sql`COALESCE(metadata->'checks', '{}'::jsonb)`;
/** `metadata` with `checks` replaced, the other keys as they are in the row. */
const withChecks = (checks: ReturnType<typeof sql>) =>
  sql<Record<string, unknown>>`(CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || jsonb_build_object('checks', ${checks})`;

/** `metadata` without `checks`, for a rule that is turned off. */
export const WITHOUT_CHECKS = sql<Record<string, unknown> | null>`CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata - 'checks' ELSE metadata END`;

/**
 * Records why a rule could not be evaluated, unless it changed since it was read.
 * Every member of the organization can read it, so an engine error is not copied: it
 * can carry SQL or a host name. A RangeError is our own validation text and a
 * RegexNotSupportedError is written for the user.
 */
export async function recordRuleFailure(rule: Rule, err: unknown, now: Date, texts: FailureTexts): Promise<void> {
  const timeouts = asQueryTimeout(err, 0) ? rule.consecutive_timeouts + 1 : 0;
  const message =
    timeouts > 0
      ? timeoutMessage(texts.timeout, timeouts)
      : err instanceof RangeError || err instanceof RegexNotSupportedError
        ? err.message.slice(0, MAX_ERROR_LENGTH)
        : texts.other;
  const since = now.toISOString();
  try {
    await db
      .updateTable('alert_rules')
      .set({
        last_error: message,
        last_error_at: now,
        consecutive_timeouts: timeouts,
        metadata: withChecks(
          sql`(${STORED} - 'recoveredAt') || jsonb_build_object('failingSince', COALESCE(${STORED}->>'failingSince', ${since}::text))`
        ),
      })
      .where('id', '=', rule.id)
      .where('organization_id', '=', rule.organization_id)
      .where('enabled', '=', true)
      .where(sql<Date>`date_trunc('milliseconds', updated_at)`, '=', new Date(rule.updated_at))
      .execute();
  } catch (writeErr) {
    console.error(`[Alerts] Failed to record the error of rule ${rule.id}:`, writeErr);
  }
}

/** A rule that had failed was evaluated: its error goes away. */
export async function recordRuleSuccess(rule: Rule, now: Date): Promise<void> {
  try {
    await db
      .updateTable('alert_rules')
      .set({
        last_evaluated_at: now,
        last_error: null,
        last_error_at: null,
        consecutive_timeouts: 0,
        metadata: withChecks(
          sql`(${STORED} - 'failingSince') || CASE WHEN ${STORED}->>'told' = 'true' THEN jsonb_build_object('recoveredAt', ${now.toISOString()}::text) ELSE '{}'::jsonb END`
        ),
      })
      .where('id', '=', rule.id)
      .where('organization_id', '=', rule.organization_id)
      .execute();
  } catch (writeErr) {
    console.error(`[Alerts] Failed to clear the error of rule ${rule.id}:`, writeErr);
  }
}

type ToldRule = Pick<
  Rule,
  'id' | 'organization_id' | 'project_id' | 'name' | 'alert_type' | 'state' | 'snoozed_until' | 'last_error' | 'metadata'
>;

/** Which rules of one organization are due in a message now. */
export function dueMessages<T extends Pick<Rule, 'metadata' | 'last_error' | 'snoozed_until'>>(
  rules: T[],
  now: Date
): { failing: T[]; recovered: T[] } {
  const time = now.getTime();
  const age = (iso: string | undefined) => (iso ? time - Date.parse(iso) : Infinity);
  const all = rules.map((rule) => ({ rule, checks: checksOf(rule) }));

  const failing = all.filter(
    ({ rule, checks }) =>
      checks.failingSince !== undefined &&
      !checks.told &&
      rule.last_error !== null &&
      timeOf(rule.snoozed_until) <= time &&
      age(checks.failingSince) >= TELL_AFTER_MS &&
      age(checks.toldAt) >= TELL_AGAIN_MS
  );
  const justTold = all.some(({ checks }) => age(checks.toldAt) < TELL_GAP_MS);

  const recovered = all.filter(({ checks }) => checks.told && checks.recoveredAt !== undefined);
  const stillFailing = all.some(({ checks }) => checks.told && checks.failingSince !== undefined);
  const waitedEnough = recovered.some(({ checks }) => age(checks.recoveredAt) >= RECOVERY_WAIT_MS);

  return {
    failing: justTold ? [] : failing.map(({ rule }) => rule),
    recovered: stillFailing && !waitedEnough ? [] : recovered.map(({ rule }) => rule),
  };
}

function message(
  kind: AlertChecksNotificationData['kind'],
  rules: ToldRule[],
  now: Date,
  stillFailing: number
): AlertChecksNotificationData {
  return {
    kind,
    rule_id: rules[0].id,
    rule_name: rules[0].name,
    organization_id: rules[0].organization_id,
    at: now.toISOString(),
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

const ids = (rules: Array<{ id: string }>) => rules.map((rule) => rule.id);

/**
 * The messages that are due about the rules of one organization. Each rule is claimed
 * with a conditional update first, so of two workers only one tells about it.
 */
export async function claimChecksMessages(organizationId: string, now: Date): Promise<AlertChecksNotificationData[]> {
  const rules = await db
    .selectFrom('alert_rules')
    .select(['id', 'organization_id', 'project_id', 'name', 'alert_type', 'state', 'snoozed_until', 'last_error', 'metadata'])
    .where('organization_id', '=', organizationId)
    .where('enabled', '=', true)
    .where(sql<boolean>`metadata->'checks' IS NOT NULL`)
    .orderBy('name')
    .orderBy('id')
    .execute();
  const due = dueMessages(rules, now);
  const messages: AlertChecksNotificationData[] = [];

  const claim = async (wanted: ToldRule[], checks: ReturnType<typeof sql>, still: ReturnType<typeof sql<boolean>>) => {
    if (wanted.length === 0) return [];
    const claimed = await db
      .updateTable('alert_rules')
      .set({ metadata: withChecks(checks) })
      .where('organization_id', '=', organizationId)
      .where('id', 'in', ids(wanted))
      .where('enabled', '=', true)
      .where(still)
      .returning('id')
      .execute();
    const won = new Set(ids(claimed));
    return wanted.filter((rule) => won.has(rule.id));
  };

  const failing = await claim(
    due.failing,
    sql`${STORED} || jsonb_build_object('told', true, 'toldAt', ${now.toISOString()}::text)`,
    sql<boolean>`${STORED}->>'failingSince' IS NOT NULL AND ${STORED}->>'told' IS DISTINCT FROM 'true'`
  );
  const recovered = await claim(
    due.recovered,
    sql`${STORED} - 'told' - 'recoveredAt'`,
    sql<boolean>`${STORED}->>'failingSince' IS NULL AND ${STORED}->>'told' = 'true'`
  );

  const open = rules.filter((rule) => checksOf(rule).told && checksOf(rule).failingSince !== undefined).length + failing.length;
  if (failing.length > 0) messages.push(message('checks_failing', failing, now, open));
  if (recovered.length > 0) messages.push(message('checks_recovered', recovered, now, open));
  return messages;
}

/**
 * A rule people were told about is turned off or deleted: nothing is left to recover.
 * Returns the message that closes what the failure opened (PagerDuty), or null.
 */
export async function checksStopped(
  rule: Omit<ToldRule, 'snoozed_until' | 'last_error'>,
  channelIds: string[],
  now: Date
): Promise<AlertChecksNotificationData | null> {
  if (!checksOf(rule).told) return null;
  const others = await db
    .selectFrom('alert_rules')
    .select('id')
    .where('organization_id', '=', rule.organization_id)
    .where('enabled', '=', true)
    .where('id', '!=', rule.id)
    .where(sql<boolean>`${STORED}->>'told' = 'true' AND ${STORED}->>'failingSince' IS NOT NULL`)
    .execute();
  const stopped = message('checks_stopped', [{ ...rule, snoozed_until: null, last_error: null }], now, others.length);
  stopped.rules[0].channel_ids = channelIds;
  return stopped;
}
