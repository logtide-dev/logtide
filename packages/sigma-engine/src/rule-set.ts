import { CandidateIndex } from './candidate-index.js';
import { SigmaConditionEvaluator } from './condition-evaluator.js';
import { parseCondition, referencedSelections, selectionNames } from './condition-parser.js';
import {
  baseOf,
  CorrelationState,
  readCorrelation,
  splitCount,
  type CorrelateOptions,
  type CorrelationMatch,
  type CorrelationRule,
  type CorrelationStats,
  type Source,
} from './correlation.js';
import { ComparisonBudgetError, SigmaFieldMatcher } from './field-matcher.js';
import { parseFieldKey } from './modifiers.js';
import { SigmaParser } from './parser.js';
import { withRegexScope } from './regex-guard.js';
import { checkRuleSupport, valueWarnings } from './support-check.js';
import type { ParsedSigmaRule, SigmaRule } from './types.js';

export type SigmaEvent = Record<string, unknown>;

export interface LoadOptions {
  /** Rule field name to the path of that field in your events, for example `{ CommandLine: 'process.command_line' }`. */
  fields?: Record<string, string>;
}

export interface RuleProblem {
  /** Position of the text in the list given to loadRules, 0 for a single text. */
  source: number;
  ruleId?: string;
  ruleTitle?: string;
  code: string;
  message: string;
  /** Where in the rule, for example `detection.selection.Image|nope`. */
  path?: string;
}

export interface RuleMatch {
  rule: ParsedSigmaRule;
  /** The fields that made the selections of the rule hold, with their values in the event. */
  matchedFields: Record<string, unknown>;
  /** What could not be checked on the way, such as a filter that ran out of time. */
  notes?: string[];
}

/** A rule that ran out of time on this event: neither a match nor a miss. */
export interface UndecidedRule {
  rule: ParsedSigmaRule;
  reason: string;
}

export interface Evaluation {
  matches: RuleMatch[];
  undecided: UndecidedRule[];
}

/** null: it could not be decided in time. */
export type Verdict = boolean | null;

export interface FieldExplanation {
  /** As written in the rule, modifiers included. */
  key: string;
  field: string;
  expected: unknown;
  present: boolean;
  value: unknown;
  result: Verdict;
}

/** One map of fields (all must hold), or a list of keywords (any must be found). */
export interface ItemExplanation {
  result: Verdict;
  fields?: FieldExplanation[];
  keywords?: unknown[];
}

export interface SelectionExplanation {
  name: string;
  result: Verdict;
  items: ItemExplanation[];
}

export interface Explanation {
  rule: ParsedSigmaRule;
  outcome: 'match' | 'no_match' | 'undecided';
  conditions: Array<{ condition: string; result: Verdict }>;
  /** The selections the conditions refer to. */
  selections: SelectionExplanation[];
  notes: string[];
}

/** Follows events over time. It holds what it needs in memory: keep one for as long as the events go on. */
export interface Correlator {
  /**
   * Takes the next event. Each correlation fires at most once per time span for
   * each group. Rules that only feed a correlation are not in `matches`.
   */
  push(event: SigmaEvent): Evaluation & { correlations: CorrelationMatch[] };
  readonly stats: Readonly<CorrelationStats>;
}

export interface RuleSet {
  /** The rules that are evaluated on each event. */
  readonly rules: readonly ParsedSigmaRule[];
  /** Rules about several events, count() included: only correlate() follows them. */
  readonly correlations: readonly CorrelationRule[];
  /** Why a text or a rule was left out. */
  readonly problems: readonly RuleProblem[];
  /** Rules that are evaluated, but may not mean what they say. */
  readonly warnings: readonly RuleProblem[];
  /** The rules that match. Rules that ran out of time are left out: use evaluate() to see them. */
  match(event: SigmaEvent): RuleMatch[];
  evaluate(event: SigmaEvent): Evaluation;
  explain(event: SigmaEvent, ruleId: string): Explanation;
  correlate(options: CorrelateOptions): Correlator;
  /** Position of the text a rule or correlation comes from. */
  sourceOf(ruleId: string): number | undefined;
}

type Detection = Record<string, any>;

let sets = 0;

