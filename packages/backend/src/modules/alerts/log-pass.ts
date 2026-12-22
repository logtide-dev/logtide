import type { Selectable } from 'kysely';
import { asQueryTimeout } from '@logtide/reservoir';
import { config } from '../../config/index.js';
import { db, pool } from '../../database/connection.js';
import type { AlertRulesTable } from '../../database/types.js';
import { Slots } from '../../utils/slots.js';
import { hookAllowsEvaluation } from './evaluation-hook.js';
import { usesInstances } from './metric-evaluator.js';
import { ProcessLock } from './process-lock.js';
import { evaluationsStopped, RULE_CONNECTIONS, StoppedError, untilHandedOver } from './query-limit.js';
import {
  evaluatedThisMinute,
  hasFailure,
  hasOpenChecks,
  lastAttempt,
  pauseIsOver,
  QUERY_FAILURE_TEXTS,
  recordRuleFailure,
  recordRuleSuccess,
  tellAboutChecks,
} from './rule-health.js';
import { deliverInTime, mayStartInPass, offerMessage, type DeliverAlertResults } from './span-pass.js';
import type { AlertChecksNotificationData, AlertEvaluationResult } from './types.js';

/**
 * The evaluation pass of log and metric alert rules, once a minute.
 *
 * - Every organization has a lane of its own: its rules run one after the other, and a
 *   lane still going at the next minute is left alone while the others start again. A
 *   slow query therefore delays the rules of its own organization only.
 * - Rules that timed out last time leave the lane for the slow turn of their organization:
 *   it waits in line for one of the few slow places, first come first served, while the
 *   lane goes on without them. Every slow rule gets its try, however busy the others are.
 * - A few rules run at a time over all organizations, bounded by the database pool.
 * - A lane starts no rule after 50 s. Rules left over come first at the next pass.
 * - One worker process evaluates at a time, and one evaluation of a rule at a time in it.
 * - Failures are recorded on the rule and told to people, see rule-health.ts.
 */

type Rule = Selectable<AlertRulesTable>;

/** Evaluates one rule; `projectIds` are the projects of its organization, for organization-wide log rules. */
export type EvaluateLogRule = (rule: Rule, projectIds: string[], now: Date) => Promise<AlertEvaluationResult[]>;

interface PassOptions {
  now?: Date;
  deliver?: DeliverAlertResults;
  evaluate: EvaluateLogRule;
}

const lock = new ProcessLock('log-alert-pass');

/** Work going on in this process, by organization. Only who made an entry takes it away. */
type Busy = Map<string, { since: number; warnAt: number }>;
const lanes: Busy = new Map();
const slowTurns: Busy = new Map();

const OLD_WORK_MS = 3 * 60_000;
const WARN_AGAIN_MS = 10 * 60_000;

/** A line in the log for work that goes on for minutes: its rules are not checked meanwhile. */
function warnAboutOldWork(busy: Busy, what: string): void {
  const now = performance.now();
  for (const [organizationId, entry] of busy) {
    if (now < entry.warnAt) continue;
    entry.warnAt = now + WARN_AGAIN_MS;
    const minutes = Math.round((now - entry.since) / 60_000);
    console.warn(`[Alerts] ${what} of organization ${organizationId} have been going on for ${minutes} minutes`);
  }
}

/** `work` as the only one of `organizationId` in `busy`; call it only when there is none. */
async function alone(busy: Busy, organizationId: string, work: () => Promise<void>): Promise<void> {
  const since = performance.now();
  const entry = { since, warnAt: since + OLD_WORK_MS };
  busy.set(organizationId, entry);
  try {
    await work();
  } catch (err) {
    console.error(`[Alerts] The alert rules of organization ${organizationId} were not all evaluated:`, err);
  } finally {
    if (busy.get(organizationId) === entry) busy.delete(organizationId);
  }
}

/**
 * Rules evaluated at once. One holds up to RULE_CONNECTIONS connections, so together they
 * use at most half of the pool. At least two, or one slow rule would hold up everybody.
 */
export function logAlertConcurrency(setting: number, poolSize: number): number {
  return Math.max(2, Math.min(setting, Math.floor(poolSize / (2 * RULE_CONNECTIONS))));
}

