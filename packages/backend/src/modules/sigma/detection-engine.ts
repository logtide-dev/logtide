import { sql } from 'kysely';
import { db } from '../../database/connection.js';
import { SigmaConditionEvaluator, UNCHECKED_FILTER_NOTE } from './condition-evaluator.js';
import { SigmaFieldMatcher, newBudget } from './field-matcher.js';
import { parseFieldKey } from './modifiers.js';
import { ignoresCount, isStale, planRuleUpgrade, withoutCount } from './rule-upgrade.js';
import { withRegexScope } from './regex-guard.js';
import { matchesLogsource, viewOf, mappedLog, type LogsourceContext, type MappedLog } from './logsource/resolver.js';
import { loadLogsourceResolver } from './logsource/mapping-service.js';
import type { StoredLogRecord } from '@logtide/reservoir';
import { RUNNING_STATES, type ParsedSigmaRule } from './types.js';

/** Matched values longer than this are cut in matched_fields. */
const MATCHED_VALUE_MAX = 2000;

/** A log is read this deep; what lies below is one value. */
const MAX_FLATTEN_DEPTH = 64;
/** Matched objects and lists are cut below this depth. */
const MATCHED_DEPTH = 8;

/** A batch hands the event loop back this often. */
const YIELD_AFTER_MS = 50;
/** Time one rule may take out of one batch before it sits out the rest of it. */
export const RULE_BATCH_ALLOWANCE_MS = 5_000;
const TOOK_TOO_LONG = 'The rule took too long on a batch of logs and was not run on the rest of them';

/**
 * Time the rules of one organization may take within a window, over all its
 * batches, before the expensive ones are held back. All their time counts, so
 * that what one organization can keep the worker busy does not grow with the
 * number of its rules. After totalMs a job leaves its other logs to a new one,
 * so that the jobs of others get their turn.
 */
export const organizationLimit = { costlyMs: 10_000, windowMs: 60_000, jobMs: 8_000, totalMs: 10_000 };
/**
 * Past the ceiling, a rule not yet judged is tried with this much time a log. It
 * takes two tries over it to count as expensive: the server stalls.
 */
const TRIAL_MS = 10;
const TRIAL_PART = 0.75;
/**
 * The ceiling of one job: what its logs take over LOG_FREE_MS each. Ordinary
 * rules stay under that whatever their number. Past jobMs of it, rules not known
 * to be cheap share a small sample (part of jobMs, and per window), in turn; and
 * rules thought cheap that then prove slow get as much again: past that a log is
 * left at the first of them, and past twice that the job runs no more.
 */
const LOG_FREE_MS = 50;
const SAMPLE_PART = 0.375;
const WINDOW_SAMPLE_PART = 0.75;
const SURPRISE_RUN_MS = 50;
/** A rule taking less than this on an average log is never held back. */
const CHEAP_MS = 0.25;
/** Over the share, rules above this are held back; further over it, cheaper ones too. */
const HOLD_OVER_MS = 1;
/** A rule is judged on this many runs or this much time. */
const JUDGED_RUNS = 10;
const JUDGED_MS = 100;
/** A run this slow is remembered, to tell whether it comes back. */
const SPIKE_MS = 5;
/**
 * A held back rule still runs on one log in this many, over all jobs, so that a
 * wrong judgement heals. Not a round number: batches are, and it would fall on
 * the same place of every one.
 */
const PROBE_EVERY = 101;
/** A log holding more text than this is a long one, with shares and allowances of its own. */
const LONG_LOG = 16 * 1024;
/** Part of an organization's share that short logs keep whatever long ones used. */
const SHORT_PART = 0.4;
/** What a rule cost is forgotten after this long without it running. */
export const COSTLY_MARK_MS = 5 * 60_000;
const ORG_HELD_BACK =
  'Not run: the expensive rules of this organization used their share of the detection worker for now';

/** What an expensive rule took, and on how many logs. */
interface Cost {
  ms: number;
  runs: number;
  /** Its slowest run so far. */
  peak: number;
  at: number;
}