/** Reads Sigma rules, one or more YAML texts with one or more documents each. */
export function loadRules(yaml: string | readonly string[], options: LoadOptions = {}): RuleSet {
  const rules = new Map<string, ParsedSigmaRule>();
  const problems: RuleProblem[] = [];
  const warnings: RuleProblem[] = [];
  const scope = `rule-set-${++sets}`;
  const scoped = <T>(work: () => T) => withRegexScope(scope, work);

  const texts = typeof yaml === 'string' ? [yaml] : yaml;
  const sources = new Map<string, number>();
  const bases = new Map<string, ParsedSigmaRule>();
  const pending: CorrelationRule[] = [];
  /** Whether a rule with this id may be loaded: the first one wins. */
  const claim = (id: string, about: Omit<RuleProblem, 'code' | 'message'>): boolean => {
    if (sources.has(id)) {
      problems.push({ ...about, code: 'duplicate_id', message: 'Another rule with this id is already loaded' });
      return false;
    }
    sources.set(id, about.source);
    return true;
  };
  scoped(() =>
    texts.forEach((text, source) => {
      for (const document of documents(text)) {
        const found = read(document, options.fields, (problem) => problems.push({ source, ...problem }));
        if (!found) continue;
        const { rule, correlation } = found;
        const { id, title } = (correlation ?? rule)!;
        const about = { source, ruleId: id, ruleTitle: title };
        if (!claim(id, about)) continue;
        if (rule) {
          for (const message of valueWarnings(rule.detection)) warnings.push({ ...about, code: 'value_warning', message });
        }
        if (correlation) {
          pending.push(correlation);
          if (rule) bases.set(baseOf(id), rule);
        } else {
          rules.set(id, rule!);
        }
      }
    })
  );
  const list = [...rules.values()];
  const named = new Map<string, string>();
  for (const { id, name } of [...list, ...pending]) if (typeof name === 'string' && !named.has(name)) named.set(name, id);
  const known = (id: string) => rules.has(id) || bases.has(id);
  const correlations = linked(pending, known, named, (rule, message) =>
    problems.push({ source: sources.get(rule.id)!, ruleId: rule.id, ruleTitle: rule.title, code: 'unknown_rule', message })
  );
  problems.sort((a, b) => a.source - b.source);

  const prepared = [...list.map((rule) => [rule.id, rule] as const), ...bases].map(([key, rule]) => ({
    key,
    rule,
    /** Only feeds an old count() rule: it says nothing by itself. */
    hidden: bases.has(key),
    detection: listed(rule.detection),
    parts: undefined as Part[] | undefined,
  }));
  const index = new CandidateIndex(prepared.map((p) => p.detection));

  /** `matched` is told every rule that matches, hidden ones included. */
  const evaluateView = (view: SigmaEvent, matched?: (key: string) => void): Evaluation =>
    scoped(() => {
      const matches: RuleMatch[] = [];
      const undecided: UndecidedRule[] = [];
      for (const position of index.candidates(view)) {
        const entry = prepared[position];
        const { rule, detection, hidden, key } = entry;
        if (hidden && !matched) continue;
        const { result, notes } = judge(detection, view);
        if (result === null) undecided.push({ rule, reason: notes[0] });
        if (!result) continue;
        matched?.(key);
        if (hidden) continue;
        const fields = matchedFields((entry.parts ??= partsOf(detection)), view);
        matches.push({ rule, matchedFields: fields, ...(notes.length > 0 ? { notes } : {}) });
      }
      return { matches, undecided };
    });
  const evaluate = (event: SigmaEvent) => evaluateView(viewOf(event));

  const path = (field: string) =>
    options.fields && Object.prototype.hasOwnProperty.call(options.fields, field) ? options.fields[field] : field;

  return {
    rules: list,
    correlations,
    problems,
    warnings,
    evaluate,
    match: (event) => evaluate(event).matches,
    explain: (event, ruleId) =>
      scoped(() => {
        const rule = rules.get(ruleId);
        if (!rule && correlations.some((c) => c.id === ruleId)) {
          throw new Error(`"${ruleId}" is a correlation: it is about several events, use correlate()`);
        }
        if (!rule) throw new Error(`No rule with id "${ruleId}" is loaded`);
        return explainRule(rule, viewOf(event));
      }),
    sourceOf: (ruleId) => (rules.has(ruleId) || correlations.some((c) => c.id === ruleId) ? sources.get(ruleId) : undefined),
    correlate: (settings) => {
      const nameOf = new Map([...named].map(([name, id]) => [id, name]));
      const state = new CorrelationState(correlations, (id) => nameOf.get(id), settings);
      const quiet = new Set(correlations.filter((c) => !c.generate).flatMap((c) => c.rules));
      for (const c of correlations) if (c.generate) for (const id of c.rules) quiet.delete(id);
      return {
        stats: state.stats,
        push: (event) => {
          const view = viewOf(event);
          const field: Source = (name) => SigmaFieldMatcher.getNestedField(view, path(name));
          const fed = new Map<string, Source>();
          const { matches, undecided } = evaluateView(view, (key) => fed.set(key, field));
          const time = typeof settings.time === 'function' ? settings.time(event) : SigmaFieldMatcher.getNestedField(view, settings.time);
          return {
            matches: matches.filter((m) => !quiet.has(m.rule.id)),
            undecided,
            correlations: fed.size > 0 && correlations.length > 0 ? state.add(time, fed) : [],
          };
        },
      };
    },
  };
}