const concurrency = logAlertConcurrency(config.LOG_ALERT_CONCURRENCY, pool.options?.max ?? 10);
const places = new Slots(concurrency);
const slowPlaces = new Slots(Math.floor(concurrency / 2));

/**
 * Longest pause after timeouts, in minutes. Shorter than for span rules: after an outage
 * a rule must not stay blind for longer than its window, or it would miss what came in.
 */
const MAX_PAUSE_MINUTES = 2;
const longestPause = (rule: Rule) => Math.max(1, Math.min(MAX_PAUSE_MINUTES, rule.time_window));

/** Rules that timed out since the last query that worked, and when a run of them ended. */
const timedOut = new Set<string>();
const OUTAGE_RULES = 3;
let outageEndedAt = 0;

function noteOutcome(rule: Rule, now: Date, timeout: boolean): void {
  if (timeout) {
    timedOut.add(rule.id);
    return;
  }
  // Several rules timed out with no success in between, and now one works: the storage is back.
  if (timedOut.size >= OUTAGE_RULES) outageEndedAt = now.getTime();
  timedOut.clear();
}

const isSlow = (rule: Rule) => rule.consecutive_timeouts > 0;

function isDue(rule: Rule, now: Date): boolean {
  if (evaluatedThisMinute(rule, now)) return false;
  // A time to come is one of before the clock was moved back.
  const outageOver = outageEndedAt <= now.getTime() && lastAttempt(rule) <= outageEndedAt;
  if (isSlow(rule) && outageOver) return true;
  return pauseIsOver(rule, now, longestPause(rule));
}

const oldestFirst = (rules: Rule[]) => [...rules].sort((a, b) => lastAttempt(a) - lastAttempt(b));

export async function runLogAlertPass(options: PassOptions): Promise<AlertEvaluationResult[]> {
  if (evaluationsStopped()) return [];
  warnAboutOldWork(lanes, 'The alert rules');
  warnAboutOldWork(slowTurns, 'The slow alert rules');
  const results = await lock.run(async () => {
    const rules = await db
      .selectFrom('alert_rules')
      .selectAll()
      .where('enabled', '=', true)
      // tenant-scope-ok: system pass over every organization, each rule is evaluated in its own.
      // Span rules have their own pass (span-pass.ts).
      .where('alert_type', '!=', 'span')
      .orderBy('id')
      .execute();
    const projects = await projectsOfOrgWideRules(rules);

    const byOrganization = new Map<string, Rule[]>();
    for (const rule of rules) {
      const own = byOrganization.get(rule.organization_id);
      if (own) own.push(rule);
      else byOrganization.set(rule.organization_id, [rule]);
    }
    const done = await Promise.all(
      [...byOrganization].map(([id, own]) => runOrganization(id, own, projects.get(id) ?? [], options))
    );
    return done.flat();
  });
  return results ?? [];
}

/** The projects of every organization with an organization-wide log rule, in one query. */
async function projectsOfOrgWideRules(rules: Rule[]): Promise<Map<string, string[]>> {
  const projects = new Map<string, string[]>();
  const ids = [...new Set(rules.filter((r) => !r.project_id && !usesInstances(r.alert_type)).map((r) => r.organization_id))];
  if (ids.length === 0) return projects;
  const rows = await db.selectFrom('projects').select(['id', 'organization_id']).where('organization_id', 'in', ids).execute();
  for (const id of ids) projects.set(id, []);
  for (const row of rows) projects.get(row.organization_id)?.push(row.id);
  return projects;
}

