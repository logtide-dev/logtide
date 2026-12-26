import yaml from 'js-yaml';
import { parseCondition, referencedSelections, selectionNames, type ConditionNode } from './condition-parser.js';
import { loadYaml } from './document-size.js';
import { readTime, type CorrelationRule } from './correlation.js';
import { SigmaFieldMatcher } from './field-matcher.js';
import { loadRules, type Explanation, type RuleSet, type SigmaEvent } from './rule-set.js';
import type { ParsedSigmaRule } from './types.js';

/**
 * Tests rules against sample events. The cases of `rule.yml` are in
 * `rule.test.yml` (or .yaml, or .json) next to it:
 *
 *     match:        # events the rule has to match
 *       - CommandLine: powershell -enc AAAA
 *     no_match:     # events it must not match
 *       - CommandLine: notepad
 *
 * For a file with several rules the same goes under `rules: { <rule id>: ... }`.
 * A correlation is about several events, so each of its cases is a list of
 * them, in order. An event without a time happens together with the one before.
 */
export interface SourceFile {
  path: string;
  text: string;
}

export interface CheckOptions {
  fields?: Record<string, string>;
  /** Path of the field with the time of an event, for correlations. "timestamp" by default. */
  time?: string;
  /** Rules this engine cannot evaluate do not make the check fail. */
  allowUnsupported?: boolean;
  /** Rules without cases make the check fail. */
  requireCases?: boolean;
}

export interface CaseResult {
  /** "match 1", "no_match 2": the list it is in and its place there. */
  name: string;
  ok: boolean;
  reason?: string;
}

export interface CheckedRule {
  id: string;
  title: string;
  cases: CaseResult[];
}

export interface CheckProblem {
  path: string;
  code: string;
  message: string;
  ruleId?: string;
  ruleTitle?: string;
  /** The rule is well written, but uses something this engine does not support. */
  unsupported: boolean;
}

export interface CheckReport {
  ok: boolean;
  /** Rules that can be evaluated. */
  rules: number;
  cases: number;
  failed: number;
  untested: number;
  unsupported: number;
  problems: CheckProblem[];
  files: Array<{ path: string; rules: CheckedRule[] }>;
}

const CASES = /\.test\.(ya?ml|json)$/i;
const RULES = /\.ya?ml$/i;
/** Problems of the file itself; any other is something not supported. */
const MISTAKES = new Set(['invalid_yaml', 'invalid_rule', 'duplicate_id', 'field_collision', 'invalid_cases', 'cases_without_rule', 'unknown_rule']);
const MAX_CASES_BYTES = 16 * 2 ** 20;

export const isRuleFile = (path: string) => RULES.test(path) && !CASES.test(path);
export const isCasesFile = (path: string) => CASES.test(path);

export function checkRules(files: readonly SourceFile[], options: CheckOptions = {}): CheckReport {
  const problems: CheckProblem[] = [];
  const checked: CheckReport['files'] = [];
  const cases = new Map(files.filter((f) => isCasesFile(f.path)).map((f) => [f.path.replace(CASES, ''), f]));
  const tell = (path: string, code: string, message: string, about: { ruleId?: string; ruleTitle?: string } = {}) =>
    problems.push({ path, code, message, ...about, unsupported: !MISTAKES.has(code) });

  // All together: a correlation can be about rules of other files.
  const sources = files.filter((f) => isRuleFile(f.path));
  const set = loadRules(
    sources.map((f) => f.text),
    { fields: options.fields }
  );
  const runner: Runner = { set, time: options.time ?? 'timestamp' };
  sources.forEach(({ path }, source) => {
    const reported = set.problems.filter((p) => p.source === source);
    for (const { code, message, ruleId, ruleTitle } of reported) {
      const other = code === 'duplicate_id' ? set.sourceOf(ruleId!) : undefined;
      const where = other === undefined || other === source ? message : `The id ${ruleId} is also used in ${sources[other].path}`;
      tell(path, code, where, { ruleId, ruleTitle });
    }
    const here = [...set.rules, ...set.correlations].filter((r) => set.sourceOf(r.id) === source);
    const base = path.replace(RULES, '');
    const file = cases.get(base);
    cases.delete(base);
    const unusable = new Set(reported.map((p) => p.ruleId));
    const wanted = file
      ? readCases(file, here, unusable, runner.time, (message) => tell(file.path, 'invalid_cases', message))
      : new Map<string, Cases>();
    checked.push({
      path,
      rules: here.map((rule) => ({ id: rule.id, title: rule.title, cases: runCases(runner, rule, wanted.get(rule.id)) })),
    });
  });
  for (const { path } of cases.values()) tell(path, 'cases_without_rule', 'There is no rule file with this name next to it');

  const rules = checked.flatMap((f) => f.rules);
  const results = rules.flatMap((r) => r.cases);
  const failed = results.filter((c) => !c.ok).length;
  const untested = rules.filter((r) => r.cases.length === 0).length;
  return {
    ok:
      failed === 0 &&
      problems.every((p) => p.unsupported && options.allowUnsupported) &&
      (untested === 0 || !options.requireCases),
    rules: rules.length,
    cases: results.length,
    failed,
    untested,
    unsupported: problems.filter((p) => p.unsupported).length,
    problems,
    files: checked,
  };
}

