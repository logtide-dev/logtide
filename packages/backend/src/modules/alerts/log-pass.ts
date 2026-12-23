import { sql, type Selectable } from 'kysely';
import { asQueryTimeout } from '@logtide/reservoir';
import { config } from '../../config/index.js';
import { db, pool } from '../../database/connection.js';
import type { AlertRulesTable } from '../../database/types.js';
import { Slots } from '../../utils/slots.js';
import {
  hasFailure,
  hasOpenChecks,
  lastAttempt,
  minuteIsOver,
  MINUTE_MS,
  pauseIsOver,
  TELL_AFTER_MINUTES,
  timeOf,
} from './checks-state.js';
import { hookAllowsEvaluation } from './evaluation-hook.js';
import { usesInstances } from './metric-evaluator.js';
import { dueWindows, logsLost } from './minute-windows.js';
import { ProcessLock } from './process-lock.js';
import { evaluationsStopped, RULE_CONNECTIONS, StoppedError, untilHandedOver } from './query-limit.js';
import {
  changeChecks,
  NOT_REACHED_TEXT,
  QUERY_FAILURE_TEXTS,
  recordGap,
  recordRuleFailure,
  recordRuleSuccess,
  tellAboutChecks,
  type ChangeChecks,
} from './rule-health.js';
import { lastRoundsOf, nextTry, OrganizationTurns, OutageWatch } from './slow-rounds.js';
import { databaseNotices, handOver, offerLeftovers, type DeliverAlertResults, type NoticeStore } from './hand-over.js';
import type { AlertNotice } from './pending-notices.js';
import { offerMessage } from './span-pass.js';
import type { AlertEvaluationResult } from './types.js';

/**
 * The evaluation pass of log and metric alert rules, once a minute.
 *
 * - Every organization has a lane of its own: its rules run one after the other, and a
 *   lane still going at the next minute is left alone while the others start again. A
 *   slow query therefore delays the rules of its own organization only.
 * - Rules that timed out last time leave the lane for the line of slow rules, which works in
 *   rounds on few places (slow-rounds.ts). When the storage comes back after an outage, the
 *   lanes try the rules that only failed since then too: whoever gets to one first.
 * - A few rules run at a time over all organizations, bounded by the database pool. Quick
 *   ones share a place, or an organization would wait once for each of them.
 * - A lane and the line start no rule after 50 s; the next pass goes on.
 * - One worker process evaluates at a time, and one evaluation of a rule at a time in it.
 * - Notifications go to the queue rule by rule (hand-over.ts); each pass also offers those an
 *   earlier one, of any worker, could not bring there.
 * - Failures are recorded on the rule and told to people, see checks-state.ts.
 */

type Rule = Selectable<AlertRulesTable>;

/**
 * Evaluates one rule; `projectIds` are the projects of its organization, for log rules. One whose
 * own project is not among them counts nothing.
 */
export type EvaluateLogRule = (
  rule: Rule,
  projectIds: string[],
  now: Date,
  /** To be called when the storage answered: not every evaluation asks it. */
  worked: () => void
) => Promise<AlertNotice[]>;

export interface PassOptions {
  now?: Date;
  deliver?: DeliverAlertResults;
  evaluate: EvaluateLogRule;
}

/** The start of an evaluation that worked. */
interface Evaluated {
  id: string;
  at: Date;
}

/** What a pass reads and writes. The database in production, memory in the simulation of the tests. */
export interface PassStore {
  /** `work` while this process is the one that evaluates, null when another one is. */
  exclusive<T>(work: () => Promise<T>): Promise<T | null>;
  /** The enabled log and metric rules. */
  rules(): Promise<Rule[]>;
  /** The enabled rules that timed out last time, and the highest round number on any rule of each organization. */
  slowRules(): Promise<{ rules: Rule[]; lastRounds: Map<string, number> }>;
  /** A rule as it is now, when it is still enabled. */
  rule(listed: Rule): Promise<Rule | undefined>;
  /** Writes `round` on a slow rule that had no try in it yet, and returns the rule as it is now. */
  startTry(listed: Rule, round: number): Promise<Rule | undefined>;
  /** The projects of each of these organizations. */
  projectsOf(organizationIds: string[]): Promise<Map<string, string[]>>;
  failed(rule: Rule, err: unknown, at: Date, longestPause: number): Promise<void>;
  worked(rule: Rule, at: Date): Promise<void>;
  gap(rule: Rule, gap: { from: string; to: string }): Promise<void>;
  evaluated(organizationId: string, done: Evaluated[]): Promise<void>;
  checks: ChangeChecks;
  notices: NoticeStore;
}

