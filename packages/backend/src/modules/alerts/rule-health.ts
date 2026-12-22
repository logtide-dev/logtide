import { sql, type Selectable, type Transaction, type Updateable } from 'kysely';
import { RegexNotSupportedError, asQueryTimeout } from '@logtide/reservoir';
import { db } from '../../database/connection.js';
import type { AlertRulesTable, Database } from '../../database/types.js';
import {
  afterDrop,
  afterFailure,
  afterOffer,
  afterStop,
  afterSuccess,
  MAX_TIMEOUT_PAUSE_MINUTES,
  nextMessage,
  noneOpen,
  pauseMinutes,
  withChecks,
  type ChecksWrites,
  type ToldRule,
} from './checks-state.js';
import { untilHandedOver } from './query-limit.js';
import type { AlertChecksNotificationData } from './types.js';

/**
 * Rules whose evaluation fails (a query that times out, is refused or cannot run).
 *
 * The reason is on the rule (`last_error`, `last_error_at`) and goes away with the first
 * evaluation that works. The state and `last_evaluated_at` are left alone: a firing rule neither
 * resolves nor notifies again until it is really checked. What follows from it, and what people
 * are told, is in checks-state.ts; here it is read and written, each time under a row lock.
 */

type Rule = Selectable<AlertRulesTable>;

const MAX_ERROR_LENGTH = 500;

export interface FailureTexts {
  timeout: string;
  other: string;
}

export const QUERY_FAILURE_TEXTS: FailureTexts = {
  timeout: 'The query took too long. Narrow its filters or its time window, or simplify the regex.',
  other: 'The query failed. The details are in the server log.',
};

export const NOT_REACHED_TEXT = 'It has not been its turn for a while: other queries took too long.';

function timeoutMessage(text: string, timeouts: number, longest: number = MAX_TIMEOUT_PAUSE_MINUTES): string {
  const pause = pauseMinutes(timeouts, longest);
  if (pause === 1) return text;
  return pause < longest
    ? `${text} It is checked again in ${pause} minutes.`
    : `${text} It is checked every ${pause} minutes until it succeeds.`;
}

/**
 * What a failed attempt says to every member of the organization. An engine error is not
 * copied: it can carry SQL or a host name. A RangeError is our own validation text and a
 * RegexNotSupportedError is written for the user.
 */
export function failureOf(rule: Pick<Rule, 'consecutive_timeouts'>, err: unknown, texts: FailureTexts, longestPause?: number) {
  const timeouts = asQueryTimeout(err, 0) ? rule.consecutive_timeouts + 1 : 0;
  const message =
    timeouts > 0
      ? timeoutMessage(texts.timeout, timeouts, longestPause)
      : err instanceof RangeError || err instanceof RegexNotSupportedError
        ? err.message.slice(0, MAX_ERROR_LENGTH)
        : texts.other;
  return { message, timeouts, longestPause };
}

/** `metadata` without what the evaluation keeps there, for a rule that is turned off. The round it was tried in stays. */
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

/**
 * Changes a rule under its row lock, unless it was turned off or edited since it was read:
 * the outcome of the old definition says nothing about the new one. A failure is logged.
 */
async function changeRule(
  rule: Pick<Rule, 'id' | 'organization_id' | 'updated_at'>,
  change: (row: Pick<Rule, 'metadata' | 'last_error_at' | 'last_evaluated_at' | 'updated_at'>) => Updateable<AlertRulesTable>
): Promise<void> {
  try {
    await db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('alert_rules')
        .select(['metadata', 'last_error_at', 'last_evaluated_at', 'updated_at'])
        .where('id', '=', rule.id)
        .where('organization_id', '=', rule.organization_id)
        .where('enabled', '=', true)
        .forUpdate()
        .executeTakeFirst();
      if (!row || new Date(row.updated_at).getTime() !== new Date(rule.updated_at).getTime()) return;
      await trx
        .updateTable('alert_rules')
        .set(change(row))
        .where('id', '=', rule.id)
        .where('organization_id', '=', rule.organization_id)
        .execute();
    });
  } catch (err) {
    console.error(`[Alerts] Failed to record the outcome of rule ${rule.id}:`, err);
  }
}

/** Records why a rule could not be evaluated, unless it changed since it was read. */
export function recordRuleFailure(rule: Rule, err: unknown, now: Date, texts: FailureTexts, longestPause?: number): Promise<void> {
  return changeRule(rule, (row) => afterFailure(row, now, failureOf(rule, err, texts, longestPause)));
}

/** A rule that had failed was evaluated: its error goes away. */
export function recordRuleSuccess(rule: Rule, now: Date): Promise<void> {
  return changeRule(rule, (row) => afterSuccess(row, now));
}