interface Usage {
  since: number;
  /** Time used on short and on long logs: a flood of long ones leaves the short share. */
  ms: { short: number; long: number };
  /** Only the expensive rules, by log size and rule. */
  rules: Map<string, Cost>;
  /** Rules that ran and were cheap. */
  cheap: Set<string>;
  /** Rules over the limit of one short try, by log size: kept until a second one. */
  struck: Set<string>;
  /** Logs an expensive rule was held back from since it last ran, by log size. */
  skipped: Map<string, number>;
  /** Since when each rule is held back, and when it last was. */
  held: Map<string, { since: number; last: number }>;
  /** When a job last reached its ceiling, and what the samples since took. */
  overAt: number;
  sampled: number;
}

type LogSize = keyof Usage['ms'];
const SIZES: LogSize[] = ['short', 'long'];

/** Whether a log holds much text; stops counting as soon as it does. */
function sizeOf(flat: Record<string, unknown>): LogSize {
  let left = LONG_LOG;
  const walk = (value: unknown, depth: number): boolean => {
    if (typeof value === 'string') return (left -= value.length) < 0;
    if (!value || typeof value !== 'object' || depth > MAX_FLATTEN_DEPTH) return (left -= 8) < 0;
    for (const key in value) if (walk((value as Record<string, unknown>)[key], depth + 1)) return true;
    return false;
  };
  // Metadata is there twice over, so this counts it twice; near enough.
  return walk(flat, 0) ? 'long' : 'short';
}

const usageByOrganization = new Map<string, Usage>();

function usageOf(organizationId: string): Usage {
  const now = Date.now();
  let known = usageByOrganization.get(organizationId);
  if (!known) {
    if (usageByOrganization.size >= 10_000) usageByOrganization.clear();
    usageByOrganization.set(organizationId, (known = { since: now, ms: { short: 0, long: 0 }, rules: new Map(), cheap: new Set(), struck: new Set(), skipped: new Map(), held: new Map(), overAt: 0, sampled: 0 }));
  } else if (now - known.since >= organizationLimit.windowMs) {
    // A new share of time; which rules are expensive is still known.
    known.since = now;
    known.ms = { short: 0, long: 0 };
    known.sampled = 0;
  }
  return known;
}

/**
 * The time of one organization's rules over one batch. Past the share, the rules
 * that cost most on an average log are held back first and the cheap ones keep
 * running, so an organization with many ordinary rules is never held back.
 */
class BatchCost {
  /** Two places for each rule: short logs and long ones. */
  private readonly ms: Float64Array;
  private readonly runs: Float64Array;
  private readonly slowest: Float64Array;
  private readonly before: Array<Cost | undefined>;
  /**
   * The order to run the rules in: critical first, then those known to be cheap,
   * then the unjudged, smallest first, then the expensive. What waits past the
   * ceiling is judged in turn, as each judged rule goes to the back or ahead.
   */
  readonly order: number[];
  private over: boolean;
  private logMs = 0;
  private sample = 0;
  // Counted apart for short and long logs: a flood of long ones leaves the short.
  private readonly surprise = [0, 0];
  private readonly trials = [0, 0];
  /** Whether the current run is a short try. */
  trying = false;
  /** Rules that had their run of the sample, and whether the current run is one. */
  private readonly sampledRules: Uint8Array;
  private sampling = false;
  private leaveLog = false;

  constructor(
    private readonly organizationId: string,
    private readonly rules: Array<{ id: string; level?: string; detection?: unknown }>,
    /** What logs took over LOG_FREE_MS, from the jobs that left this one their logs on. */
    private excess = 0
  ) {
    const usage = usageOf(organizationId);
    const size = rules.map((r) => (r.level === 'critical' ? -1 : JSON.stringify(r.detection ?? '').length));
    const kind = rules.map(({ id, level }) => {
      if (level === 'critical') return 0;
      if (usage.cheap.has(id)) return 1;
      return usage.rules.has(`short ${id}`) || usage.rules.has(`long ${id}`) ? 3 : 2;
    });
    this.order = rules.map((_, i) => i).sort((a, b) => kind[a] - kind[b] || size[a] - size[b]);
    this.over = Date.now() - usage.overAt < COSTLY_MARK_MS;
    this.sampledRules = new Uint8Array(rules.length);
    this.ms = new Float64Array(rules.length * 2);
    this.runs = new Float64Array(rules.length * 2);
    this.slowest = new Float64Array(rules.length * 2);
    const { rules: known } = usageOf(organizationId);
    const oldest = Date.now() - COSTLY_MARK_MS;
    this.before = new Array(rules.length * 2);
    if (known.size === 0) return;
    rules.forEach((rule, i) =>
      SIZES.forEach((size, s) => {
        const cost = known.get(`${size} ${rule.id}`);
        if (cost && cost.at > oldest) this.before[i * 2 + s] = cost;
      })
    );
  }

