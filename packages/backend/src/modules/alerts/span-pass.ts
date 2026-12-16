import { sql, type Selectable } from 'kysely';
import { QueryTimeoutError } from '@logtide/reservoir';
import { config } from '../../config/index.js';
import { db, pool } from '../../database/connection.js';
import type { AlertRulesTable } from '../../database/types.js';
import { hookAllowsEvaluation } from './evaluation-hook.js';
import { whileRuleEnabled } from './metric-evaluator.js';
import { evaluateSpanRule, lockLiveProject } from './span-evaluator.js';
import type { AlertEvaluationResult } from './types.js';

/**
 * The evaluation pass of span alert rules. Apart from the log and metric pass,
 * because one span query can take up to its time limit (30 s by default):
 *
 * - one pass at a time over all workers (advisory lock), and one evaluation per
 *   rule and minute, so several workers never count a breach twice;
 * - a few rules at a time, bounded by the size of the database pool;
 * - a failed query is recorded on the rule and leaves its state alone;
 * - notifications are handed over rule by rule, not at the end of the pass.
 */

export const SPAN_ALERT_ERROR_MESSAGE = 'The span query failed. The details are in the server log.';
export const SPAN_ALERT_TIMEOUT_MESSAGE = 'The span query took too long. Add filters or remove the group-by.';
const MAX_ERROR_LENGTH = 500;
const PASS_LOCK = 'span-alert-pass';
const MINUTE_MS = 60_000;

type SpanRule = Selectable<AlertRulesTable>;
export type DeliverAlertResults = (results: AlertEvaluationResult[]) => Promise<void>;

/**
 * `fn` over `items`, at most `limit` at a time, results in item order. After
 * an error no further item starts; it rejects with the first one once the
 * running ones settled.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const errors: unknown[] = [];
  let next = 0;
  const lane = async () => {
    while (next < items.length && errors.length === 0) {
      const index = next++;
      try {
        results[index] = await fn(items[index]);
      } catch (err) {
        errors.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (errors.length > 0) throw errors[0];
  return results;
}

/**
 * Rules evaluated at once. One evaluation holds up to two connections and the
 * pass one more, so the setting is cut to a quarter of the pool: at most about
 * half of it is ever in use here.
 */
export function spanAlertConcurrency(setting: number, poolSize: number): number {
  return Math.max(1, Math.min(setting, Math.floor(poolSize / 4)));
}

/**
 * Runs `fn` while holding the pass lock, or returns null when another worker
 * holds it. The lock belongs to a transaction on a connection of its own: it
 * goes away with the process or the connection.
 */
async function withPassLock<T>(fn: () => Promise<T>): Promise<T | null> {
  const client = await pool.connect();
  let broken: Error | undefined;
  // A checked out client reports a lost connection here; without a listener it would end the process.
  const onError = (err: Error) => {
    broken = err;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    const lock = await client.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', [PASS_LOCK]);
    if (!lock.rows[0].acquired) return null;
    return await fn();
  } finally {
    await client.query('ROLLBACK').catch((err: Error) => {
      broken = err;
    });
    client.off('error', onError);
    client.release(broken);
  }
}

/**
 * Hands the results of one rule to `deliver` under a share lock of the rule.
 * A disable or delete waits for it, so its resolves are queued after these. When
 * it already committed (or the project is gone) the triggers are dropped: the
 * resolves it queued must be the last word. Resolves always go out.
 */
export async function deliverSpanResults(
  rule: SpanRule,
  results: AlertEvaluationResult[],
  deliver: DeliverAlertResults
): Promise<void> {
  if (results.length === 0) return;
  let delivered = false;
  try {
    await whileRuleEnabled(rule, async (trx) => {
      if (!(await lockLiveProject(trx, rule))) return;
      delivered = true;
      await deliver(results);
    });
  } catch (err) {
    console.error(`[Alerts] Delivery check failed for rule ${rule.id}:`, err);
    // The transitions are committed: no lock is no reason to lose them. Job
    // keys make a repeated hand over harmless.
    delivered = true;
    await deliver(results);
  }
  if (delivered) return;
  const resolved = results.filter((r) => r.kind === 'resolved');
  if (resolved.length > 0) await deliver(resolved);
}

/**
 * Records why a rule could not be evaluated, unless it changed since it was read.
 * Every member of the organization can read it, so an engine error is not copied: it
 * can carry SQL or a host name. A RangeError is our own validation text.
 */
async function recordFailure(rule: SpanRule, err: unknown, now: Date): Promise<void> {
  const message =
    err instanceof QueryTimeoutError
      ? SPAN_ALERT_TIMEOUT_MESSAGE
      : err instanceof RangeError
        ? err.message.slice(0, MAX_ERROR_LENGTH)
        : SPAN_ALERT_ERROR_MESSAGE;
  try {
    await db
      .updateTable('alert_rules')
      .set({ last_error: message, last_error_at: now })
      .where('id', '=', rule.id)
      .where('organization_id', '=', rule.organization_id)
      .where('enabled', '=', true)
      .where(sql<Date>`date_trunc('milliseconds', updated_at)`, '=', new Date(rule.updated_at))
      .execute();
  } catch (writeErr) {
    console.error(`[Alerts] Failed to record the error of rule ${rule.id}:`, writeErr);
  }
}

/**
 * Evaluate every enabled span rule once and return the notifications. With
 * `deliver` they are also handed over as soon as each rule was evaluated.
 */
export async function runSpanAlertPass(options: {
  now: Date;
  deliver?: DeliverAlertResults;
}): Promise<AlertEvaluationResult[]> {
  const { now, deliver } = options;
  const minute = new Date(Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS);

  const results = await withPassLock(async () => {
    const rules = await db
      .selectFrom('alert_rules')
      .selectAll()
      .where('enabled', '=', true)
      // tenant-scope-ok: system pass over every organization, each rule is evaluated in its own
      .where('alert_type', '=', 'span')
      // Already evaluated for this minute, by another worker or an earlier pass.
      .where((eb) => eb.or([eb('last_evaluated_at', 'is', null), eb('last_evaluated_at', '<', minute)]))
      .orderBy(sql`last_evaluated_at asc nulls first`)
      .orderBy('id')
      .execute();

    const limit = spanAlertConcurrency(config.SPAN_ALERT_CONCURRENCY, pool.options.max ?? 10);
    return mapWithConcurrency(rules, limit, async (rule): Promise<AlertEvaluationResult[]> => {
      if (!(await hookAllowsEvaluation(rule))) return [];
      let evaluated: AlertEvaluationResult[];
      try {
        evaluated = await evaluateSpanRule(rule, now);
      } catch (err) {
        console.error(`[Alerts] Span rule ${rule.id} skipped, evaluation failed:`, err);
        await recordFailure(rule, err, now);
        return [];
      }
      if (deliver) {
        try {
          await deliverSpanResults(rule, evaluated, deliver);
        } catch (err) {
          console.error(`[Alerts] Failed to hand over the notifications of rule ${rule.id}:`, err);
        }
      }
      return evaluated;
    });
  });
  return (results ?? []).flat();
}