/**
 * Rules evaluated at once. One holds up to RULE_CONNECTIONS connections, and the lock and telling
 * people one each: together at most half of the pool, which has other users. At least two rules,
 * or a slow one would hold up everybody.
 */
export function logAlertConcurrency(setting: number, poolSize: number): number {
  return Math.max(2, Math.min(setting, Math.floor((poolSize / 2 - 2) / RULE_CONNECTIONS)));
}

/** A lane, and the line, start no rule later than this in a pass. */
const START_LIMIT_MS = 50_000;
/** How long a lane goes on in the same place. */
const LANE_HOLD_MS = 5_000;

const OLD_WORK_MS = 3 * MINUTE_MS;
const WARN_AGAIN_MS = 10 * MINUTE_MS;

/**
 * Longest pause after timeouts, in minutes. Shorter than for span rules: after an outage
 * a rule must not stay blind for longer than its window, or it would miss what came in.
 */
const MAX_PAUSE_MINUTES = 2;
const longestPause = (rule: Rule) => Math.max(1, Math.min(MAX_PAUSE_MINUTES, rule.time_window));

/** Metric rules read whole minutes, each one once (minute-windows.ts). */
const readsMinutes = (rule: Rule) => usesInstances(rule.alert_type);

type Outcome = 'worked' | 'failed' | 'skipped';

/** How many tries of the line ended so far, and the end of the next one. */
function tryEnd(count: number): { count: number; next: Promise<void>; wake: () => void } {
  let wake!: () => void;
  const next = new Promise<void>((resolve) => (wake = resolve));
  return { count, next, wake };
}

export class LogAlertPass {
  /** Lanes going on, by organization. */
  private readonly lanes = new Map<string, { since: number; warnAt: number }>();
  private readonly places: Slots;
  /** Telling people has a place of its own: when every query times out, and all places are taken, is when it matters. */
  private readonly tellPlace = new Slots(1);

  private readonly slowPlaces: number;
  private readonly linePlaces: Slots;
  private readonly choosing = new Slots(1);
  private readonly slowBusy = new Set<string>();
  /** Rules in line that could not be evaluated in this pass, because a hook said no: not again before the next. */
  private readonly passedBy = new Set<string>();
  private readonly turns = new OrganizationTurns();
  /** Wakes the places of the line that wait for an organization to be free. */
  private triesEnded = tryEnd(0);

  private offeringLeftovers = false;

  /** Rules being evaluated: the line and a lane may both want one after an outage. */
  private readonly running = new Set<string>();
  private readonly outage = new OutageWatch();
  private latest: PassOptions | null = null;
  /** The projects of every organization with a log rule, read in one query at the start of a pass, for the lanes. */
  private projects = { readAt: -Infinity, of: new Map<string, string[]>() };
  private firstPassAt: number | null = null;
  /** Rules a hook keeps from being evaluated: that nobody checks them is what somebody wants. */
  private readonly heldBack = new Set<string>();

  constructor(
    private readonly store: PassStore,
    concurrency: number,
    private readonly clock: () => Date = () => new Date()
  ) {
    this.places = new Slots(concurrency);
    this.slowPlaces = Math.max(1, Math.floor(concurrency / 2));
    this.linePlaces = new Slots(this.slowPlaces);
  }

  async run(options: PassOptions): Promise<AlertEvaluationResult[]> {
    if (evaluationsStopped()) return [];
    this.warnAboutOldLanes();
    const results = await this.store.exclusive(async () => {
      this.latest = options;
      this.passedBy.clear();
      const rules = await this.store.rules();
      const now = this.now();
      this.outage.begin(rules, now);
      await this.noteUnreached(rules, now);
      const readAt = performance.now();
      const withLogRules = new Set(rules.filter((rule) => !readsMinutes(rule)).map((rule) => rule.organization_id));
      this.projects = { readAt, of: await this.store.projectsOf([...withLogRules]) };

      const byOrganization = new Map<string, Rule[]>();
      for (const rule of rules) {
        const own = byOrganization.get(rule.organization_id);
        if (own) own.push(rule);
        else byOrganization.set(rule.organization_id, [rule]);
      }
      const slowRules = rules.some((rule) => rule.consecutive_timeouts > 0);
      const line = Array.from({ length: slowRules ? this.slowPlaces : 0 }, () => this.runLine());
      const lanes = [...byOrganization].map(([id, own]) => this.runOrganization(id, own));
      const [evaluated] = await Promise.all([Promise.all([...lanes, ...line]), this.offerLeftBehind()]);
      return evaluated.flat();
    });
    return results ?? [];
  }