  /** Why this rule is not to run on the next log, if it is not. */
  held(rule: number, size: number, usage: Usage): string | null {
    const at = rule * 2 + size;
    if (this.ms[at] > RULE_BATCH_ALLOWANCE_MS) return TOOK_TOO_LONG;
    this.sampling = false;
    this.trying = false;
    this.over ||= this.spent() > organizationLimit.jobMs;
    if (this.over) return this.heldPastCeiling(rule, size, usage);
    const share = organizationLimit.costlyMs * (size === 0 ? SHORT_PART : 1 - SHORT_PART);
    const used = usage.ms[SIZES[size]];
    if (used <= share) return null;
    const { ms: now, runs: ran } = this.usual(at);
    const ms = now + (this.before[at]?.ms ?? 0);
    const runs = ran + (this.before[at]?.runs ?? 0);
    if (runs === 0 || ms / runs <= Math.max(CHEAP_MS, (HOLD_OVER_MS * share) / used)) return null;
    if (runs < JUDGED_RUNS && ms < JUDGED_MS) return null;
    return this.skip(at, usage) ? ORG_HELD_BACK : null;
  }

  /**
   * What a rule took in this batch, a stall of the server aside: the server
   * stalls now and then, whatever is running. The first time the slowest run is
   * left out; one as slow as that seen before is the rule's own.
   */
  private usual(at: number): { ms: number; runs: number } {
    const runs = this.runs[at];
    const peak = this.before[at]?.peak;
    // Of one or two runs of an unknown rule nothing can be left out.
    const stall = peak !== undefined || runs > 2 ? Math.max(0, this.slowest[at] - (peak ?? 0)) : 0;
    return { ms: this.ms[at] - stall, runs };
  }

  private heldPastCeiling(rule: number, size: number, usage: Usage): string | null {
    const at = rule * 2 + size;
    if (this.leaveLog || this.surprise[size] > 2 * organizationLimit.jobMs * SAMPLE_PART) return ORG_HELD_BACK;
    const { id } = this.rules[rule];
    const before = this.before[at];
    const { ms, runs: ran } = this.usual(at);
    const runs = ran + (before?.runs ?? 0);
    const cheap = runs > 0 && (ms + (before?.ms ?? 0)) / runs <= CHEAP_MS;
    // A rule known to be cheap is not given up on for a few runs: the server stalls.
    if (cheap || (usage.cheap.has(id) && runs < JUDGED_RUNS && ms < JUDGED_MS)) return null;
    // Nothing is known of it: a short try, and a second one on a later log.
    if (runs === 0) {
      if (this.trials[size] >= organizationLimit.jobMs * TRIAL_PART) return ORG_HELD_BACK;
      this.trying = true;
      return null;
    }
    const expensive = !!before && before.ms / before.runs > CHEAP_MS;
    const spent =
      this.sample >= organizationLimit.jobMs * SAMPLE_PART ||
      usage.sampled >= organizationLimit.jobMs * WINDOW_SAMPLE_PART;
    if (spent || this.sampledRules[rule] || (expensive && this.skip(at, usage))) {
      return ORG_HELD_BACK;
    }
    this.sampledRules[rule] = 1;
    this.sampling = true;
    return null;
  }

  /** What counts towards the ceiling so far. */
  spent(): number {
    return this.excess + Math.max(0, this.logMs - LOG_FREE_MS);
  }