/** Each case is a list of events; one of them for a rule about single events. */
interface Cases {
  match: SigmaEvent[][];
  no_match: SigmaEvent[][];
}

type AnyRule = ParsedSigmaRule | CorrelationRule;

interface Runner {
  set: RuleSet;
  time: string;
}

const isCorrelation = (rule: AnyRule): rule is CorrelationRule => 'timespanMs' in rule;

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readCases(
  file: SourceFile,
  rules: AnyRule[],
  /** Rules of the file with a problem of their own. */
  unusable: Set<string | undefined>,
  time: string,
  tell: (message: string) => void
): Map<string, Cases> {
  const found = new Map<string, Cases>();
  let raw: unknown;
  try {
    // Without the timestamps of YAML: a time in a log is a text.
    raw = loadYaml(file.text, { maxWrittenBytes: MAX_CASES_BYTES, schema: yaml.CORE_SCHEMA });
  } catch (error) {
    tell(error instanceof Error ? error.message : String(error));
    return found;
  }
  const one = (value: unknown, where: string, rule: AnyRule | undefined): Cases | null => {
    if (!isMap(value) || Object.keys(value).length === 0) {
      tell(`${where} needs "match", "no_match" or both`);
      return null;
    }
    const cases: Cases = { match: [], no_match: [] };
    for (const [key, events] of Object.entries(value)) {
      if (key !== 'match' && key !== 'no_match') {
        tell(`${where} has "${key}": only "match" and "no_match" are known`);
        return null;
      }
      const several = rule !== undefined && isCorrelation(rule);
      const isCase = several ? (c: unknown) => Array.isArray(c) && c.length > 0 && c.every(isMap) : isMap;
      if (!Array.isArray(events) || !events.every(isCase)) {
        const what = several ? 'a list of lists of events: the rule is a correlation' : 'a list of events';
        tell(`"${key}" in ${where.toLowerCase()} must be ${what}`);
        return null;
      }
      const lists: SigmaEvent[][] = several ? events : events.map((event) => [event]);
      if (several) {
        const times = lists.flat().map((event) => SigmaFieldMatcher.getNestedField(event, time));
        const bad = times.find((t) => t !== undefined && readTime(t) === null);
        if (bad !== undefined) {
          tell(`${JSON.stringify(bad)} in "${time}" is not a time`);
          return null;
        }
      }
      cases[key] = lists;
    }
    return cases;
  };

  if (isMap(raw) && 'rules' in raw) {
    if (!isMap(raw.rules) || Object.keys(raw).length > 1) {
      tell('"rules" must be alone, with the cases of each rule under its id');
      return found;
    }
    for (const [id, value] of Object.entries(raw.rules)) {
      const rule = rules.find((r) => r.id === id);
      if (!rule && !unusable.has(id)) {
        tell(`There is no rule with id ${id} in the rule file`);
        continue;
      }
      const cases = rule && one(value, `The entry of rule ${id}`, rule);
      if (cases) found.set(id, cases);
    }
    return found;
  }
  if (rules.length + unusable.size > 1) {
    tell('The rule file has several rules: put the cases under "rules", by rule id');
    return found;
  }
  // The only rule has a problem of its own, already told.
  if (rules.length === 0 && unusable.size > 0) return found;
  const cases = one(raw, 'The file', rules[0]);
  if (cases && rules.length === 1) found.set(rules[0].id, cases);
  return found;
}