  /** One at a time, also when a pass starts while the one before still goes on. */
  private async offerLeftBehind(): Promise<void> {
    const { deliver } = this.latest!;
    if (!deliver || this.offeringLeftovers) return;
    this.offeringLeftovers = true;
    try {
      await offerLeftovers(this.store.notices, false, deliver, (step) => this.places.run(step));
    } finally {
      this.offeringLeftovers = false;
    }
  }

  /** The time of the latest pass in tests, which fix it; work of an earlier one goes on with it. */
  private now(): Date {
    return this.latest?.now ?? this.clock();
  }

  /** Whether a lane leaves the rule to the line. */
  private isSlow(rule: Rule, now: Date): boolean {
    return rule.consecutive_timeouts > 0 && !this.outage.marked(rule, now);
  }

  private isDue(rule: Rule, now: Date): boolean {
    if (this.outage.marked(rule, now)) return true;
    if (!pauseIsOver(rule, now, longestPause(rule))) return false;
    return readsMinutes(rule) ? dueWindows(rule, now).length > 0 : minuteIsOver(rule, now);
  }

  private warnAboutOldLanes(): void {
    const now = performance.now();
    for (const [organizationId, lane] of this.lanes) {
      if (now < lane.warnAt) continue;
      lane.warnAt = now + WARN_AGAIN_MS;
      const minutes = Math.round((now - lane.since) / MINUTE_MS);
      console.warn(`[Alerts] The alert rules of organization ${organizationId} have been going on for ${minutes} minutes`);
    }
  }

  /**
   * Rules with no error on them, and that no lane got to for as long as people are told after. They
   * fail since their last check, or since they were switched on, so the message comes now. Not before
   * this process ran passes for as long: after a stop of all workers every rule is late.
   */
  private async noteUnreached(rules: Rule[], now: Date): Promise<void> {
    const patience = TELL_AFTER_MINUTES * MINUTE_MS;
    if (this.firstPassAt === null || this.firstPassAt > now.getTime()) this.firstPassAt = now.getTime();
    if (now.getTime() - this.firstPassAt < patience) return;
    for (const rule of rules) {
      const last = lastAttempt(rule) || timeOf(rule.updated_at);
      if (rule.last_error !== null || this.heldBack.has(rule.id) || now.getTime() - last < patience) continue;
      await this.store.failed(rule, new RangeError(NOT_REACHED_TEXT), new Date(last), 1);
    }
  }

  // -------------------------------------------------------------------------
  // Lanes
  // -------------------------------------------------------------------------

  /** Runs the lane of an organization unless it is still going, then tells about failing rules. */
  private async runOrganization(organizationId: string, rules: Rule[]): Promise<AlertEvaluationResult[]> {
    const results: AlertEvaluationResult[] = [];
    let mayTell = rules.some(hasOpenChecks);
    if (!this.lanes.has(organizationId)) {
      const now = this.now();
      // Also those that will be due only when the lane gets to them.
      const later = new Date(now.getTime() + START_LIMIT_MS);
      const waiting = rules
        .filter((rule) => !this.isSlow(rule, now) && this.isDue(rule, later))
        .sort((a, b) => lastAttempt(a) - lastAttempt(b));
      if (waiting.length > 0) mayTell = (await this.runLane(organizationId, waiting, results)) || mayTell;
    }
    if (mayTell && !evaluationsStopped()) {
      const { deliver } = this.latest!;
      results.push(
        ...(await tellAboutChecks(
          organizationId,
          () => this.now(),
          (message) => offerMessage(message, deliver),
          (step) => this.tellPlace.run(step),
          this.store.checks
        ))
      );
    }
    return results;
  }

  /** Returns whether a rule failed. */
  private async runLane(organizationId: string, waiting: Rule[], results: AlertEvaluationResult[]): Promise<boolean> {
    const since = performance.now();
    this.lanes.set(organizationId, { since, warnAt: since + OLD_WORK_MS });
    const done: Evaluated[] = [];
    let failed = false;
    try {
      while (waiting.length > 0 && performance.now() - since < START_LIMIT_MS) {
        await this.places.run(async () => {
          const heldSince = performance.now();
          let outcome: Outcome;
          do {
            const listed = waiting.shift()!;
            outcome = await this.attempt(listed, results, async (at) => {
              // Checked at its own turn: the lane can take most of a minute to get here.
              if (!this.isDue(listed, at)) return undefined;
              const rule = await this.store.rule(listed);
              return rule && !this.isSlow(rule, at) && this.isDue(rule, at) ? rule : undefined;
            }, false, done);
            failed ||= outcome === 'failed';
          } while (outcome !== 'failed' && waiting.length > 0 && performance.now() - heldSince < LANE_HOLD_MS);
        });
      }
      await this.places.run(() => this.store.evaluated(organizationId, done));
    } catch (err) {
      console.error(`[Alerts] The alert rules of organization ${organizationId} were not all evaluated:`, err);
    } finally {
      this.lanes.delete(organizationId);
    }
    return failed;
  }

