import yaml from 'js-yaml';
import { parseCondition, referencedSelections, selectionNames, type ConditionNode } from './condition-parser.js';
import { loadYaml } from './document-size.js';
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
 */
export interface SourceFile {
  path: string;
  text: string;
}

export interface CheckOptions {
  fields?: Record<string, string>;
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
const MISTAKES = new Set(['invalid_yaml', 'invalid_rule', 'duplicate_id', 'field_collision', 'invalid_cases', 'cases_without_rule']);
const MAX_CASES_BYTES = 16 * 2 ** 20;

export const isRuleFile = (path: string) => RULES.test(path) && !CASES.test(path);
export const isCasesFile = (path: string) => CASES.test(path);

export function checkRules(files: readonly SourceFile[], options: CheckOptions = {}): CheckReport {
  const problems: CheckProblem[] = [];
  const checked: CheckReport['files'] = [];
  const cases = new Map(files.filter((f) => isCasesFile(f.path)).map((f) => [f.path.replace(CASES, ''), f]));
  const idsSeen = new Map<string, string>();
  const tell = (path: string, code: string, message: string, about: { ruleId?: string; ruleTitle?: string } = {}) =>
    problems.push({ path, code, message, ...about, unsupported: !MISTAKES.has(code) });

  for (const { path, text } of files) {
    if (!isRuleFile(path)) continue;
    const set = loadRules(text, { fields: options.fields });
    for (const { code, message, ruleId, ruleTitle } of set.problems) tell(path, code, message, { ruleId, ruleTitle });
    for (const { id, title } of set.rules) {
      const other = idsSeen.get(id);
      if (other !== undefined) tell(path, 'duplicate_id', `The id ${id} is also used in ${other}`, { ruleId: id, ruleTitle: title });
      else idsSeen.set(id, path);
    }
    const base = path.replace(RULES, '');
    const source = cases.get(base);
    cases.delete(base);
    const wanted = source ? readCases(source, set, (message) => tell(source.path, 'invalid_cases', message)) : new Map();
    checked.push({
      path,
      rules: set.rules.map((rule) => ({ id: rule.id, title: rule.title, cases: runCases(set, rule, wanted.get(rule.id)) })),
    });
  }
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

interface Cases {
  match: SigmaEvent[];
  no_match: SigmaEvent[];
}

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readCases(file: SourceFile, set: RuleSet, tell: (message: string) => void): Map<string, Cases> {
  const found = new Map<string, Cases>();
  let raw: unknown;
  try {
    // Without the timestamps of YAML: a time in a log is a text.
    raw = loadYaml(file.text, { maxWrittenBytes: MAX_CASES_BYTES, schema: yaml.CORE_SCHEMA });
  } catch (error) {
    tell(error instanceof Error ? error.message : String(error));
    return found;
  }
  const one = (value: unknown, where: string): Cases | null => {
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
      if (!Array.isArray(events) || !events.every(isMap)) {
        tell(`"${key}" in ${where.toLowerCase()} must be a list of events`);
        return null;
      }
      cases[key] = events;
    }
    return cases;
  };

  if (isMap(raw) && 'rules' in raw) {
    const known = new Set([...set.rules.map((r) => r.id), ...set.problems.map((p) => p.ruleId)]);
    if (!isMap(raw.rules) || Object.keys(raw).length > 1) {
      tell('"rules" must be alone, with the cases of each rule under its id');
      return found;
    }
    for (const [id, value] of Object.entries(raw.rules)) {
      if (!known.has(id)) {
        tell(`There is no rule with id ${id} in the rule file`);
        continue;
      }
      const cases = one(value, `The entry of rule ${id}`);
      if (cases) found.set(id, cases);
    }
    return found;
  }
  const cases = one(raw, 'The file');
  if (!cases) return found;
  if (set.rules.length + new Set(set.problems.map((p) => p.ruleId)).size > 1) {
    tell('The rule file has several rules: put the cases under "rules", by rule id');
  } else if (set.rules.length === 1) {
    found.set(set.rules[0].id, cases);
  }
  return found;
}

function runCases(set: RuleSet, rule: ParsedSigmaRule, cases: Cases | undefined): CaseResult[] {
  if (!cases) return [];
  const run = (kind: keyof Cases) =>
    cases[kind].map((event, i): CaseResult => {
      const name = `${kind} ${i + 1}`;
      const why = set.explain(event, rule.id);
      if (why.outcome === 'undecided') return { name, ok: false, reason: `could not be decided: ${why.notes[0]}` };
      if ((why.outcome === 'match') === (kind === 'match')) return { name, ok: true };
      return { name, ok: false, reason: kind === 'match' ? whyNot(why) : whyMatched(set, event, rule) };
    });
  return [...run('match'), ...run('no_match')];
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