  /** Counts a log an expensive rule is held back from; false when it is the rule's turn to run. */
  private skip(at: number, usage: Usage): boolean {
    const key = `${SIZES[at % 2]} ${this.rules[at >> 1].id}`;
    const count = (usage.skipped.get(key) ?? 0) + 1;
    if (count < PROBE_EVERY) usage.skipped.set(key, count);
    else usage.skipped.delete(key);
    return count < PROBE_EVERY;
  }

  /** The next log starts. */
  nextLog(): void {
    this.excess = this.spent();
    this.logMs = 0;
    this.leaveLog = false;
  }

  add(rule: number, size: number, took: number, usage: Usage, gaveUp = false): void {
    this.logMs += took;
    if (this.trying) {
      this.trials[size] += took;
      // The first try over the limit counts for nothing yet, in this job or a later one.
      const key = `${SIZES[size]} ${this.rules[rule].id}`;
      const over = gaveUp || took > TRIAL_MS;
      if (over && !usage.struck.has(key)) {
        usage.struck.add(key);
        return;
      }
      usage.struck.delete(key);
    }
    if (this.over) {
      if (this.sampling) {
        this.sample += took;
        usage.sampled += took;
      } else if (!this.trying && took >= SURPRISE_RUN_MS) {
        this.surprise[size] += took;
        usage.cheap.delete(this.rules[rule].id);
        this.leaveLog = this.surprise[size] > organizationLimit.jobMs * SAMPLE_PART;
      }
    }
    if (took > this.slowest[rule * 2 + size]) this.slowest[rule * 2 + size] = took;
    this.ms[rule * 2 + size] += took;
    this.runs[rule * 2 + size]++;
    usage.ms[SIZES[size]] += took;
  }

  /** Remembers the expensive rules of this batch, and forgets those that are not. */
  keep(): void {
    const usage = usageOf(this.organizationId);
    const { rules: known } = usage;
    const now = Date.now();
    // Only a job that reached the ceiling itself, not one that ran under it since:
    // or the rules would be held back for as long as logs keep coming.
    if (this.spent() > organizationLimit.jobMs) usage.overAt = now;
    this.runs.forEach((ran, at) => {
      if (ran === 0) return;
      const { ms, runs } = this.usual(at);
      const key = `${SIZES[at % 2]} ${this.rules[at >> 1].id}`;
      const before = this.before[at];
      const slowest = this.slowest[at];
      const remember = slowest >= SPIKE_MS || this.ms[at] / ran > CHEAP_MS;
      if (ms / runs > CHEAP_MS) usage.cheap.delete(this.rules[at >> 1].id);
      else usage.cheap.add(this.rules[at >> 1].id);
      if (!remember && !before) return;
      // The past counts half, so that a rule that got quicker is seen to; but
      // only against a batch it really ran on, not one it was held back from.
      const past = ran >= JUDGED_RUNS ? 0.5 : 1;
      known.set(key, {
        ms: ms + (before?.ms ?? 0) * past,
        runs: runs + (before?.runs ?? 0) * past,
        peak: Math.max(slowest, before?.peak ?? 0),
        at: remember ? now : before!.at,
      });
    });
  }
}

/** A rule as the engine runs it. */
export type EngineRule = ParsedSigmaRule & {
  quiet?: boolean;
  projectId?: string | null;
  organizationId?: string;
  /** In test: what it finds is kept apart. */
  test?: boolean;
};

/** A value safe to store as JSON: long text cut, deep nesting dropped. */
function storable(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > MATCHED_VALUE_MAX ? value.slice(0, MATCHED_VALUE_MAX) : value;
  }
  if (typeof value !== 'object' || value === null || value instanceof Date) return value;
  if (depth >= MATCHED_DEPTH) return '...';
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => storable(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 100)
      .map(([k, v]) => [k, storable(v, depth + 1)])
  );
}

/** Told about a rule that could not be evaluated, or only in part. */
export type OnRuleError = (ruleId: string, message: string) => void;

export interface RuleErrorSummary {
  count: number;
  message: string;
  /** Held back since then, when that was already so before this batch. */
  heldSince?: Date;
}