  // -------------------------------------------------------------------------
  // The line of slow rules
  // -------------------------------------------------------------------------

  /** One place of the line, until nobody is left to start or the time of the pass is over. */
  private async runLine(): Promise<AlertEvaluationResult[]> {
    const results: AlertEvaluationResult[] = [];
    const since = performance.now();
    try {
      // Taken over from the pass before as soon as its last try ends, which is often after this one began.
      await this.linePlaces.run(async () => {
        while (!evaluationsStopped() && performance.now() - since < START_LIMIT_MS) {
          const { count, next } = this.triesEnded;
          if (await this.places.run(() => this.tryNext(results))) continue;
          if (this.triesEnded.count !== count) continue;
          if (this.slowBusy.size === 0) break;
          // Everybody who could start belongs to a busy organization: the next free one goes on here.
          await this.atMost(START_LIMIT_MS - (performance.now() - since), next);
        }
      });
    } catch (err) {
      console.error('[Alerts] The line of slow alert rules stopped until the next pass:', err);
    }
    return results;
  }

  private async atMost(ms: number, event: Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    await Promise.race([event, limit]);
    clearTimeout(timer);
  }

  private async tryNext(results: AlertEvaluationResult[]): Promise<boolean> {
    const rule = await this.choosing.run(() => this.chooseNext());
    if (!rule) return false;
    const since = performance.now();
    try {
      const outcome = await this.attempt(rule, results, async () => rule, true);
      // One that a lane got to first is no such rule: when that try fails, it is owed the next one in line.
      if (outcome === 'skipped' && this.heldBack.has(rule.id)) this.passedBy.add(rule.id);
    } finally {
      this.slowBusy.delete(rule.organization_id);
      this.turns.used(rule.organization_id, performance.now() - since);
      const { count, wake } = this.triesEnded;
      this.triesEnded = tryEnd(count + 1);
      wake();
    }
    return true;
  }

