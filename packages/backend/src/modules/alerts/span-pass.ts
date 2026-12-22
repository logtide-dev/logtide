import type { Selectable } from 'kysely';
import { METRIC_ALERT_WINDOW_MINUTES, type SpanAlertConfig } from '@logtide/shared';
import { config } from '../../config/index.js';
import { capabilities } from '../../capabilities/index.js';
import { db, pool } from '../../database/connection.js';
import type { AlertRulesTable } from '../../database/types.js';
import { hookAllowsEvaluation } from './evaluation-hook.js';
import { whileRuleEnabled } from './metric-evaluator.js';
import { dueWindows } from './minute-windows.js';
import { takeLock } from './process-lock.js';
import { evaluationsStopped, RULE_CONNECTIONS, StoppedError, untilHandedOver } from './query-limit.js';
import { hasFailure, hasOpenChecks, lastAttempt, minuteOf, pauseIsOver } from './checks-state.js';
import { recordRuleFailure, recordRuleSuccess, tellAboutChecks } from './rule-health.js';
import { evaluateSpanRule, isTrafficMeasure, lockLiveProject } from './span-evaluator.js';
import type { AlertChecksNotificationData, AlertEvaluationResult } from './types.js';

export { timeoutPauseMinutes } from './checks-state.js';

/**
 * The evaluation pass of span alert rules. Apart from the log and metric pass,
 * because one span query can take up to its time limit (30 s by default):
 *
 * - one pass at a time over all workers (advisory lock), and every window of a rule
 *   once (minute-windows.ts), so no breach is counted twice or skipped;
 * - a few rules at a time, bounded by the size of the database pool, shared
 *   fairly between the organizations, the longest since the last attempt first;
 * - a rule that keeps timing out is tried less often, and paused organizations
 *   are left alone;
 * - a failed query is recorded on the rule and leaves its state alone (rule-health.ts);
 * - notifications are handed over rule by rule, not at the end of the pass.
 */

export const SPAN_ALERT_ERROR_MESSAGE = 'The span query failed. The details are in the server log.';
export const SPAN_ALERT_TIMEOUT_MESSAGE = 'The span query took too long. Add filters or remove the group-by.';
const SPAN_FAILURE_TEXTS = { timeout: SPAN_ALERT_TIMEOUT_MESSAGE, other: SPAN_ALERT_ERROR_MESSAGE };
const PASS_LOCK = 'span-alert-pass';

type SpanRule = Selectable<AlertRulesTable>;

/**
 * When each organization was last seen paused. Ingestion refused its spans until then, so for one more
 * window "no span" is not "no traffic". Kept per process: after a restart inside that window, or with another
 * worker that never saw the pause, a `below` rule on count or throughput can still fire early.
 */
const lastSeenPaused = new Map<string, number>();

/** A `below` traffic rule whose window still reaches into the pause of its organization. */
function windowReachesPause(rule: SpanRule, now: number): boolean {
  const pausedAt = lastSeenPaused.get(rule.organization_id);
  if (pausedAt === undefined) return false;
  const config = rule.span_config as SpanAlertConfig | null;
  if (!config || config.condition !== 'below' || !isTrafficMeasure(config.measure)) return false;
  // The window ends one minute in the past, on a whole minute.
  return minuteOf(now) <= minuteOf(pausedAt) + METRIC_ALERT_WINDOW_MINUTES[config.window] + 1;
}
export type DeliverAlertResults = (results: AlertEvaluationResult[]) => Promise<void>;

/**
 * A pass starts no rule later than this, so that it ends about when the next
 * one is due. Rules left over have the oldest attempt and come first there.
 */
const PASS_START_LIMIT_MS = 50_000;
/** The same for rules that timed out last time: one takes up to 30 s to fail again. */
const SLOW_RULE_START_LIMIT_MS = 25_000;

/** How long the hand over of one rule may keep the rule and the project locked. */
const DELIVER_TIMEOUT_MS = 10_000;

/**
 * `fn` over `items`, at most `limit` at a time, results in item order. A free
 * slot goes to the group with the fewest running items, then the fewest started
 * ones, then to the first item: no group holds every slot while another one
 * waits. Items `mayStart` refuses when their turn comes are left out. After an
 * error no further item starts; it rejects with the first one once the running
 * ones settled.
 */
