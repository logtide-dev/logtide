import { sql, type Selectable } from 'kysely';
import { asQueryTimeout } from '@logtide/reservoir';
import { config } from '../../config/index.js';
import { db, pool } from '../../database/connection.js';
import type { AlertRulesTable } from '../../database/types.js';
import { Slots } from '../../utils/slots.js';
import { hookAllowsEvaluation } from './evaluation-hook.js';
import { usesInstances } from './metric-evaluator.js';
import { dueWindows, logsLost } from './minute-windows.js';
import { ProcessLock } from './process-lock.js';
import { evaluationsStopped, RULE_CONNECTIONS, StoppedError, untilHandedOver } from './query-limit.js';
import {
  failingSince,
  hasFailure,
  hasOpenChecks,
  lastAttempt,
  minuteIsOver,
  pauseIsOver,
  QUERY_FAILURE_TEXTS,
  recordGap,
  recordRuleFailure,
  recordRuleSuccess,
  tellAboutChecks,
} from './rule-health.js';
import { SlowLine, type Turn } from './slow-line.js';
import { deliverInTime, mayStartInPass, offerMessage, type DeliverAlertResults } from './span-pass.js';
import type { AlertChecksNotificationData, AlertEvaluationResult } from './types.js';

/**
 * The evaluation pass of log and metric alert rules, once a minute.
 *
 * - Every organization has a lane of its own: its rules run one after the other, and a
 *   lane still going at the next minute is left alone while the others start again. A
 *   slow query therefore delays the rules of its own organization only.
 * - Rules that timed out last time leave the lane for the slow turn of their organization:
 *   it waits in line for one of the few slow places (slow-line.ts) while the lane goes on
 *   without them. Every slow rule gets its try, however busy the others are.
 * - When the storage comes back after an outage, the rules that only failed since then go
 *   straight back to the lane of their organization.
 * - A few rules run at a time over all organizations, bounded by the database pool. Quick
 *   ones share a place, or an organization would wait once for each of them.
 * - A lane starts no rule after 50 s. Rules left over come first at the next pass.
 * - One worker process evaluates at a time, and one evaluation of a rule at a time in it.
 * - Failures are recorded on the rule and told to people, see rule-health.ts.
 */

type Rule = Selectable<AlertRulesTable>;

/** Evaluates one rule; `projectIds` are the projects of its organization, for organization-wide log rules. */
export type EvaluateLogRule = (
  rule: Rule,
  projectIds: string[],
  now: Date,
  /** To be called when the storage answered: not every evaluation asks it. */
  worked: () => void
) => Promise<AlertEvaluationResult[]>;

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
const slowPlaces = new SlowLine(Math.floor(concurrency / 2));

/**
 * Telling people has a place of its own, for a few short statements: when every query times out,
 * and all places are taken, is when it matters.
 */
const tellPlace = new Slots(1);

/** How long a lane goes on in the same place, and a slow turn as long as its rules work. */
const LANE_HOLD_MS = 5_000;
/** A lane starts its last rule about this long after its first one (mayStartInPass). */
const LANE_MS = 50_000;
const SLOW_HOLD_MS = 30_000;

/**
 * Longest pause after timeouts, in minutes. Shorter than for span rules: after an outage
 * a rule must not stay blind for longer than its window, or it would miss what came in.
 */
const MAX_PAUSE_MINUTES = 2;
const longestPause = (rule: Rule) => Math.max(1, Math.min(MAX_PAUSE_MINUTES, rule.time_window));

const OUTAGE_RULES = 3;
/** Clocks of a pass and starts of queries are not exact to the minute. */
const OUTAGE_SLACK_MS = 2 * 60_000;
/** Rules that timed out since the storage answered last, and when that was. */
const timedOut = new Set<string>();
let answeredAt = 0;
/** The last outage: several rules timed out with no answer in between, then one worked. */
let outage: { from: number; to: number } | null = null;

function noteAnswer(at: number): void {
  if (timedOut.size >= OUTAGE_RULES) outage = { from: answeredAt - OUTAGE_SLACK_MS, to: at };
  timedOut.clear();
  answeredAt = Math.max(answeredAt, at);
}

const timeOf = (value: Date | null) => (value ? new Date(value).getTime() : 0);

/** Marked as slow by an outage that is over: it worked until then and was not tried since. */
function outageVictim(rule: Rule, now: Date): boolean {
  if (!outage || outage.to > now.getTime()) return false;
  return timeOf(rule.last_error_at) <= outage.to && failingSince(rule) >= outage.from;
}