/** One of the jobs a batch is spread over when its logs take long. */
export interface BatchPart {
  /** What the jobs before it used of the ceiling; after the evaluation, with this one. */
  spent?: number;
  /** Set by the evaluation when it stopped: the first log not judged. */
  next?: number;
}

/** Since when a rule is held back; a rule that was not for a while starts anew. */
function heldSince(usage: Usage, ruleId: string): number {
  const now = Date.now();
  const known = usage.held.get(ruleId);
  if (known && now - known.last < COSTLY_MARK_MS) {
    known.last = now;
    return known.since;
  }
  usage.held.set(ruleId, { since: now, last: now });
  return now;
}

/**
 * SigmaDetectionEngine - Orchestrate Sigma rule evaluation on log data
 *
 * Workflow:
 * 1. Load active Sigma rules from database
 * 2. Filter rules by logsource matching
 * 3. Evaluate detection logic for each rule
 * 4. Return matched rules
 */

export interface DetectionResult {
  matched: boolean;
  matchedRules: MatchedRule[];
}

export interface MatchedRule {
  sigmaRuleId: string;
  ruleTitle: string;
  ruleLevel: string;
  ruleTags?: string[];
  matchedAt: Date;
  matchedFields?: Record<string, any>; // Fields that triggered the match
  /** The rule is in its quiet period: record, but open nothing and notify nobody. */
  quiet?: boolean;
  /** The rule is in test: its detections are kept apart and count nowhere. */
  test?: boolean;
  /** Matched fields the log carries under another name, by the rule's name. */
  aliased?: Record<string, any>;
}

export interface LogEntry {
  service?: string;
  level?: string;
  message: string;
  metadata?: Record<string, any>;
  [key: string]: any;
}

export class SigmaDetectionEngine {
  /**
   * Evaluate a single log entry against all active Sigma rules
   */
  static async evaluateLog(
    logEntry: LogEntry,
    organizationId: string,
    projectId?: string
  ): Promise<DetectionResult> {
    // Step 1: Load active Sigma rules for this organization/project
    const [rules, resolver] = await Promise.all([
      this.loadActiveRules(organizationId, projectId),
      loadLogsourceResolver(organizationId, projectId),
    ]);

    if (rules.length === 0) {
      return { matched: false, matchedRules: [] };
    }

    // Step 2: Flatten log entry for field matching
    const flattenedLog = this.flattenLogEntry(logEntry);

    // Step 3: Evaluate each rule
    const matchedRules: MatchedRule[] = [];
    const mapped = resolver ? mappedLog(resolver, logEntry) : undefined;

    for (const rule of rules) {
      const matched = this.matchRule(rule, logEntry, flattenedLog, undefined, mapped);
      if (matched) matchedRules.push(matched);
    }

    return {
      matched: matchedRules.length > 0,
      matchedRules,
    };
  }

  /**
   * Flatten a log entry for field matching (public wrapper, no DB).
   */
  static flatten(log: LogEntry): Record<string, any> {
    return this.flattenLogEntry(log);
  }

