// Groups the sampled logs into patterns, scales the sample to the period and
// compares two periods. Pure and CPU bound: it runs on a worker thread.
// Both periods are grouped together, so a pattern means the same in both.

import { createHash } from 'node:crypto';
import type { LogLevel } from '@logtide/shared';
import { Drain, type Cluster } from './drain.js';
import { normalizeMessage, type NormalizedLine } from './normalize.js';
import { engineRegexProblem } from '@logtide/reservoir';
import { buildPatternSearch, templateOf } from './search.js';
import type {
  LogPattern,
  PatternLog,
  PatternPeriod,
  PatternsInput,
  PatternsOptions,
  PatternsResult,
} from './types.js';

export const PATTERN_BUDGET_MS = 5_000;
export const MAX_PATTERNS = 500;
export const TREND_BUCKETS = 24;
/** Time for checking searches against the engine; patterns past it, the smallest, get a text search. */
const SEARCH_BUDGET_MS = 3_000;
const EXAMPLES = 3;

// Logs read from time windows come in clumps: a label needs the pattern in
// many windows, none holding much of it, and a difference well beyond how much
// it varies from window to window. What no window caught cannot be told apart
// from what is not there, so nothing is new or gone then.
const MIN_STRATA_HIT = 20;
const MAX_STRATUM_SHARE = 0.2;
/** Largest relative standard error for saying that nothing changed. */
const MAX_STEADY_ERROR = 0.15;

// A comparison is only shown when the data can carry it: enough logs in both
// periods and in the pattern, and a difference well beyond sampling noise.
const MIN_PERIOD_LOGS = 20;
const MIN_PATTERN_HITS = 20;
const MIN_NEW_HITS = 5;
const MIN_STEADY_HITS = 100;
const MIN_RATIO = 1.5;
const MIN_Z = 3;
/** A pattern missing from a sample is news when chance would hide it less often than this. */
const NEW_CHANCE = 0.001;

interface Line {
  log: PatternLog;
  line: NormalizedLine;
  current: boolean;
}

interface Tally {
  cluster: Cluster;
  current: Line[];
  previous: Line[];
}

/** Logs of the period per sampled log. */
const scaleOf = (period: PatternPeriod): number => (period.exact ? 1 : period.total / Math.max(1, period.logs.length));

/** One period of a comparison. */
interface Side {
  /** Sampled logs expected per unit of rate. */
  exposure: number;
  period: PatternPeriod;
}

function sideOf(period: PatternPeriod): Side {
  const ms = period.to - period.from + 1;
  const { windows, logs } = period;
  const rate = windows ? (windows.coverage * logs.length) / Math.max(1, windows.matched) : 1 / scaleOf(period);
  return { exposure: ms * rate, period };
}

/**
 * Relative variance of a pattern's count: from how it varies between the
 * windows when the period was read that way, else that of independent logs.
 * Undefined when the windows cannot carry a statement.
 */
function relativeVariance(lines: Line[], { period }: Side): number | undefined {
  const { windows, from, to } = period;
  const hits = lines.length;
  if (!windows) return 1 / hits;
  const span = to - from + 1;
  const strata = new Map<number, number>();
  for (const { log } of lines) {
    const at = Math.floor(((log.time - from) * windows.strata) / span);
    strata.set(at, (strata.get(at) ?? 0) + 1);
  }
  const most = Math.max(...strata.values());
  if (strata.size < MIN_STRATA_HIT || most > hits * MAX_STRATUM_SHARE) return undefined;
  const mean = hits / windows.strata;
  let squares = (windows.strata - strata.size) * mean * mean;
  for (const y of strata.values()) squares += (y - mean) ** 2;
  return ((1 - windows.coverage) * (windows.strata / (windows.strata - 1)) * squares) / (hits * hits);
}