export async function runFairly<T, R>(
  items: T[],
  options: { limit: number; groupOf: (item: T) => string; mayStart?: (item: T) => boolean },
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const { limit, groupOf, mayStart = () => true } = options;
  const groups = new Map<string, { waiting: number[]; running: number; started: number }>();
  items.forEach((item, index) => {
    const key = groupOf(item);
    const group = groups.get(key);
    if (group) group.waiting.push(index);
    else groups.set(key, { waiting: [index], running: 0, started: 0 });
  });
  const results = new Map<number, R>();
  const errors: unknown[] = [];

  const take = () => {
    let best: { waiting: number[]; running: number; started: number } | null = null;
    for (const [key, group] of groups) {
      while (group.waiting.length > 0 && !mayStart(items[group.waiting[0]])) group.waiting.shift();
      if (group.waiting.length === 0) {
        groups.delete(key);
        continue;
      }
      const order = best
        ? group.running - best.running || group.started - best.started || group.waiting[0] - best.waiting[0]
        : -1;
      if (order < 0) best = group;
    }
    if (!best) return null;
    best.running++;
    best.started++;
    return { group: best, index: best.waiting.shift()! };
  };

  const lane = async () => {
    while (errors.length === 0) {
      const next = take();
      if (!next) return;
      try {
        results.set(next.index, await fn(items[next.index]));
      } catch (err) {
        errors.push(err);
      } finally {
        next.group.running--;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (errors.length > 0) throw errors[0];
  return [...results].sort((a, b) => a[0] - b[0]).map(([, result]) => result);
}

/** Whether a rule may still start in a pass that has been running for `elapsedMs`. */
export function mayStartInPass(rule: Pick<SpanRule, 'consecutive_timeouts'>, elapsedMs: number): boolean {
  return elapsedMs < (rule.consecutive_timeouts > 0 ? SLOW_RULE_START_LIMIT_MS : PASS_START_LIMIT_MS);
}

/** Has windows left to evaluate (minute-windows.ts) and is not in the pause after a timeout. */
function isDue(rule: SpanRule, now: Date): boolean {
  return pauseIsOver(rule, now) && dueWindows(rule, now).length > 0;
}

/**
 * Organizations that are paused (`organization.active` off). Ingestion refuses
 * their spans, so no traffic there says nothing about their services. A failed
 * lookup means active.
 */
async function pausedOrganizations(organizationIds: Iterable<string>): Promise<Set<string>> {
  const paused = new Set<string>();
  await Promise.all(
    [...new Set(organizationIds)].map(async (id) => {
      try {
        if (!(await capabilities.has(id, 'organization.active'))) paused.add(id);
      } catch (err) {
        console.error(`[Alerts] Active lookup failed for organization ${id}:`, err);
      }
    })
  );
  return paused;
}

/**
 * Rules evaluated at once. One holds up to RULE_CONNECTIONS connections and the pass one more:
 * together at most 7 of a pool of 20. With the 10 of the log pass (logAlertConcurrency), which
 * goes on at the same time, 3 are always left for the other jobs of the worker.
 */
export function spanAlertConcurrency(setting: number, poolSize: number): number {
  return Math.max(1, Math.min(setting, Math.floor((poolSize * 0.35 - 1) / RULE_CONNECTIONS)));
}

/**
 * Runs `fn` while holding the pass lock, or returns null when another worker
 * holds it.
 */
async function withPassLock<T>(fn: () => Promise<T>): Promise<T | null> {
  const lock = await takeLock(PASS_LOCK);
  if (!lock) return null;
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}

/**
 * `deliver`, waited for at most `timeoutMs`. With the queue down the client keeps
 * the jobs and sends them when it is back, without a time limit of its own.
 * Returns whether the queue answered in time; rejects when it refused.
 */
export async function deliverInTime(
  rule: Pick<SpanRule, 'id'>,
  results: AlertEvaluationResult[],
  deliver: DeliverAlertResults,
  timeoutMs: number = DELIVER_TIMEOUT_MS
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    const handedOver = deliver(results);
    if ((await Promise.race([handedOver, timeout])) === 'timeout') {
      console.error(`[Alerts] The queue did not take the notifications of rule ${rule.id} in ${timeoutMs} ms`);
      handedOver.catch((err) => console.error(`[Alerts] Late hand over failed for rule ${rule.id}:`, err));
      return false;
    }
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/** Hands a message about failing rules over and says whether the queue took it, however long that takes. */
export async function offerMessage(
  message: AlertChecksNotificationData,
  deliver: DeliverAlertResults | undefined
): Promise<boolean> {
  if (!deliver) return true;
  try {
    await deliver([message]);
    return true;
  } catch (err) {
    console.error('[Alerts] The queue refused a message about rules that cannot be checked, trying again in a minute:', err);
    return false;
  }
}

/**
 * Hands the results of one rule to `deliver` under a share lock of the rule.
 * A disable or delete waits for it, so its resolves are queued after these. When
 * it already committed (or the project is gone) the triggers are dropped: the
 * resolves it queued must be the last word. Resolves always go out. The locks
 * are held for a bounded time, also when the queue does not answer.
 */
export async function deliverSpanResults(
  rule: SpanRule,
  results: AlertEvaluationResult[],
  deliver: DeliverAlertResults,
  timeoutMs: number = DELIVER_TIMEOUT_MS
): Promise<void> {
  if (results.length === 0) return;
  let delivered = false;
  try {
    await whileRuleEnabled(rule, async (trx) => {
      if (!(await lockLiveProject(trx, rule))) return;
      delivered = true;
      await deliverInTime(rule, results, deliver, timeoutMs);
    });
  } catch (err) {
    console.error(`[Alerts] Delivery check failed for rule ${rule.id}:`, err);
    // The transitions are committed: no lock is no reason to lose them. Job
    // keys make a repeated hand over harmless.
    delivered = true;
    await deliverInTime(rule, results, deliver, timeoutMs);
  }
  if (delivered) return;
  const resolved = results.filter((r) => r.kind === 'resolved');
  if (resolved.length > 0) await deliverInTime(rule, resolved, deliver, timeoutMs);
}

/**
 * Evaluate the enabled span rules that are due and return the notifications.
 * With `deliver` they are also handed over as soon as each rule was evaluated.
 * Every rule is evaluated at the time it starts; `now` fixes the clock (tests).
 */
export async function runSpanAlertPass(options: {
  now?: Date;
  deliver?: DeliverAlertResults;
}): Promise<AlertEvaluationResult[]> {
  const { deliver } = options;
  const startedAt = Date.now();
  const clock = () => options.now ?? new Date();

  const results = await withPassLock(async () => {
    const enabled = await db
      .selectFrom('alert_rules')
      .selectAll()
      .where('enabled', '=', true)
      // tenant-scope-ok: system pass over every organization, each rule is evaluated in its own
      .where('alert_type', '=', 'span')
      .orderBy('id')
      .execute();
    const due = enabled.filter((rule) => isDue(rule, clock()));
    const paused = await pausedOrganizations(due.map((rule) => rule.organization_id));
    const passTime = clock().getTime();
    for (const id of paused) lastSeenPaused.set(id, passTime);
    const rules = due
      .filter((rule) => !paused.has(rule.organization_id) && !windowReachesPause(rule, passTime))
      .sort((a, b) => lastAttempt(a) - lastAttempt(b));

    // Organizations with something to say about failing rules.
    const toTell = new Set(rules.filter(hasOpenChecks).map((rule) => rule.organization_id));

    const evaluate = (rule: SpanRule) => untilHandedOver(async (): Promise<AlertEvaluationResult[]> => {
      if (!(await hookAllowsEvaluation(rule))) return [];
      const now = clock();
      const results: AlertEvaluationResult[] = [];
      let current: SpanRule | undefined;
      try {
        for (const time of dueWindows(rule, now)) {
          // Each window goes on from what the one before wrote.
          current = await db
            .selectFrom('alert_rules')
            .selectAll()
            .where('id', '=', rule.id)
            .where('organization_id', '=', rule.organization_id)
            .where('enabled', '=', true)
            .executeTakeFirst();
          if (!current) break;
          if (windowReachesPause(current, time.getTime())) continue;
          const found = await evaluateSpanRule(current, time);
          if (hasFailure(current)) await recordRuleSuccess(current, time);
          results.push(...found);
          if (!deliver) continue;
          await deliverSpanResults(current, found, deliver).catch((err) =>
            console.error(`[Alerts] Failed to hand over the notifications of rule ${rule.id}:`, err)
          );
        }
      } catch (err) {
        if (err instanceof StoppedError) return results;
        console.error(`[Alerts] Span rule ${rule.id} skipped, evaluation failed:`, err);
        await recordRuleFailure(current ?? rule, err, now, SPAN_FAILURE_TEXTS);
        toTell.add(rule.organization_id);
      }
      return results;
    });
    const evaluated = await runFairly(
      rules,
      {
        limit: spanAlertConcurrency(config.SPAN_ALERT_CONCURRENCY, pool.options.max ?? 10),
        groupOf: (rule) => rule.organization_id,
        mayStart: (rule) => !evaluationsStopped() && mayStartInPass(rule, Date.now() - startedAt),
      },
      evaluate
    );
    for (const organizationId of toTell) {
      try {
        evaluated.push(await tellAboutChecks(organizationId, clock, (message) => offerMessage(message, deliver)));
      } catch (err) {
        console.error(`[Alerts] Failed to tell about the failing rules of organization ${organizationId}:`, err);
      }
    }
    return evaluated;
  });
  return (results ?? []).flat();
}