  /**
   * Evaluate one rule against one log. Pure, no DB. Returns null when the
   * logsource does not match, the detection does not match, or evaluation
   * throws. Errors go to onError, so that they are counted and shown.
   *
   * `mapped` is given for a log of a mapped service. The rule is first run as
   * without any mapping, so that a mapping can only add matches.
   */
  static matchRule(
    rule: ParsedSigmaRule,
    log: LogEntry,
    flattened?: Record<string, any>,
    onError?: OnRuleError,
    mapped?: MappedLog,
    budget = newBudget()
  ): MatchedRule | null {
    try {
      // Nearly every rule stops here on nearly every log: keep it cheap.
      if (!mapped && !matchesLogsource(rule.logsource, log)) return null;

      const issues: string[] = [];
      let flat = flattened;
      const run = (context?: LogsourceContext): Record<string, any> | null => {
        if (!matchesLogsource(rule.logsource, log, context?.mappings)) return null;
        flat ??= this.flattenLogEntry(log);
        let view = flat;
        if (context) {
          view = mapped!.views.get(context) ?? viewOf(context, flat);
          mapped!.views.set(context, view);
        }
        const holds = withRegexScope((rule as EngineRule).organizationId, () =>
          SigmaConditionEvaluator.evaluateDetection(rule.detection, view, false, issues, budget)
        );
        return holds ? view : null;
      };

      let quiet = !!(rule as EngineRule).quiet;
      let view = run();
      let viaMapping = false;
      if (!view && mapped) {
        const { full, mature } = mapped.context;
        view = mature && run(mature);
        if (!view && full !== mature) {
          view = run(full);
          if (view) quiet = true;
        }
        viaMapping = !!view;
      }
      if (issues.length > 0) onError?.(rule.id, issues[0]);
      if (!view) return null;

      const matchedFields = this.extractMatchedFields(rule.detection, view);
      // Said on the detection itself: a filter might have excluded it.
      if (budget.unchecked) matchedFields['logtide.note'] = UNCHECKED_FILTER_NOTE;
      const aliased = viaMapping
        ? Object.fromEntries(
            Object.entries(matchedFields).filter(([field]) => SigmaFieldMatcher.getNestedField(flat!, field) === undefined)
          )
        : {};

      return {
        sigmaRuleId: rule.id,
        ruleTitle: rule.title,
        ruleLevel: rule.level || 'medium',
        ruleTags: rule.tags,
        matchedAt: new Date(),
        matchedFields,
        ...(Object.keys(aliased).length > 0 ? { aliased } : {}),
        ...(quiet ? { quiet: true } : {}),
        ...((rule as EngineRule).test ? { test: true } : {}),
      };
    } catch (error) {
      // Count or log the error, and let callers continue with other rules
      if (onError) {
        onError(rule.id, error instanceof Error ? error.message : String(error));
      } else {
        console.error(
          '[SigmaDetectionEngine] Error evaluating rule %s (%s):',
          rule.id,
          rule.title,
          error
        );
      }
      return null;
    }
  }

  /**
   * Build the LogEntry shape the ingestion trigger queues from a stored log.
   */
  static toLogEntry(record: StoredLogRecord): LogEntry & { id: string; trace_id?: string } {
    return {
      id: record.id,
      service: record.service,
      level: record.level,
      message: record.message,
      metadata: record.metadata as Record<string, any> | undefined,
      trace_id: record.traceId,
      time: record.time,
    };
  }