const isSlow = (rule: Rule, now: Date) => rule.consecutive_timeouts > 0 && !outageVictim(rule, now);

/** Metric rules read whole minutes, each one once (minute-windows.ts). */
const readsMinutes = (rule: Rule) => usesInstances(rule.alert_type);

const isDue = (rule: Rule, now: Date) =>
  outageVictim(rule, now) ||
  (pauseIsOver(rule, now, longestPause(rule)) &&
    (readsMinutes(rule) ? dueWindows(rule, now).length > 0 : minuteIsOver(rule, now)));

/** A rule waiting for its try, with the clock of the pass that listed it last. */
interface Listed {
  rule: Rule;
  clock: () => Date;
}
/** The slow rules of each organization that wait for their turn. A pass adds to them while the turn is going. */
const slowWaiting = new Map<string, Map<string, Listed>>();

/** How recently a rule was fine: it worked then, or it only began to fail. */
const rankOf = ({ rule }: Listed) => Math.max(timeOf(rule.last_evaluated_at), failingSince(rule));

/** Takes the next rule out of `waiting`: the one that worked most recently, or the one not tried for longest. */
function takeNext(waiting: Map<string, Listed>, turn: Turn): Listed | undefined {
  let next: Listed | undefined;
  for (const one of waiting.values()) {
    if (!next || (turn === 'recent' ? rankOf(one) > rankOf(next) : lastAttempt(one.rule) < lastAttempt(next.rule))) next = one;
  }
  if (next) waiting.delete(next.rule.id);
  return next;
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
    const now = (options.now ?? new Date()).getTime();
    if (answeredAt === 0 || answeredAt > now + OUTAGE_SLACK_MS) {
      // Just started, or the clock was moved back: the rules know when the storage answered last.
      answeredAt = rules.reduce((last, { last_evaluated_at: at }) => (timeOf(at) <= now ? Math.max(last, timeOf(at)) : last), 0);
      // An outage can be going on since before this process: these timed out since the last answer.
      outage = null;
      timedOut.clear();
      for (const rule of rules) {
        if (rule.consecutive_timeouts > 0 && timeOf(rule.last_error_at) > answeredAt) timedOut.add(rule.id);
      }
    }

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

/** One rule of a pass; `marked` when its success was already written. */
type Worked = { kind: 'worked'; id: string; at: Date; marked: boolean };
type Outcome = Worked | { kind: 'failed' } | { kind: 'skipped' };

/** What a lane may still start is not limited like a rule that timed out. */
const FAST = { consecutive_timeouts: 0 };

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

  /** As it is now: the list can be minutes old. */
  const current = (listed: Rule) =>
    db
      .selectFrom('alert_rules')
      .selectAll()
      .where('id', '=', listed.id)
      .where('organization_id', '=', organizationId)
      .where('enabled', '=', true)
      .executeTakeFirst();

  /** Evaluates a rule at `at` and hands its results over. */
  const evaluateAt = async (rule: Rule, at: Date) => {
    const found = await evaluate(rule, projectIds, at, () => noteAnswer(clock().getTime()));
    if (hasFailure(rule)) await recordRuleSuccess(rule, at);
    const gap = rule.alert_type === 'threshold' ? logsLost(rule, at) : null;
    if (gap) await recordGap(rule, gap);
    results.push(...found);
    if (deliver && found.length > 0) {
      await deliverInTime(rule, found, deliver).catch((err) =>
        console.error(`[Alerts] Failed to hand over the notifications of rule ${rule.id}:`, err)
      );
    }
  };

  /** One rule of the list. The caller has a place. */
  const attempt = ({ rule: listed, clock: time }: Listed, slow: boolean) => untilHandedOver(async (): Promise<Outcome> => {
    // At its own turn, not when the pass starts: a lane can take most of a minute to get here.
    if (evaluationsStopped() || !isDue(listed, time()) || !(await hookAllowsEvaluation(listed))) return { kind: 'skipped' };
    const at = time();
    let rule = await current(listed);
    // What turned slow, or fast again, is for the other of the two: never both at a time.
    if (!rule || isSlow(rule, at) !== slow || !isDue(rule, at)) return { kind: 'skipped' };
    // A metric rule writes the time of each window itself, a success after a failure as well.
    const marked = readsMinutes(rule) || hasFailure(rule);
    const id = rule.id;
    try {
      for (const minute of readsMinutes(rule) ? dueWindows(rule, at) : [at]) {
        rule ??= await current(listed);
        if (!rule) break;
        await evaluateAt(rule, minute);
        // The next window goes on from what this one wrote.
        rule = undefined;
      }
    } catch (err) {
      if (err instanceof StoppedError) return { kind: 'skipped' };
      console.error(`[Alerts] Rule ${id} skipped, evaluation failed:`, err);
      if (asQueryTimeout(err, 0)) timedOut.add(id);
      if (rule) await recordRuleFailure(rule, err, at, QUERY_FAILURE_TEXTS, longestPause(rule));
      mayTell = true;
      return { kind: 'failed' };
    }
    return { kind: 'worked', id, at, marked };
  });

  /** Rules one after the other in the same place, for as long as they are quick and work. */
  const several = async (next: () => Listed | undefined, slow: boolean, holdMs: number, onWorked: (done: Worked) => void = () => {}) => {
    const heldSince = performance.now();
    for (let listed = next(); listed; listed = next()) {
      try {
        const outcome = await attempt(listed, slow);
        if (outcome.kind === 'worked') onWorked(outcome);
        if (outcome.kind === 'failed') return;
      } catch (err) {
        console.error(`[Alerts] Rule ${listed.rule.id} skipped:`, err);
        return;
      }
      if (performance.now() - heldSince >= holdMs) return;
    }
  };

  const now = clock();
  const laneEnd = new Date(now.getTime() + LANE_MS);
  const fast = oldestFirst(rules.filter((rule) => !isSlow(rule, now) && isDue(rule, laneEnd)));
  const nextFast = () => {
    const rule = fast.shift();
    return rule && { rule, clock };
  };
  const work: Promise<void>[] = [];
  if (fast.length > 0 && !lanes.has(organizationId)) {
    work.push(
      alone(lanes, organizationId, async () => {
        const evaluated: Worked[] = [];
        while (fast.length > 0 && mayStartInPass(FAST, performance.now() - startedAt)) {
          await places.run(() => several(nextFast, false, LANE_HOLD_MS, (done) => !done.marked && evaluated.push(done)));
        }
        await places.run(() => markEvaluated(organizationId, evaluated));
      })
    );
  }

  // Also while a turn is going: a rule marked by an outage must not wait for the end of a long one.
  const waiting = slowWaiting.get(organizationId) ?? new Map<string, Listed>();
  for (const rule of rules) if (isSlow(rule, now) && isDue(rule, now)) waiting.set(rule.id, { rule, clock });
  if (waiting.size > 0 && !slowTurns.has(organizationId)) {
    slowWaiting.set(organizationId, waiting);
    work.push(
      alone(slowTurns, organizationId, async () => {
        try {
          // Back in line after a rule that failed: those of other organizations come in between.
          while (waiting.size > 0) {
            await slowPlaces.run(
              () => Math.max(...[...waiting.values()].map(rankOf)),
              (turn) => places.run(() => several(() => takeNext(waiting, turn), true, SLOW_HOLD_MS))
            );
          }
        } finally {
          slowWaiting.delete(organizationId);
        }
      })
    );
  }
  await Promise.all(work);

  if (mayTell && !evaluationsStopped()) {
    try {
      const offer = (message: AlertChecksNotificationData) => offerMessage(message, deliver);
      results.push(...(await tellAboutChecks(organizationId, clock, offer, (step) => tellPlace.run(step))));
    } catch (err) {
      console.error(`[Alerts] Failed to tell about the failing rules of organization ${organizationId}:`, err);
    }
  }
  return results;
}

/**
 * `last_evaluated_at` of the rules evaluated in a lane, each with the start of its own
 * evaluation. A failure is logged and never drops notifications (their transitions are
 * already committed).
 */
async function markEvaluated(organizationId: string, evaluated: Worked[]): Promise<void> {
  const BATCH = 1000;
  for (let i = 0; i < evaluated.length; i += BATCH) {
    const batch = evaluated.slice(i, i + BATCH);
    try {
      await sql`
        UPDATE alert_rules SET last_evaluated_at = done.at
        FROM unnest(${batch.map(({ id }) => id)}::uuid[], ${batch.map(({ at }) => at.toISOString())}::timestamptz[]) AS done(id, at)
        WHERE alert_rules.id = done.id AND alert_rules.organization_id = ${organizationId}
      `.execute(db);
    } catch (err) {
      console.error('[Alerts] Failed to record last_evaluated_at:', err);
    }
  }
}