function changeOf(current: Line[], previous: Line[], [now, before]: Side[]): LogPattern['change'] {
  const a = current.length;
  const b = previous.length;
  const ratio = a / now.exposure / (b / before.exposure);

  if (now.period.windows || before.period.windows) {
    if (a === 0 || b === 0 || a + b < MIN_PATTERN_HITS) return undefined;
    const va = relativeVariance(current, now);
    const vb = relativeVariance(previous, before);
    if (va === undefined || vb === undefined) return undefined;
    const error = Math.sqrt(va + vb);
    if (Math.abs(Math.log(ratio)) >= MIN_Z * error && (ratio >= MIN_RATIO || ratio <= 1 / MIN_RATIO)) {
      return { kind: ratio > 1 ? 'up' : 'down', ratio: round(ratio) };
    }
    const enough = a >= MIN_STEADY_HITS && b >= MIN_STEADY_HITS && error <= MAX_STEADY_ERROR;
    return enough ? { kind: 'steady', ratio: round(ratio) } : undefined;
  }

  const q = now.exposure / (now.exposure + before.exposure);
  if (b === 0) return a >= MIN_NEW_HITS && q ** a <= NEW_CHANCE ? { kind: 'new', ratio: null } : undefined;
  if (a === 0) return b >= MIN_NEW_HITS && (1 - q) ** b <= NEW_CHANCE ? { kind: 'gone', ratio: null } : undefined;
  if (a + b < MIN_PATTERN_HITS) return undefined;
  const z = Math.abs(a - q * (a + b)) / Math.sqrt((a + b) * q * (1 - q));
  if (z >= MIN_Z && (ratio >= MIN_RATIO || ratio <= 1 / MIN_RATIO)) {
    return { kind: ratio > 1 ? 'up' : 'down', ratio: round(ratio) };
  }
  return a >= MIN_STEADY_HITS && b >= MIN_STEADY_HITS ? { kind: 'steady', ratio: round(ratio) } : undefined;
}

const round = (value: number): number => Math.round(value * 100) / 100;