  /**
   * Load the Sigma rules that run, in production and in test
   */
  static async loadActiveRules(
    organizationId: string,
    projectId?: string
  ): Promise<EngineRule[]> {
    // What the organization tuned on synced rules: level and projects.
    const overrides = new Map(
      (
        await db
          .selectFrom('sigma_rule_overrides')
          .select(['sigma_rule_id', 'level', 'project_ids'])
          .where('organization_id', '=', organizationId)
          .execute()
      ).map((o) => [o.sigma_rule_id, o])
    );

    let query = db
      .selectFrom('sigma_rules')
      // What counts towards the size limits (organization-size.ts), and little else.
      .select([
        'id', 'project_id', 'title', 'description', 'level', 'status', 'logsource', 'detection', 'tags', 'state', 'quiet_until',
        'sigma_id', 'sigmahq_path', 'repository_id', 'conversion_status', 'support_version', 'support_problems',
        sql<boolean>`raw_yaml IS NOT NULL`.as('has_text'),
      ])
      .where('organization_id', '=', organizationId)
      .where('conversion_status', 'in', ['success', 'partial'])
      .where('state', 'in', RUNNING_STATES);

    // Filter by project if specified
    if (projectId) {
      // Rules of other projects that an override makes run here too.
      const scopedHere = [...overrides.values()]
        .filter((o) => o.project_ids?.includes(projectId))
        .map((o) => o.sigma_rule_id);
      query = query.where((eb) =>
        eb.or([
          eb('project_id', '=', projectId),
          eb('project_id', 'is', null), // Include org-wide rules
          ...(scopedHere.length > 0 ? [eb('id', 'in', scopedHere)] : []),
        ])
      );
    }

    const found = await query.execute();
    // An override that names projects replaces the rule's own scope.
    const rules = projectId
      ? found.filter((rule) => overrides.get(rule.id)?.project_ids?.includes(projectId) ?? true)
      : found;

    const now = Date.now();
    return rules.flatMap((rule) => {
      // A rule the upgrade pass has not reached yet behaves as the pass will leave it.
      // Only rules with a "success" or "partial" status are loaded here.
      // One rule that cannot even be read must not stop the others from loading.
      let upgrade: ReturnType<typeof planRuleUpgrade> | null = null;
      if (isStale(rule)) {
        try {
          // Whether it has a text of its own is all the plan needs to know of it here.
          upgrade = planRuleUpgrade({ ...rule, raw_yaml: rule.has_text ? 'title: kept' : null, conversion_status: rule.conversion_status ?? 'success' });
        } catch (error) {
          console.error('[SigmaDetectionEngine] Error checking rule %s:', rule.id, error);
        }
      }
      const quiet = upgrade
        ? upgrade.quiet
        : !!rule.quiet_until && new Date(rule.quiet_until).getTime() > now;
      // Too big to run at all, even while it waits to be switched off.
      if (upgrade?.support.problems.some((p) => p.code === 'too_large')) return [];
      let detection = (upgrade?.detection ?? rule.detection) as any;
      if (upgrade ? upgrade.ignoresCount : ignoresCount(rule.support_problems)) detection = withoutCount(detection);
      return [{
        id: rule.id,
        projectId: rule.project_id,
        organizationId,
        title: rule.title,
        description: rule.description || undefined,
        level: (overrides.get(rule.id)?.level || rule.level || 'medium') as 'informational' | 'low' | 'medium' | 'high' | 'critical',
        status: (rule.status || 'stable') as 'experimental' | 'test' | 'stable' | 'deprecated' | 'unsupported',
        logsource: rule.logsource as any,
        detection,
        tags: (rule as any).tags || undefined,
        ...(quiet ? { quiet: true } : {}),
        ...(rule.state === 'test' ? { test: true } : {}),
      }];
    });
  }

  /**
   * Flatten log entry to support nested field access
   */
  private static flattenLogEntry(logEntry: LogEntry): Record<string, any> {
    const flattened: Record<string, any> = {};

    // Add top-level fields
    Object.entries(logEntry).forEach(([key, value]) => {
      if (typeof value !== 'object' || value === null) {
        flattened[key] = value;
      }
    });

    // Flatten metadata
    if (logEntry.metadata && typeof logEntry.metadata === 'object') {
      this.flattenObject(logEntry.metadata, 'metadata', flattened);

      // Also add metadata fields at root level for easier matching
      Object.entries(logEntry.metadata).forEach(([key, value]) => {
        if (!(key in flattened)) {
          flattened[key] = value;
        }
      });
    }

    return flattened;
  }

  /**
   * Recursively flatten nested object
   */
  private static flattenObject(
    obj: Record<string, any>,
    prefix: string,
    result: Record<string, any>,
    depth: number = 0
  ): void {
    Object.entries(obj).forEach(([key, value]) => {
      const newKey = `${prefix}.${key}`;

      if (value && typeof value === 'object' && !Array.isArray(value) && depth < MAX_FLATTEN_DEPTH) {
        // Recursively flatten nested objects
        this.flattenObject(value, newKey, result, depth + 1);
      } else {
        // Add primitive or array value
        result[newKey] = value;
      }
    });
  }