  /** Everything is read now, so what was marked, edited or switched off since counts. */
  private async chooseNext(): Promise<Rule | undefined> {
    for (let refused = 0; refused < 10; refused++) {
      const now = this.now();
      const { rules, lastRounds } = await this.store.slowRules();
      this.turns.look(rules.map((rule) => rule.organization_id));
      const due = rules.filter((rule) => !this.running.has(rule.id) && !this.passedBy.has(rule.id) && this.isDue(rule, now));
      const next = nextTry(due, lastRounds, this.slowBusy, this.turns);
      if (!next) return undefined;
      const rule = await this.store.startTry(next.rule, next.round);
      // Changed in this moment: whoever is next now.
      if (!rule) continue;
      this.slowBusy.add(rule.organization_id);
      return rule;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // One rule
  // -------------------------------------------------------------------------

  /** Evaluates a rule and hands its results over. `take` gives the rule as it is now, or nothing to do. */
  private attempt(
    listed: Rule,
    results: AlertEvaluationResult[],
    take: (at: Date) => Promise<Rule | undefined>,
    inLine: boolean,
    done: Evaluated[] = []
  ): Promise<Outcome> {
    return untilHandedOver(async () => {
      if (evaluationsStopped() || this.running.has(listed.id)) return 'skipped';
      this.running.add(listed.id);
      try {
        return await this.evaluateNow(listed, results, take, inLine, done);
      } finally {
        this.running.delete(listed.id);
      }
    });
  }

  private async evaluateNow(
    listed: Rule,
    results: AlertEvaluationResult[],
    take: (at: Date) => Promise<Rule | undefined>,
    inLine: boolean,
    done: Evaluated[]
  ): Promise<Outcome> {
    const at = this.now();
    let rule = await take(at);
    if (!rule) return 'skipped';
    if (!(await hookAllowsEvaluation(rule))) {
      this.heldBack.add(rule.id);
      return 'skipped';
    }
    this.heldBack.delete(rule.id);
    // A metric rule writes the time of each window itself, and so does a success after a failure.
    const written = readsMinutes(rule) || hasFailure(rule);
    try {
      for (const time of readsMinutes(rule) ? dueWindows(rule, at) : [at]) {
        // The next window goes on from what the one before wrote.
        rule ??= await this.store.rule(listed);
        if (!rule) break;
        await this.evaluateAt(rule, await this.projectsFor(rule, inLine), time, results);
        rule = undefined;
      }
    } catch (err) {
      if (err instanceof StoppedError) return 'skipped';
      console.error(`[Alerts] Rule ${listed.id} skipped, evaluation failed:`, err);
      if (asQueryTimeout(err, 0)) this.outage.timeout(listed.id);
      if (rule) await this.store.failed(rule, err, at, longestPause(rule));
      return 'failed';
    }
    if (!written) done.push({ id: listed.id, at });
    return 'worked';
  }

  /** The projects of the organization of a log rule. In line they are read at the try, in a lane they are a minute old at most. */
  private async projectsFor(rule: Rule, inLine: boolean): Promise<string[]> {
    if (readsMinutes(rule)) return [];
    const read = this.projects.of.get(rule.organization_id);
    if (read && !inLine && performance.now() - this.projects.readAt < MINUTE_MS) return read;
    return (await this.store.projectsOf([rule.organization_id])).get(rule.organization_id) ?? [];
  }

  private async evaluateAt(rule: Rule, projectIds: string[], at: Date, results: AlertEvaluationResult[]): Promise<void> {
    const { evaluate, deliver } = this.latest!;
    const found = await evaluate(rule, projectIds, at, () => this.outage.answer(this.now()));
    if (hasFailure(rule)) await this.store.worked(rule, at);
    const gap = rule.alert_type === 'threshold' ? logsLost(rule, at) : null;
    if (gap) await this.store.gap(rule, gap);
    results.push(...found);
    if (!deliver || found.length === 0) return;
    await handOver(this.store.notices, rule, found, deliver).catch((err) =>
      console.error(`[Alerts] Failed to hand over the notifications of rule ${rule.id}:`, err)
    );
  }
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

const lock = new ProcessLock('log-alert-pass');

/** Enabled rules of this pass; span rules have their own (span-pass.ts). */
const passRules = () =>
  db
    .selectFrom('alert_rules')
    .selectAll()
    .where('enabled', '=', true)
    // tenant-scope-ok: system pass over every organization, each rule is evaluated in its own
    .where('alert_type', '!=', 'span');

export const databaseStore: PassStore = {
  exclusive: (work) => lock.run(work),
  rules: () => passRules().orderBy('id').execute(),
  async slowRules() {
    const rules = await passRules()
      .where((eb) => eb.or([eb('consecutive_timeouts', '>', 0), sql<boolean>`metadata ? 'slowRound'`]))
      .execute();
    return { rules: rules.filter((rule) => rule.consecutive_timeouts > 0), lastRounds: lastRoundsOf(rules) };
  },
  rule: (listed) =>
    passRules().where('id', '=', listed.id).where('organization_id', '=', listed.organization_id).executeTakeFirst(),
  startTry: (listed, round) =>
    db
      .updateTable('alert_rules')
      .set({
        metadata: sql<Record<string, unknown>>`(CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || jsonb_build_object('slowRound', ${round}::int)`,
      })
      .where('id', '=', listed.id)
      .where('organization_id', '=', listed.organization_id)
      .where('enabled', '=', true)
      .where('consecutive_timeouts', '>', 0)
      .where(sql<boolean>`COALESCE((metadata->>'slowRound')::int, 0) < ${round}::int`)
      .returningAll()
      .executeTakeFirst(),
  async projectsOf(organizationIds) {
    const projects = new Map(organizationIds.map((id): [string, string[]] => [id, []]));
    if (organizationIds.length === 0) return projects;
    const rows = await db.selectFrom('projects').select(['id', 'organization_id']).where('organization_id', 'in', organizationIds).execute();
    for (const row of rows) projects.get(row.organization_id)!.push(row.id);
    return projects;
  },
  failed: (rule, err, at, pause) => recordRuleFailure(rule, err, at, QUERY_FAILURE_TEXTS, pause),
  worked: recordRuleSuccess,
  gap: recordGap,
  /** A failure is logged and never drops notifications: their transitions are already committed. */
  async evaluated(organizationId, done) {
    const BATCH = 1000;
    for (let i = 0; i < done.length; i += BATCH) {
      const batch = done.slice(i, i + BATCH);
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
  },
  checks: changeChecks,
  notices: databaseNotices,
};

const pass = new LogAlertPass(databaseStore, logAlertConcurrency(config.LOG_ALERT_CONCURRENCY, pool.options?.max ?? 10));

export const runLogAlertPass = (options: PassOptions): Promise<AlertEvaluationResult[]> => pass.run(options);
