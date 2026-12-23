import { CandidateIndex } from './candidate-index.js';
import { SigmaConditionEvaluator } from './condition-evaluator.js';
import { parseCondition, referencedSelections, selectionNames } from './condition-parser.js';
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

export interface RuleSet {
  /** The rules that are evaluated. */
  readonly rules: readonly ParsedSigmaRule[];
  /** Why a text or a rule was left out. */
  readonly problems: readonly RuleProblem[];
  /** Rules that are evaluated, but may not mean what they say. */
  readonly warnings: readonly RuleProblem[];
  /** The rules that match. Rules that ran out of time are left out: use evaluate() to see them. */
  match(event: SigmaEvent): RuleMatch[];
  evaluate(event: SigmaEvent): Evaluation;
  explain(event: SigmaEvent, ruleId: string): Explanation;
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
  scoped(() =>
    texts.forEach((text, source) => {
      for (const document of documents(text)) {
        const rule = read(document, options.fields, (problem) => problems.push({ source, ...problem }));
        if (!rule) continue;
        const about = { source, ruleId: rule.id, ruleTitle: rule.title };
        if (rules.has(rule.id)) {
          problems.push({ ...about, code: 'duplicate_id', message: 'Another rule with this id is already loaded' });
          continue;
        }
        rules.set(rule.id, rule);
        for (const message of valueWarnings(rule.detection)) warnings.push({ ...about, code: 'value_warning', message });
      }
    })
  );
  const list = [...rules.values()];
  const prepared = list.map((rule) => ({ rule, detection: listed(rule.detection), parts: undefined as Part[] | undefined }));
  const index = new CandidateIndex(prepared.map((p) => p.detection));

  const evaluate = (event: SigmaEvent): Evaluation =>
    scoped(() => {
      const view = viewOf(event);
      const matches: RuleMatch[] = [];
      const undecided: UndecidedRule[] = [];
      for (const position of index.candidates(view)) {
        const known = prepared[position];
        const { rule, detection } = known;
        const { result, notes } = judge(detection, view);
        if (result === null) undecided.push({ rule, reason: notes[0] });
        else if (result) {
          matches.push({ rule, matchedFields: matchedFields((known.parts ??= partsOf(detection)), view), ...(notes.length > 0 ? { notes } : {}) });
        }
      }
      return { matches, undecided };
    });

  return {
    rules: list,
    problems,
    warnings,
    evaluate,
    match: (event) => evaluate(event).matches,
    explain: (event, ruleId) =>
      scoped(() => {
        const rule = rules.get(ruleId);
        if (!rule) throw new Error(`No rule with id "${ruleId}" is loaded`);
        return explainRule(rule, viewOf(event));
      }),
  };
}

/** The documents of a YAML text that hold something. A line starting with "---" always separates two. */
function documents(text: string): string[] {
  return text.split(/^---(?=\s|$)/m).filter((part) => /^[^\S\n]*[^\s#]/m.test(part));
}

type Tell = (problem: Omit<RuleProblem, 'source'>) => void;

function read(text: string, fields: LoadOptions['fields'], tell: Tell): ParsedSigmaRule | null {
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
  // Correlation and filter documents have no detection: the support check names them.
  if (raw.correlation === undefined && raw.filter === undefined) {
    const { errors } = SigmaParser.validate(raw);
    for (const message of errors) tell({ ...about, code: 'invalid_rule', message });
    if (errors.length > 0) return null;
  }
  const rule = SigmaParser.normalize({ ...raw, ...(about.ruleId ? { id: about.ruleId } : {}) });
  const { supported, problems } = checkRuleSupport(rule);
  for (const problem of problems) tell({ ...about, ...problem });
  if (!supported) return null;
  if (!fields) return rule;

  const detection = renamed(rule.detection, fields);
  if (typeof detection === 'string') {
    tell({ ...about, code: 'field_collision', message: `Two conditions of one selection would both read "${detection}"` });
    return null;
  }
  return { ...rule, detection };
}

/** The detection with its fields renamed, or the key two conditions would share. */
function renamed(detection: Detection, fields: Record<string, string>): ParsedSigmaRule['detection'] | string {
  let collision: string | undefined;
  const map = (selection: unknown): unknown => {
    if (Array.isArray(selection)) return selection.map((item) => (isMap(item) ? map(item) : item));
    if (!isMap(selection)) return selection;
    const out: Detection = {};
    for (const [key, value] of Object.entries(selection)) {
      const { field } = parseFieldKey(key);
      const name = Object.prototype.hasOwnProperty.call(fields, field) ? fields[field] + key.slice(field.length) : key;
      if (Object.prototype.hasOwnProperty.call(out, name)) collision ??= name;
      out[name] = value;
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
              fields: Object.keys(item.map)
                .map((key) => parseFieldKey(key).field)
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
