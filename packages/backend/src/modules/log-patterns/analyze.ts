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
  previous: number;
}

/** Logs of the period per sampled log. */
const scaleOf = (period: PatternPeriod): number => (period.exact ? 1 : period.total / Math.max(1, period.logs.length));

function changeOf(
  a: number,
  b: number,
  sides: { scale: number; ms: number }[],
): LogPattern['change'] {
  // Sampled logs expected per unit of rate on each side.
  const [now, before] = sides.map((side) => side.ms / side.scale);
  const q = now / (now + before);
  if (b === 0) return a >= MIN_NEW_HITS && q ** a <= NEW_CHANCE ? { kind: 'new', ratio: null } : undefined;
  if (a === 0) return b >= MIN_NEW_HITS && (1 - q) ** b <= NEW_CHANCE ? { kind: 'gone', ratio: null } : undefined;
  if (a + b < MIN_PATTERN_HITS) return undefined;
  const ratio = a / now / (b / before);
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
    if (!tally) byId.set(id, (tally = { cluster: { ...cluster, members: [] }, current: [], previous: 0 }));
    for (const member of cluster.members) {
      tally.cluster.members.push(member);
      if (lines[member].current) tally.current.push(lines[member]);
      else tally.previous++;
    }
  }

  // What was not read at the deadline stays in Other, so shares are of the whole sample.
  const n = current.logs.length;
  const scale = scaleOf(current);
  const previousScale = previous ? scaleOf(previous) : 1;
  const total = current.exact ? current.logs.length : current.total;

  let status: NonNullable<PatternsResult['comparison']>['status'] | undefined;
  if (previous) {
    if (truncated) status = 'incomplete';
    else if (Math.min(total, previous.exact ? previous.logs.length : previous.total) < MIN_PERIOD_LOGS) {
      status = 'not_enough_data';
    } else status = 'ok';
  }
  const sides = previous
    ? [
        { scale, ms: current.to - current.from + 1 },
        { scale: previousScale, ms: previous.to - previous.from + 1 },
      ]
    : [];

  const listed = [...byId]
    .sort(
      ([a, x], [b, y]) =>
        y.current.length - x.current.length || y.previous - x.previous || (a < b ? -1 : 1),
    )
    .filter(([, tally]) => tally.current.length > 0 || status === 'ok');
  const kept = listed.slice(0, maxPatterns);
  // Example lines of each pattern, for telling whether a search also finds others.
  const samples = new Map<string, string[]>();
  for (const [, { cluster }] of kept) {
    let of = samples.get(cluster.service);
    if (!of) samples.set(cluster.service, (of = []));
    of.push(lines[cluster.members[0]].line.line);
  }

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

    const others = samples.get(cluster.service)!.filter((line) => line !== lines[cluster.members[0]].line.line);
    const search = buildPatternSearch({
      service: cluster.service,
      words: cluster.words,
      seps: cluster.seps,
      lines: members.map((m) => m.line.line),
      complete: members.every((m) => m.line.complete),
      others,
      engine,
    }, problemOf);
    const change = status === 'ok' ? changeOf(tally.current.length, tally.previous, sides) : undefined;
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
      ...(previous && status !== 'incomplete' ? { previousCount: Math.round(tally.previous * previousScale) } : {}),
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
    ...(previous
      ? {
          comparison: {
            status: status!,
            sampled: previous.logs.length,
            total: previous.exact ? previous.logs.length : previous.total,
            totalEstimated: previous.totalEstimated,
            from: new Date(previous.from).toISOString(),
            to: new Date(previous.to).toISOString(),
          },
        }
      : {}),
  };
}