/** Leaves the last time a rule was not checked for on it. */
export function recordGap(rule: Rule, gap: { from: string; to: string }): Promise<void> {
  return changeRule(rule, (row) => ({ metadata: { ...(row.metadata ?? {}), gap } }));
}

/**
 * Changes the `checks` of the rules of an organization under their row locks: of two workers one
 * at a time. `change` gets the enabled rules that have some.
 */
export type ChangeChecks = <T>(organizationId: string, change: (rules: ToldRule[]) => { result: T; writes: ChecksWrites }) => Promise<T>;

const TOLD_COLUMNS = [
  'id', 'organization_id', 'project_id', 'name', 'alert_type', 'state', 'snoozed_until', 'last_error', 'last_error_at', 'metadata',
] as const;

const withSomeChecks = sql<boolean>`metadata->'checks' IS NOT NULL`;

const enabledRules = (trx: Transaction<Database>, organizationId: string) =>
  trx
    .selectFrom('alert_rules')
    .select(TOLD_COLUMNS)
    .where('organization_id', '=', organizationId)
    .where('enabled', '=', true)
    .orderBy('id')
    .forUpdate();

async function writeChecks(trx: Transaction<Database>, writes: ChecksWrites): Promise<void> {
  for (const [rule, checks] of writes) {
    await trx
      .updateTable('alert_rules')
      .set({ metadata: withChecks(rule.metadata, checks) })
      .where('id', '=', rule.id)
      .where('organization_id', '=', rule.organization_id)
      .execute();
  }
}

export const changeChecks: ChangeChecks = (organizationId, change) =>
  db.transaction().execute(async (trx) => {
    const { result, writes } = change(await enabledRules(trx, organizationId).where(withSomeChecks).execute());
    await writeChecks(trx, writes);
    return result;
  });

/** Longest wait for the queue; a message it takes later still counts, in the background. */
const HAND_OVER_WAIT_MS = 10_000;

/** Organizations with a message handed over by this process whose outcome is not known yet. */
const onTheWay = new WeakMap<ChangeChecks, Set<string>>();

/**
 * Offers the due messages of an organization to `offer`, one after the other, and returns those
 * the queue took in time. `offer` says whether it did. `inPlace` bounds the database work; the
 * wait for the queue stays out of it.
 */
export async function tellAboutChecks(
  organizationId: string,
  clock: () => Date,
  offer: (message: AlertChecksNotificationData) => Promise<boolean>,
  inPlace: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
  change: ChangeChecks = changeChecks
): Promise<AlertChecksNotificationData[]> {
  const mine = onTheWay.get(change) ?? new Set<string>();
  onTheWay.set(change, mine);
  const taken: AlertChecksNotificationData[] = [];
  while (!mine.has(organizationId)) {
    mine.add(organizationId);
    const outcome = untilHandedOver(async () => {
      try {
        const next = await inPlace(() =>
          change(organizationId, (rules) => {
            const { message, writes } = nextMessage(rules, clock());
            return { result: message, writes };
          })
        );
        if (!next) return null;
        const accepted = await offer(next);
        await inPlace(() =>
          change(organizationId, (rules) => ({ result: undefined, writes: afterOffer(rules, next, accepted, clock()) }))
        );
        return accepted ? next : null;
      } catch (err) {
        console.error(`[Alerts] Failed to tell about the rules of organization ${organizationId}:`, err);
        return null;
      } finally {
        mine.delete(organizationId);
      }
    });
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), HAND_OVER_WAIT_MS);
    });
    const told = await Promise.race([outcome, waited]);
    clearTimeout(timer);
    if (!told) break;
    taken.push(told);
  }
  return taken;
}

/** A message was dropped before anybody got it: rules that still fail are told again. */
export async function forgetChecksMessage(dropped: AlertChecksNotificationData): Promise<void> {
  await changeChecks(dropped.organization_id, (rules) => ({ result: undefined, writes: afterDrop(rules, dropped) }));
}

/** Whether people believe of no rule of the organization that it fails: then no incident may stay open. */
export function nobodyWaits(organizationId: string): Promise<boolean> {
  return changeChecks(organizationId, (rules) => ({ result: noneOpen(rules), writes: new Map() }));
}

/** A rule was turned off or deleted; returns the message that closes its incident when no other rule can (afterStop). */
export function checksStopped(
  rule: Omit<ToldRule, 'snoozed_until' | 'last_error' | 'last_error_at'>,
  now: Date
): Promise<AlertChecksNotificationData | null> {
  return db.transaction().execute(async (trx) => {
    const others = await enabledRules(trx, rule.organization_id).where('id', '!=', rule.id).limit(1).execute();
    const { message, writes } = afterStop(rule, others, now);
    await writeChecks(trx, writes);
    return message;
  });
}