/**
 * The correlations whose rules are all there, by id instead of by name, each
 * after the ones it is about.
 */
function linked(
  pending: CorrelationRule[],
  known: (id: string) => boolean,
  named: Map<string, string>,
  tell: (rule: CorrelationRule, message: string) => void
): CorrelationRule[] {
  const done = new Map<string, CorrelationRule>();
  const idOf = (reference: string) => (known(reference) || done.has(reference) ? reference : named.get(reference));
  const isThere = (reference: string) => {
    const id = idOf(reference);
    return id !== undefined && (known(id) || done.has(id));
  };
  let left = pending;
  for (let before = Infinity; left.length < before; ) {
    before = left.length;
    left = left.filter((rule) => {
      if (!rule.rules.every(isThere)) return true;
      done.set(rule.id, { ...rule, rules: rule.rules.map((r) => idOf(r)!) });
      return false;
    });
  }
  for (const rule of left) {
    const missing = rule.rules.filter((r) => !isThere(r));
    tell(rule, `The correlation is about ${missing.join(', ')}, which is not loaded, not supported, or depends on this rule`);
  }
  return [...done.values()];
}

/** The documents of a YAML text that hold something. A line starting with "---" always separates two. */
function documents(text: string): string[] {
  return text.split(/^---(?=\s|$)/m).filter((part) => /^[^\S\n]*[^\s#]/m.test(part));
}

type Tell = (problem: Omit<RuleProblem, 'source'>) => void;

/** A rule, a correlation, or both for the old count(). */
interface Loaded {
  rule?: ParsedSigmaRule;
  correlation?: CorrelationRule;
}

function read(text: string, fields: LoadOptions['fields'], tell: Tell): Loaded | null {
  let raw: SigmaRule;
  try {
    raw = SigmaParser.parseYaml(text);
  } catch (error) {
    tell({ code: 'invalid_yaml', message: error instanceof Error ? error.message : String(error) });
    return null;
  }
  const about = {
    ...(raw.id === undefined || raw.id === null ? {} : { ruleId: String(raw.id) }),
    ...(typeof raw.title === 'string' ? { ruleTitle: raw.title } : {}),
  };
  if (raw.correlation !== undefined) {
    const correlation = readCorrelation(raw, about.ruleId ?? SigmaParser.normalize(raw).id, (code, message) =>
      tell({ ...about, code, message })
    );
    return correlation && { correlation };
  }
  // Filter documents have no detection: the support check names them.
  if (raw.filter === undefined) {
    const { errors } = SigmaParser.validate(raw);
    for (const message of errors) tell({ ...about, code: 'invalid_rule', message });
    if (errors.length > 0) return null;
  }
  const whole = SigmaParser.normalize({ ...raw, ...(about.ruleId ? { id: about.ruleId } : {}) });
  const split = raw.filter === undefined ? splitCount(whole) : null;
  if (!split && raw.filter === undefined && ([] as unknown[]).concat(raw.detection.condition).some((c) => String(c).includes('|'))) {
    tell({
      ...about,
      code: 'aggregation',
      message: 'Of the aggregations only "count() > 5" or "count(field) by other >= 5" with a timeframe such as 5m is supported',
      path: 'detection.condition',
    });
    return null;
  }
  const rule = split?.base ?? whole;
  const correlation = split ? { correlation: split.correlation } : {};
  const { supported, problems } = checkRuleSupport(rule);
  for (const problem of problems) tell({ ...about, ...problem });
  if (!supported) return null;
  if (!fields) return { rule, ...correlation };

  const detection = renamed(rule.detection, fields);
  if (typeof detection === 'string') {
    tell({ ...about, code: 'field_collision', message: `Two conditions of one selection would both read "${detection}"` });
    return null;
  }
  return { rule: { ...rule, detection }, ...correlation };
}

/** The detection with its fields renamed, or the key two conditions would share. */
function renamed(detection: Detection, fields: Record<string, string>): ParsedSigmaRule['detection'] | string {
  let collision: string | undefined;
  const map = (selection: unknown): unknown => {
    if (Array.isArray(selection)) return selection.map((item) => (isMap(item) ? map(item) : item));
    if (!isMap(selection)) return selection;
    const out: Detection = {};
    for (const [key, value] of Object.entries(selection)) {
      const { field, fieldRef } = parseFieldKey(key);
      const called = (name: string) => (Object.prototype.hasOwnProperty.call(fields, name) ? fields[name] : name);
      const name = called(field) + key.slice(field.length);
      if (Object.prototype.hasOwnProperty.call(out, name)) collision ??= name;
      out[name] = !fieldRef ? value : Array.isArray(value) ? value.map((v) => called(String(v))) : called(String(value));
    }
    return out;
  };
  const names = new Set(selectionNames(detection));
  const result = Object.fromEntries(Object.entries(detection).map(([k, v]) => [k, names.has(k) ? map(v) : v]));
  return collision ?? (result as ParsedSigmaRule['detection']);
}

const isMap = (value: unknown): value is Detection => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The matcher keeps what it reads from an event for as long as the object
 * lives: a new one each time, so that an event may change between two calls.
 */
function viewOf(event: SigmaEvent): SigmaEvent {
  if (!isMap(event)) throw new TypeError('An event must be an object');
  return { ...event };
}

function judge(detection: Detection, event: SigmaEvent): { result: Verdict; notes: string[] } {
  const issues: string[] = [];
  let result: Verdict;
  try {
    result = SigmaConditionEvaluator.evaluateDetection(detection, event, false, issues);
    // Something that was not run may have hidden a match.
    if (!result && issues.length > 0) result = null;
  } catch (error) {
    if (!(error instanceof ComparisonBudgetError)) throw error;
    issues.push(error.message);
    result = null;
  }
  return { result, notes: [...new Set(issues)] };
}

/** One selection, or part of one, judged by the same engine as the whole rule. */
const holds = (selection: unknown, event: SigmaEvent) => judge({ part: selection, condition: 'part' }, event).result;

const conditionsOf = (detection: Detection): string[] => ([] as string[]).concat(detection.condition);

function usedSelections(detection: Detection): string[] {
  const names = selectionNames(detection);
  const used = new Set(conditionsOf(detection).flatMap((c) => referencedSelections(parseCondition(c), names)));
  return names.filter((name) => used.has(name));
}

/** The maps of a selection, and its keywords as one list. */
function itemsOf(selection: unknown): Array<{ map: Detection } | { keywords: unknown[] }> {
  if (!Array.isArray(selection)) return [{ map: selection as Detection }];
  const keywords = selection.filter((item) => !isMap(item));
  return [...selection.filter(isMap).map((map) => ({ map })), ...(keywords.length > 0 ? [{ keywords }] : [])];
}

/** One map of a selection, ready to be judged on its own. */
interface Part {
  detection: Detection;
  fields: string[];
}

const partsOf = (detection: Detection): Part[] =>
  usedSelections(detection).flatMap((name) =>
    itemsOf(detection[name]).flatMap((item) =>
      'map' in item
        ? [
            {
              detection: { part: item.map, condition: 'part' },
              fields: Object.entries(item.map)
                .flatMap(([key, value]) => {
                  const { field, fieldRef } = parseFieldKey(key);
                  return fieldRef ? [field, ...[value].flat().map(String)] : [field];
                })
                .filter((field) => field !== ''),
            },
          ]
        : []
    )
  );

function matchedFields(parts: Part[], event: SigmaEvent): Record<string, unknown> {
  const found: Record<string, unknown> = {};
  for (const { detection, fields } of parts) {
    if (fields.length === 0 || judge(detection, event).result !== true) continue;
    for (const field of fields) {
      const value = SigmaFieldMatcher.getNestedField(event, field);
      if (value !== undefined) found[field] = value;
    }
  }
  return found;
}

/** With every single value as a list of one: the matcher prepares a list once and keeps it. */
function listed(detection: Detection): Detection {
  const map = (selection: unknown): unknown => {
    if (Array.isArray(selection)) return selection.map((item) => (isMap(item) ? map(item) : item));
    if (!isMap(selection)) return selection;
    return Object.fromEntries(
      Object.entries(selection).map(([key, value]) => [key, Array.isArray(value) || parseFieldKey(key).exists ? value : [value]])
    );
  };
  const names = new Set(selectionNames(detection));
  return Object.fromEntries(Object.entries(detection).map(([k, v]) => [k, names.has(k) ? map(v) : v]));
}

function explainRule(rule: ParsedSigmaRule, event: SigmaEvent): Explanation {
  const { detection } = rule;
  const { result, notes } = judge(detection, event);
  return {
    rule,
    outcome: result === null ? 'undecided' : result ? 'match' : 'no_match',
    conditions: conditionsOf(detection).map((condition) => ({
      condition,
      result: judge({ ...detection, condition }, event).result,
    })),
    selections: usedSelections(detection).map((name) => ({
      name,
      result: holds(detection[name], event),
      items: itemsOf(detection[name]).map((item) =>
        'keywords' in item
          ? { result: holds(item.keywords, event), keywords: item.keywords }
          : {
              result: holds(item.map, event),
              fields: Object.entries(item.map).map(([key, expected]) => {
                const { field } = parseFieldKey(key);
                const value = field === '' ? undefined : SigmaFieldMatcher.getNestedField(event, field);
                return { key, field, expected, present: value !== undefined, value, result: holds({ [key]: expected }, event) };
              }),
            }
      ),
    })),
    notes,
  };
}