export function analyzePatterns(input: PatternsInput, options: PatternsOptions = {}): PatternsResult {
  const budgetMs = options.budgetMs ?? PATTERN_BUDGET_MS;
  const maxPatterns = options.maxPatterns ?? MAX_PATTERNS;
  const deadline = performance.now() + budgetMs;
  const { current, previous, engine } = input;

  // In id order, which is random: the result does not depend on how the
  // database returned the rows, and what is left out at the deadline is not
  // the oldest or the newest.
  const queue = [
    ...current.logs.map((log) => ({ log, current: true })),
    ...(previous?.logs ?? []).map((log) => ({ log, current: false })),
  ].sort((x, y) => (x.log.id < y.log.id ? -1 : x.log.id > y.log.id ? 1 : x.log.time - y.log.time));

  const drain = new Drain();
  const lines: Line[] = [];
  let truncated = false;
  for (let i = 0; i < queue.length; i++) {
    // At least the first block, so a result is never empty.
    if (i > 0 && i % 500 === 0 && performance.now() >= deadline) {
      truncated = true;
      break;
    }
    const { log, current: isCurrent } = queue[i];
    const line = { log, line: normalizeMessage(log.message), current: isCurrent };
    drain.add(log.service, line.line, lines.push(line) - 1);
  }

  // Two clusters can end with the same template: one pattern.
  const byId = new Map<string, Tally>();
  for (const cluster of drain.clusters) {
    const id = createHash('sha1')
      .update(`${cluster.service}\u0000${templateOf(cluster.words, cluster.seps)}`)
      .digest('hex')
      .slice(0, 16);
    let tally = byId.get(id);
    if (!tally) byId.set(id, (tally = { cluster: { ...cluster, members: [] }, current: [], previous: [] }));
    for (const member of cluster.members) {
      tally.cluster.members.push(member);
      if (lines[member].current) tally.current.push(lines[member]);
      else tally.previous.push(lines[member]);
    }
  }

  // What was not read at the deadline stays in Other, so shares are of the whole sample.
  const n = current.logs.length;
  const scale = scaleOf(current);
  const previousScale = previous ? scaleOf(previous) : 1;
  const total = current.exact ? current.logs.length : current.total;

  // A period with no log at all, read in full: a fact, whatever the other one holds.
  const silent = current.logs.length === 0 && total === 0;
  const windowed = current.windows !== undefined || previous?.windows !== undefined;
  const previousTotal = previous ? (previous.exact ? previous.logs.length : previous.total) : 0;

  let status: NonNullable<PatternsResult['comparison']>['status'] | undefined;
  if (previous) {
    if (truncated) status = 'incomplete';
    else if (previous.partial || previousTotal < MIN_PERIOD_LOGS || (!silent && total < MIN_PERIOD_LOGS)) {
      status = 'not_enough_data';
    } else status = 'ok';
  }
  const sides = previous ? [sideOf(current), sideOf(previous)] : [];

  const listed = [...byId]
    .sort(
      ([a, x], [b, y]) =>
        y.current.length - x.current.length || y.previous.length - x.previous.length || (a < b ? -1 : 1),
    )
    // A pattern with no log now is listed when its absence means something.
    .filter(([, tally]) => tally.current.length > 0 || silent || (status === 'ok' && !windowed));
  const kept = listed.slice(0, maxPatterns);
  // One message of each shape of each service, to tell whether a search finds
  // logs outside its pattern: every sampled log counts, not only the examples.
  const owner = new Map<number, string>();
  for (const [id, { cluster }] of byId) for (const member of cluster.members) owner.set(member, id);
  const shapes = new Map<string, Map<string, { message: string; id: string | undefined }>>();
  queue.forEach(({ log }, i) => {
    let of = shapes.get(log.service);
    if (!of) shapes.set(log.service, (of = new Map()));
    // `lines` and `queue` share their positions up to the deadline.
    const id = owner.get(i);
    of.set(`${id ?? ''}\u0000${log.message.replace(/\d+/g, '0')}`, { message: log.message, id });
  });

  const bucketMs = Math.max(1, (current.to - current.from + 1) / TREND_BUCKETS);
  const searchDeadline = performance.now() + SEARCH_BUDGET_MS;
  const problemOf: typeof engineRegexProblem = (of, regexes) =>
    performance.now() < searchDeadline ? engineRegexProblem(of, regexes) : 'no time left to check';
  const patterns = kept.map(([id, tally]): LogPattern => {
    const { cluster } = tally;
    const members = cluster.members.map((member) => lines[member]);
    const shown = tally.current.length > 0 ? tally.current : members;
    const count = Math.round(tally.current.length * scale);
    const levels: Record<string, number> = {};
    const trend = new Array<number>(TREND_BUCKETS).fill(0);
    for (const { log } of tally.current) {
      levels[log.level] = (levels[log.level] ?? 0) + 1;
      trend[Math.min(TREND_BUCKETS - 1, Math.max(0, Math.floor((log.time - current.from) / bucketMs)))]++;
    }
    for (const level of Object.keys(levels)) levels[level] = Math.round(levels[level] * scale);

    const findsOther = (matcher: RegExp): boolean => {
      let seen = 0;
      for (const shape of shapes.get(cluster.service)!.values()) {
        // Out of time: not known, so not claimed to be exact.
        if (++seen % 200 === 0 && performance.now() >= searchDeadline) return true;
        if (shape.id !== id && matcher.test(shape.message)) return true;
      }
      return false;
    };
    const search = buildPatternSearch({
      service: cluster.service,
      words: cluster.words,
      seps: cluster.seps,
      lines: members.map((m) => m.line.line),
      complete: members.every((m) => m.line.complete),
      findsOther,
      engine,
    }, problemOf);
    let change = status === 'ok' ? changeOf(tally.current, tally.previous, sides) : undefined;
    if (status === 'ok' && silent) change = { kind: 'gone', ratio: null };
    return {
      id,
      template: templateOf(cluster.words, cluster.seps),
      service: cluster.service,
      count,
      share: n === 0 ? 0 : tally.current.length / n,
      sampled: tally.current.length,
      levels: levels as Partial<Record<LogLevel, number>>,
      examples: [...new Set(shown.map((m) => m.log.message))].slice(0, EXAMPLES),
      trend: trend.map((value) => Math.round(value * scale)),
      ...search,
      ...(change ? { change } : {}),
      // Nothing in the windows of the other period is not zero there.
      ...(previous && status !== 'incomplete' && (tally.previous.length > 0 || !previous.windows)
        ? { previousCount: Math.round(tally.previous.length * previousScale) }
        : {}),
    };
  });

  const inPatterns = kept.reduce((sum, [, tally]) => sum + tally.current.length, 0);
  const rest = n - inPatterns;
  return {
    patterns,
    other: rest > 0
      ? { count: total - patterns.reduce((sum, p) => sum + p.count, 0), share: rest / n }
      : null,
    sampled: n,
    total,
    exact: current.exact,
    totalEstimated: current.totalEstimated,
    truncated,
    windowed: current.windows !== undefined,
    ...(previous
      ? {
          comparison: {
            status: status!,
            sampled: previous.logs.length,
            total: previousTotal,
            totalEstimated: previous.totalEstimated,
            exact: previous.exact,
            windowed,
            partial: previous.partial === true,
            from: new Date(previous.from).toISOString(),
            to: new Date(previous.to).toISOString(),
          },
        }
      : {}),
  };
}
