import { normalizeTactic, type Severity } from '@logtide/shared';
import { ipMatcher, userKey } from '../detectors/travel/places.js';
import type { Contribution, EntityGroup, EntityType, RiskScore, ScoredDetection } from './types.js';

export const POINTS: Record<Severity, number> = {
  informational: 1,
  low: 6,
  medium: 15,
  high: 40,
  critical: 100,
};
export const OPEN_THRESHOLD = 100;
export const HALF_LIFE_HOURS = 24;
export const MAX_AGE_HOURS = 168;
const HOUR_MS = 3_600_000;
/** All the file changes below high count as this one rule (see history.ts)... */
export const FILE_CHANGE_RULE = 'wazuh-file-change';
/** ...and add at most this much, however many files a package update touches. */
export const FILE_CHANGE_CAP = 50;

/** How far back `scoreAt` needs the detections: 7 days counted, 7 more to number the repeats. */
export const HISTORY_HOURS = 2 * MAX_AGE_HOURS;

interface Numbered {
  detection: ScoredDetection;
  time: number;
  repeat: number;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const oldestFirst = (a: Numbered, b: Numbered) =>
  a.time - b.time ||
  POINTS[b.detection.severity] - POINTS[a.detection.severity] ||
  byText(a.detection.id, b.detection.id);

/**
 * How many tactics can be given each to a rule of its own (a maximum matching
 * of rules and tactics). One rule counts once, however many it names, and so
 * do many rules naming the same one.
 */
function separateTactics(ruleTactics: Map<string, Set<string>>): number {
  const owner = new Map<string, string>();
  const place = (rule: string, tried: Set<string>): boolean => {
    for (const tactic of ruleTactics.get(rule)!) {
      if (tried.has(tactic)) continue;
      tried.add(tactic);
      const current = owner.get(tactic);
      if (current === undefined || place(current, tried)) {
        owner.set(tactic, rule);
        return true;
      }
    }
    return false;
  };
  for (const rule of ruleTactics.keys()) place(rule, new Set());
  return owner.size;
}

/**
 * Score of one entity at a moment, from its stored detections of the last
 * HISTORY_HOURS.
 *
 * - a detection counts from its own time, never later than when it was stored,
 *   for 7 days; its points halve every 24 hours, in steps of one hour of age
 * - a reset removes what had been recorded by then
 * - the n-th detection of a rule counts 1/n, where n counts that rule's
 *   detections in the 7 days up to and including it, by their time (not by
 *   arrival); false positives keep their number and count nothing, so marking
 *   one never raises the others
 *
 * Without a new detection the score can only go down. The number of a
 * detection is fixed by the ones before it, not by the moment asked, so time
 * only lowers a term (decay) or removes it (expiry), and the tactic multiplier
 * can only shrink. So a threshold is only ever crossed upward when a detection
 * arrives, and there is no future moment for the caller to schedule.
 */
export function scoreAt(detections: ScoredDetection[], at: Date, resets: Date[]): RiskScore {
  const now = at.getTime();
  const reset = resets.reduce((last, r) => (r.getTime() <= now ? Math.max(last, r.getTime()) : last), -Infinity);

  const rules = new Map<string, Numbered[]>();
  const seen = new Set<string>();
  for (const detection of detections) {
    const recorded = detection.recordedAt.getTime();
    const time = Math.min(detection.occurredAt.getTime(), recorded);
    if (recorded <= reset || !(time <= now) || seen.has(detection.id)) continue;
    seen.add(detection.id);
    const list = rules.get(detection.ruleId) ?? [];
    list.push({ detection, time, repeat: 0 });
    rules.set(detection.ruleId, list);
  }

  const tactics = new Set<string>();
  /** What each rule brings to the tactic bonus. */
  const ruleTactics = new Map<string, Set<string>>();
  const counted: { numbered: Numbered; value: number }[] = [];
  // Fixed order of rules and repeats, so that the float sum never varies.
  for (const ruleId of [...rules.keys()].sort(byText)) {
    const list = rules.get(ruleId)!.sort(oldestFirst);
    let first = 0;
    list.forEach((numbered, i) => {
      while (numbered.time - list[first].time > MAX_AGE_HOURS * HOUR_MS) first++;
      numbered.repeat = i - first + 1;
      const { detection, time } = numbered;
      if (detection.falsePositive || now - time > MAX_AGE_HOURS * HOUR_MS) return;
      const decay = 0.5 ** (Math.floor((now - time) / HOUR_MS) / HALF_LIFE_HOURS);
      counted.push({ numbered, value: POINTS[detection.severity] * decay });
      for (const raw of detection.tactics) {
        // "Defense Evasion" and "stealth" are one tactic, and count once.
        const tactic = normalizeTactic(raw) ?? raw.trim().toLowerCase();
        tactics.add(tactic);
        // An informational detection is context: it earns no bonus.
        if (detection.severity === 'informational') continue;
        ruleTactics.set(ruleId, (ruleTactics.get(ruleId) ?? new Set()).add(tactic));
      }
    });
  }

  const multiplier = Math.min(2, 1 + 0.25 * Math.max(0, separateTactics(ruleTactics) - 1));

  const terms = counted.map(({ numbered, value }) => ({
    numbered,
    exact: (value / numbered.repeat) * multiplier,
  }));
  const files = terms.filter((t) => t.numbered.detection.ruleId === FILE_CHANGE_RULE);
  const fromFiles = files.reduce((sum, t) => sum + t.exact, 0);
  if (fromFiles > FILE_CHANGE_CAP) for (const t of files) t.exact *= FILE_CHANGE_CAP / fromFiles;

  // Rounded down, so that a score shown as 100 has really reached 100. The
  // epsilon absorbs float noise on exact sums.
  const score = Math.floor(terms.reduce((sum, t) => sum + t.exact, 0) + 1e-9);
  const points = terms.map((t) => Math.floor(t.exact));
  const spare = score - points.reduce((sum, p) => sum + p, 0);
  terms
    .map((t, i) => ({ i, rest: t.exact - points[i] }))
    .sort((a, b) => b.rest - a.rest || a.i - b.i)
    .slice(0, spare)
    .forEach(({ i }) => points[i]++);

  const contributions: Contribution[] = terms
    .map((t, i) => ({ ...t, points: points[i] }))
    .sort((a, b) => b.exact - a.exact || oldestFirst(a.numbered, b.numbered))
    .map(({ numbered, points }) => ({
      detectionId: numbered.detection.id,
      ruleId: numbered.detection.ruleId,
      severity: numbered.detection.severity,
      at: new Date(numbered.time),
      repeat: numbered.repeat,
      points,
    }));

  return { score, tactics: [...tactics].sort(byText), multiplier, contributions };
}

/**
 * Whether the entity should have an open incident now, and why.
 *
 * Kept apart from the score: a critical detection opens whenever it is
 * recorded, however late, as long as it still counts (7 days, after the latest
 * reset, not a false positive), although its decayed points are under 100. A
 * group threshold above 100 asks for more than one critical, and is respected.
 *
 * It keeps answering yes until a reset, so the caller opens only when the
 * entity has no open incident, and otherwise adds to that one.
 */
export function opensNow(
  detections: ScoredDetection[],
  at: Date,
  resets: Date[],
  threshold = OPEN_THRESHOLD,
): 'score' | 'critical' | null {
  const { score, contributions } = scoreAt(detections, at, resets);
  if (score >= threshold) return 'score';
  const critical = threshold <= POINTS.critical && contributions.some((c) => c.severity === 'critical');
  return critical ? 'critical' : null;
}

/**
 * Whether a text fits a pattern cut at its `*`: the first and last piece are
 * anchored, the others are found from left to right. Its time grows with the
 * length of the two, whatever the pattern.
 */
function fits(text: string, pieces: string[]): boolean {
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  const end = text.length - last.length;
  if (end < first.length || !text.startsWith(first) || !text.endsWith(last)) return false;
  let from = first.length;
  for (let i = 1; i < pieces.length - 1; i++) {
    const found = text.indexOf(pieces[i], from);
    if (found < 0 || found + pieces[i].length > end) return false;
    from = found + pieces[i].length;
  }
  return true;
}

/**
 * The members of a group, prepared once: exact values, patterns with `*`, and
 * for IPs addresses or CIDR ranges.
 */
export function compileMembers(type: EntityType, members: string[]): (value: string) => boolean {
  const normal = (s: string) => (type === 'user' ? userKey(s) : s.trim().toLowerCase());
  const patterns = members.filter((m) => m.includes('*')).map((m) => normal(m).split('*'));
  const plain = members.filter((m) => !m.includes('*'));
  const inRanges = type === 'ip' ? ipMatcher(plain) : null;
  const names = new Set(type === 'ip' ? [] : plain.map(normal));
  return (value) => {
    if (inRanges?.(value)) return true;
    const text = normal(value);
    return names.has(text) || patterns.some((pieces) => fits(text, pieces));
  };
}

/** The lowest threshold among the groups of the entity, 100 when it is in none. */
export function thresholdFor(type: EntityType, value: string, groups: EntityGroup[]): number {
  const own = groups
    .filter((g) => g.entityType === type && compileMembers(type, g.members)(value))
    .map((g) => g.threshold);
  return own.length ? Math.min(...own) : OPEN_THRESHOLD;
}

/** Detections of one rule, severity and hour of age, already numbered and summed by the database. */
export interface GroupedTerm {
  ruleId: string;
  severity: Severity;
  /** Whole hours between the time of the detections and the moment asked. */
  ageHours: number;
  /** Sum of 1/n over the detections of the term, n being their number in their rule. */
  inverse: number;
  tactics: string[];
}

/**
 * The same score as `scoreAt`, from terms instead of detections. The caller
 * numbers the repeats, leaves out what does not count and only passes terms
 * younger than 7 days; points, decay, tactics and rounding are decided here.
 */
export function scoreOfTerms(terms: GroupedTerm[]): Pick<RiskScore, 'score' | 'tactics' | 'multiplier'> {
  const tactics = new Set<string>();
  const ruleTactics = new Map<string, Set<string>>();
  let sum = 0;
  let fromFiles = 0;
  for (const term of [...terms].sort((a, b) => byText(a.ruleId, b.ruleId) || a.ageHours - b.ageHours)) {
    const value = POINTS[term.severity] * 0.5 ** (term.ageHours / HALF_LIFE_HOURS) * term.inverse;
    if (term.ruleId === FILE_CHANGE_RULE) fromFiles += value;
    else sum += value;
    for (const raw of term.tactics) {
      const tactic = normalizeTactic(raw) ?? raw.trim().toLowerCase();
      tactics.add(tactic);
      if (term.severity === 'informational') continue;
      ruleTactics.set(term.ruleId, (ruleTactics.get(term.ruleId) ?? new Set()).add(tactic));
    }
  }
  const multiplier = Math.min(2, 1 + 0.25 * Math.max(0, separateTactics(ruleTactics) - 1));
  const total = sum * multiplier + Math.min(FILE_CHANGE_CAP, fromFiles * multiplier);
  return { score: Math.floor(total + 1e-9), tactics: [...tactics].sort(byText), multiplier };
}