  /**
   * Batch evaluate multiple logs. With `part` it may stop after a while, never
   * before one log is judged; the results then hold only the logs it judged.
   */
  static async evaluateBatch(
    logs: LogEntry[],
    organizationId: string,
    projectId?: string,
    errors?: Map<string, RuleErrorSummary>,
    part?: BatchPart
  ): Promise<Map<number, DetectionResult>> {
    const results = new Map<number, DetectionResult>();

    // Load rules, mappings and aliases once for the entire batch
    const [rules, resolver] = await Promise.all([
      this.loadActiveRules(organizationId, projectId),
      loadLogsourceResolver(organizationId, projectId),
    ]);

    if (rules.length === 0) {
      // No active rules, return empty results
      logs.forEach((_, index) => {
        results.set(index, { matched: false, matchedRules: [] });
      });
      return results;
    }

    const onError: OnRuleError | undefined =
      errors &&
      ((ruleId, message) => {
        const seen = errors.get(ruleId);
        if (seen) seen.count++;
        else errors.set(ruleId, { count: 1, message });
      });

    const onHeld = (ruleId: string, message: string, usage: Usage) => {
      const since = heldSince(usage, ruleId);
      onError?.(ruleId, message);
      const seen = errors?.get(ruleId);
      if (seen && since < startedAt) seen.heldSince ??= new Date(since);
    };

    const cost = new BatchCost(organizationId, rules, part?.spent);
    const startedAt = Date.now();
    const started = performance.now();
    let yielded = started;

    // Evaluate each log
    for (let i = 0; i < logs.length; i++) {
      const logEntry = logs[i];
      const matchedRules: MatchedRule[] = [];

      // One log that cannot be read must not cost the others their detections.
      try {
        const flattenedLog = this.flattenLogEntry(logEntry);
        const mapped = resolver ? mappedLog(resolver, logEntry) : undefined;
        const size = SIZES.indexOf(sizeOf(flattenedLog));
        cost.nextLog();
        const place = new Map<MatchedRule, number>();
        for (const r of cost.order) {
          const rule = rules[r];
          const usage = usageOf(organizationId);
          const held = cost.held(r, size, usage);
          if (held) {
            if (held === ORG_HELD_BACK) onHeld(rule.id, held, usage);
            else onError?.(rule.id, held);
            continue;
          }
          const started = performance.now();
          const budget = cost.trying ? newBudget(TRIAL_MS) : newBudget();
          // What a try that is cut short has to say is not an error of the rule.
          let said: string | undefined;
          const tell: OnRuleError | undefined = cost.trying ? (_id, message) => (said = message) : onError;
          const matched = this.matchRule(rule, logEntry, flattenedLog, tell, mapped, budget);
          const gaveUp = cost.trying && budget.exhausted;
          if (gaveUp) onHeld(rule.id, ORG_HELD_BACK, usage);
          else if (said) onError?.(rule.id, said);
          if (matched && !gaveUp) {
            matchedRules.push(matched);
            place.set(matched, r);
          }
          const now = performance.now();
          cost.add(r, size, now - started, usage, gaveUp);
          if (now - yielded > YIELD_AFTER_MS) {
            await new Promise((resolve) => setImmediate(resolve));
            yielded = performance.now();
          }
        }
        // As the rules are listed, whatever order they ran in.
        matchedRules.sort((x, y) => place.get(x)! - place.get(y)!);
      } catch (error) {
        console.error('[SigmaDetectionEngine] Error reading log %d of the batch:', i, error);
      }

      results.set(i, {
        matched: matchedRules.length > 0,
        matchedRules,
      });
      if (part && i + 1 < logs.length && performance.now() - started > organizationLimit.totalMs) {
        part.next = i + 1;
        break;
      }
    }

    cost.keep();
    if (part) part.spent = cost.spent();
    return results;
  }

  /**
   * The log fields the detection looks at, with their values, whatever the
   * modifiers on them and whether the selection is one map or a list of maps.
   */
  private static extractMatchedFields(
    detection: any,
    flattenedLog: Record<string, any>
  ): Record<string, any> {
    const matchedFields: Record<string, any> = {};

    try {
      for (const [name, selection] of Object.entries(detection)) {
        if (name === 'condition' || name === 'timeframe') continue;
        for (const map of ([] as unknown[]).concat(selection)) {
          if (typeof map !== 'object' || map === null) continue;
          for (const key of Object.keys(map)) {
            const { field } = parseFieldKey(key);
            // A field many maps ask about is read once.
            if (field === '' || Object.prototype.hasOwnProperty.call(matchedFields, field)) continue;
            const value = SigmaFieldMatcher.getNestedField(flattenedLog, field);
            if (value === undefined) continue;
            matchedFields[field] = storable(value);
          }
        }
      }
    } catch (error) {
      console.error('[SigmaDetectionEngine] Error extracting matched fields:', error);
    }

    return matchedFields;
  }
}