/** Starts what is not going already for an organization, waits for it, then tells about failing rules. */
async function runOrganization(
  organizationId: string,
  rules: Rule[],
  projectIds: string[],
  options: PassOptions
): Promise<AlertEvaluationResult[]> {
  const { deliver, evaluate } = options;
  const clock = () => options.now ?? new Date();
  const startedAt = performance.now();
  const results: AlertEvaluationResult[] = [];
  let mayTell = rules.some(hasOpenChecks);

  /** Evaluates one rule in a place and hands its results over; null when nothing was evaluated. */
  const attempt = (listed: Rule, slow: boolean) => untilHandedOver(async (): Promise<{ rule: Rule; at: Date } | null> => {
    if (evaluationsStopped() || !(await hookAllowsEvaluation(listed))) return null;
    const run = async () => {
      if (evaluationsStopped()) return null;
      const at = clock();
      // As it is now: the list can be minutes old.
      const rule = await db
        .selectFrom('alert_rules')
        .selectAll()
        .where('id', '=', listed.id)
        .where('organization_id', '=', organizationId)
        .where('enabled', '=', true)
        .executeTakeFirst();
      // What turned slow, or fast again, is for the other of the two: never both at a time.
      if (!rule || isSlow(rule) !== slow || !isDue(rule, at)) return null;
      try {
        const found = await evaluate(rule, projectIds, at);
        noteOutcome(rule, at, false);
        if (hasFailure(rule)) await recordRuleSuccess(rule, at);
        return { rule, at, found };
      } catch (err) {
        if (err instanceof StoppedError) return null;
        console.error(`[Alerts] Rule ${rule.id} skipped, evaluation failed:`, err);
        if (asQueryTimeout(err, 0)) noteOutcome(rule, at, true);
        await recordRuleFailure(rule, err, at, QUERY_FAILURE_TEXTS, longestPause(rule));
        mayTell = true;
        return null;
      }
    };
    try {
      const done = await (slow ? slowPlaces.run(() => places.run(run)) : places.run(run));
      if (!done) return null;
      results.push(...done.found);
      if (deliver && done.found.length > 0) {
        await deliverInTime(done.rule, done.found, deliver).catch((err) =>
          console.error(`[Alerts] Failed to hand over the notifications of rule ${listed.id}:`, err)
        );
      }
      return done;
    } catch (err) {
      console.error(`[Alerts] Rule ${listed.id} skipped:`, err);
      return null;
    }
  });

  const due = oldestFirst(rules.filter((rule) => isDue(rule, clock())));
  const fast = due.filter((rule) => !isSlow(rule));
  const slow = due.filter(isSlow);
  const work: Promise<void>[] = [];
  if (fast.length > 0 && !lanes.has(organizationId)) {
    work.push(
      alone(lanes, organizationId, async () => {
        const evaluated: Array<{ rule: Rule; at: Date }> = [];
        for (const rule of fast) {
          if (!mayStartInPass(rule, performance.now() - startedAt)) break;
          const done = await attempt(rule, false);
          if (done && !hasFailure(done.rule)) evaluated.push(done);
        }
        await places.run(() => markEvaluated(organizationId, evaluated));
      })
    );
  }
  if (slow.length > 0 && !slowTurns.has(organizationId)) {
    work.push(
      alone(slowTurns, organizationId, async () => {
        // Back in line after each one: the slow rules of other organizations come in between.
        for (const rule of slow) await attempt(rule, true);
      })
    );
  }
  await Promise.all(work);

  if (mayTell && !evaluationsStopped()) {
    try {
      const offer = (message: AlertChecksNotificationData) => offerMessage(message, deliver);
      results.push(...(await tellAboutChecks(organizationId, clock(), offer, (step) => places.run(step))));
    } catch (err) {
      console.error(`[Alerts] Failed to tell about the failing rules of organization ${organizationId}:`, err);
    }
  }
  return results;
}

/**
 * `last_evaluated_at` of the rules evaluated in a lane, in batches. A failure is logged
 * and never drops notifications (their transitions are already committed).
 */
async function markEvaluated(organizationId: string, evaluated: Array<{ rule: Rule; at: Date }>): Promise<void> {
  const BATCH = 1000;
  for (let i = 0; i < evaluated.length; i += BATCH) {
    const batch = evaluated.slice(i, i + BATCH);
    try {
      await db
        .updateTable('alert_rules')
        .set({ last_evaluated_at: batch[batch.length - 1].at })
        .where('organization_id', '=', organizationId)
        .where('id', 'in', batch.map(({ rule }) => rule.id))
        .execute();
    } catch (err) {
      console.error('[Alerts] Failed to record last_evaluated_at:', err);
    }
  }
}