function runCases(runner: Runner, rule: AnyRule, cases: Cases | undefined): CaseResult[] {
  if (!cases) return [];
  const run = (kind: keyof Cases) =>
    cases[kind].map((events, i): CaseResult => {
      const reason = isCorrelation(rule)
        ? runSequence(runner, rule, events, kind === 'match')
        : runEvent(runner.set, rule, events[0], kind === 'match');
      const name = `${kind} ${i + 1}`;
      return reason === null ? { name, ok: true } : { name, ok: false, reason };
    });
  return [...run('match'), ...run('no_match')];
}

/** Why the case fails, or null. */
function runEvent(set: RuleSet, rule: ParsedSigmaRule, event: SigmaEvent, expected: boolean): string | null {
  const why = set.explain(event, rule.id);
  if (why.outcome === 'undecided') return `could not be decided: ${why.notes[0]}`;
  if ((why.outcome === 'match') === expected) return null;
  return expected ? whyNot(why) : whyMatched(set, event, rule);
}

function runSequence({ set, time }: Runner, rule: CorrelationRule, written: SigmaEvent[], expected: boolean): string | null {
  // Copies: one event repeated with a YAML alias is a single object.
  const events = written.map((event) => ({ ...event }));
  const start = Date.UTC(2026, 0, 1);
  const times = new Map<SigmaEvent, number>();
  let now = start;
  for (const event of events) {
    now = readTime(SigmaFieldMatcher.getNestedField(event, time)) ?? now;
    times.set(event, now);
  }
  // However far apart, every event of a case counts.
  const correlator = set.correlate({ time: (event) => times.get(event), maxLateMs: Number.MAX_SAFE_INTEGER });
  for (const [i, event] of events.entries()) {
    const { correlations, undecided } = correlator.push(event);
    if (undecided.length > 0) return `could not be decided on event ${i + 1}: ${undecided[0].reason}`;
    const hit = correlations.find((c) => c.rule.id === rule.id);
    if (!hit) continue;
    if (expected) return null;
    const group = Object.entries(hit.group).map(([field, value]) => `${field} ${shown(value)}`);
    return `fired on event ${i + 1}${group.length > 0 ? `, with ${group.join(', ')}` : ''}`;
  }
  if (!expected) return null;
  const about = set.rules.filter((r) => rule.rules.includes(r.id));
  const counts = about.map((r) => `${r.id} matched ${events.filter((e) => set.match(e).some((m) => m.rule === r)).length} of them`);
  return `did not fire on these ${events.length} events${counts.length > 0 ? `: ${counts.join(', ')}` : ''}`;
}

function whyMatched(set: RuleSet, event: SigmaEvent, rule: ParsedSigmaRule): string {
  const fields = Object.keys(set.match(event).find((m) => m.rule === rule)?.matchedFields ?? {});
  return fields.length > 0 ? `matched on ${fields.join(', ')}` : 'matched';
}

const shown = (value: unknown): string => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
};

function whyNot(why: Explanation): string {
  const negated = new Set(why.conditions.flatMap(({ condition }) => underNot(parseCondition(condition), why.rule.detection)));
  const missing = why.selections.filter((s) => s.result !== true && !negated.has(s.name));
  if (missing.length > 0) {
    const parts = missing.slice(0, 3).map(({ name, items }) => {
      const field = items.flatMap((item) => item.fields ?? []).find((f) => f.result !== true);
      if (!field) return `"${name}" is false`;
      const has = field.present ? `the event has ${shown(field.value)}` : `the event has no ${field.field}`;
      return `"${name}" is false (${field.key} wants ${shown(field.expected)}, ${has})`;
    });
    const more = missing.length > 3 ? `, and ${missing.length - 3} more` : '';
    return `did not match: ${parts.join(', ')}${more}`;
  }
  const parts = why.selections
    .filter((s) => s.result === true)
    .map(({ name, items }) => {
      const fields = items.filter((i) => i.result === true).flatMap((i) => (i.fields ?? []).map((f) => f.field));
      return `"${name}" is true${negated.has(name) && fields.length > 0 ? ` (${[...new Set(fields)].join(', ')})` : ''}`;
    });
  return `did not match: ${parts.join(', ')}`;
}

/** The selections that count against a match. */
function underNot(node: ConditionNode, detection: Record<string, unknown>): string[] {
  if (node.type === 'not') return referencedSelections(node.node, selectionNames(detection));
  return node.type === 'and' || node.type === 'or' ? node.nodes.flatMap((n) => underNot(n, detection)) : [];
}
