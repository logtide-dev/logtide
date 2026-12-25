/**
 * The one static check that says whether the engine can evaluate a rule as the
 * Sigma specification says. Validation, import, editing, synchronization,
 * detection packs, preview and enabling all go through it.
 */

import {
  parseCondition,
  referencedSelections,
  selectionNames,
  selectionsMatching,
  resolveSelectionName,
  SigmaConditionError,
  type ConditionNode,
} from './condition-parser.js';
import { parseFieldKey, type ParsedKey } from './modifiers.js';
import { boundedRegexCompiles } from './regex-guard.js';
import { isAcceptable } from './regex-shape.js';
import { MAX_REGEX_PATTERN_LENGTH, pcreOnlyConstruct, splitInlineFlags } from './regex-source.js';
import { SigmaFieldMatcher, MAX_ENCODED_DASHES } from './field-matcher.js';
import { literalText, tokenize, tooLongToMatch, MAX_WILDCARD_VALUE, WINDASH_CHARS } from './value-pattern.js';
import type { ParsedSigmaRule } from './types.js';

/** Raise when the check or the engine changes, so stored rules are checked again. */
export const SUPPORT_VERSION = 1;

/** What one rule may hold. The largest SigmaHQ rules are well below. */
const MAX_VALUES = 20_000;
const MAX_REGEXES = 500;
const MAX_SELECTIONS = 500;
const MAX_CONDITIONS = 50;

/**
 * Whether a detection is too big to check or run. Stops counting as soon as it
 * is, so that shared (aliased) structures cost no more than the limit.
 */
export function isTooLarge(detection: unknown): boolean {
  if (!detection || typeof detection !== 'object') return false;
  const block = detection as Record<string, unknown>;
  if (Object.keys(block).length > MAX_SELECTIONS) return true;
  if (Array.isArray(block.condition) && block.condition.length > MAX_CONDITIONS) return true;

  let values = 0;
  const regexes = new Set<string>();
  const walk = (node: unknown, key: string, depth: number): boolean => {
    if (node === null || typeof node !== 'object') {
      if (key.includes('|re') && typeof node === 'string') regexes.add(node);
      return ++values > MAX_VALUES || regexes.size > MAX_REGEXES;
    }
    if (depth > 8) return true;
    if (Array.isArray(node)) return node.some((item) => walk(item, key, depth + 1));
    return Object.entries(node).some(([name, item]) => walk(item, name, depth + 1));
  };
  return Object.entries(block).some(([name, value]) => name !== 'condition' && walk(value, name, 0));
}

export interface SupportProblem {
  code: string;
  message: string;
  path: string;
}

export interface SupportResult {
  supported: boolean;
  problems: SupportProblem[];
}

type Report = (code: string, message: string, path: string) => void;

export function checkRuleSupport(rule: ParsedSigmaRule): SupportResult {
  const problems: SupportProblem[] = [];
  const report: Report = (code, message, path) => {
    if (!problems.some((p) => p.code === code && p.path === path)) problems.push({ code, message, path });
  };

  if (rule.correlation !== undefined) {
    report('correlation', 'Sigma correlation rules are not supported yet', 'correlation');
  } else if (rule.filter !== undefined) {
    report('sigma_filter', 'Sigma filter rules are not supported yet', 'filter');
  } else if (isTooLarge(rule.detection)) {
    report('too_large', 'The rule has too many selections, values or regular expressions', 'detection');
  } else {
    checkDetection(rule.detection as unknown, report);
  }
  return { supported: problems.length === 0, problems };
}

function checkDetection(detection: unknown, report: Report): void {
  if (!detection || typeof detection !== 'object' || Array.isArray(detection)) {
    report('invalid_selection', 'The rule has no detection section', 'detection');
    return;
  }
  const block = detection as Record<string, unknown>;
  if (block.timeframe !== undefined) {
    report('timeframe', 'Time windows (timeframe) are not supported: every log is checked on its own', 'detection.timeframe');
  }

  const conditions: unknown[] = ([] as unknown[]).concat(block.condition ?? []);
  if (conditions.length === 0 || conditions.some((c) => typeof c !== 'string' || c.trim() === '')) {
    report('condition_missing', 'The detection has no condition', 'detection.condition');
    return;
  }

  const names = selectionNames(block);
  const used = new Set<string>();
  for (const condition of conditions as string[]) {
    let tree: ConditionNode;
    try {
      tree = parseCondition(condition);
    } catch (error) {
      if (!(error instanceof SigmaConditionError)) throw error;
      report(error.code, error.message, 'detection.condition');
      continue;
    }
    checkReferences(tree, names, report);
    for (const name of referencedSelections(tree, names)) used.add(name);
  }

  // Selections the condition never uses cannot change the result.
  for (const name of used) checkSelection(block[name], `detection.${name}`, report);
}

function checkReferences(node: ConditionNode, names: string[], report: Report): void {
  switch (node.type) {
    case 'selection':
      if (resolveSelectionName(node.name, names) === null) {
        report('unknown_selection', `The condition uses "${node.name}", which is not defined`, 'detection.condition');
      }
      return;
    case 'of':
      if (selectionsMatching(node.pattern, names).length === 0) {
        report('unknown_selection', `No selection matches "${node.pattern}"`, 'detection.condition');
      }
      return;
    case 'not':
      checkReferences(node.node, names, report);
      return;
    default:
      for (const child of node.nodes) checkReferences(child, names, report);
  }
}

const isScalar = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

function checkSelection(selection: unknown, path: string, report: Report): void {
  const empty = () => report('invalid_selection', 'The selection is empty', path);

  if (Array.isArray(selection)) {
    if (selection.length === 0) return empty();
    const maps = selection.filter((item) => typeof item === 'object' && item !== null);
    if (maps.length === 0) {
      if (!selection.every(isScalar)) report('invalid_value', 'Keywords must be text or numbers', path);
      else selection.forEach((v) => checkValue(v, parseFieldKey(''), path, report));
    } else if (maps.length !== selection.length) {
      report('invalid_selection', 'A list cannot mix keywords and field maps', path);
    } else {
      maps.forEach((map, i) => checkMap(map as Record<string, unknown>, `${path}[${i}]`, report));
    }
    return;
  }

  if (typeof selection !== 'object' || selection === null) {
    report('invalid_selection', 'A selection must be a map of fields or a list', path);
    return;
  }
  checkMap(selection as Record<string, unknown>, path, report);
}

function checkMap(map: Record<string, unknown>, path: string, report: Report): void {
  if (Array.isArray(map) || Object.keys(map).length === 0) {
    report('invalid_selection', 'The selection is empty', path);
    return;
  }
  for (const [name, value] of Object.entries(map)) {
    const where = `${path}.${name}`;
    const key = parseFieldKey(name);
    for (const problem of key.problems) report(problem.code, problem.message, where);
    if (key.problems.length > 0) continue;

    if (Array.isArray(value)) {
      if (value.length === 0) report('invalid_value', 'The list of values is empty', where);
      else if (key.exists) report('invalid_value', '|exists takes true or false', where);
      else if (value.includes(null)) report('invalid_value', 'null cannot be part of a list of values', where);
      else value.forEach((v) => checkValue(v, key, where, report));
    } else {
      checkValue(value, key, where, report);
    }
  }
}

function checkValue(value: unknown, key: ParsedKey, path: string, report: Report): void {
  const invalid = (message: string) => report('invalid_value', message, path);

  if (key.exists) {
    if (typeof value !== 'boolean') invalid('|exists takes true or false');
    return;
  }
  if (key.fieldRef) {
    if (typeof value !== 'string' || value === '') invalid('|fieldref takes the name of another field');
    return;
  }
  if (value === null) {
    if (key.field === '' || key.comparator || key.encodings.length > 0) invalid('null can only be a plain field value');
    return;
  }
  if (!isScalar(value)) {
    invalid('A value must be text, a number, true, false or null');
    return;
  }

  switch (key.comparator) {
    case 're':
      checkRegex(String(value), key, path, report);
      return;
    case 'cidr':
      if (!SigmaFieldMatcher.cidrList(String(value))) {
        report('invalid_cidr', `"${String(value)}" is not a valid IPv4 or IPv6 range`, path);
      }
      return;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      if (String(value).trim() === '' || Number.isNaN(Number(value))) invalid(`|${key.comparator} needs a number`);
      return;
    default:
      break;
  }

  if (key.encodings.length === 0 && tooLongToMatch(String(value))) {
    report('value_too_long', `A value with wildcards is longer than ${MAX_WILDCARD_VALUE} characters`, path);
    return;
  }

  if (key.encodings.length > 0) {
    const text = literalText(String(value));
    if (text === null) {
      invalid('A value with wildcards cannot be base64 encoded');
    } else if (key.windash && [...text].filter((c) => WINDASH_CHARS.includes(c)).length > MAX_ENCODED_DASHES) {
      invalid(`Too many dashes to combine |windash with base64 (at most ${MAX_ENCODED_DASHES})`);
    }
  }
}

/** Verdicts by flags and pattern: each distinct expression is compiled once. */
const regexVerdicts = new Map<string, [code: string, message: string] | null>();

function regexVerdict(pattern: string, flags: string): [string, string] | null {
  const key = `${flags}/${pattern}`;
  let verdict = regexVerdicts.get(key);
  if (verdict === undefined) {
    const foreign = pcreOnlyConstruct(pattern);
    if (foreign) verdict = ['unsupported_regex', `The regular expression uses ${foreign}, which is not supported`];
    else if (!boundedRegexCompiles(pattern, flags)) verdict = ['invalid_regex', 'The regular expression cannot be compiled'];
    else if (!isAcceptable(pattern)) verdict = ['unsafe_regex', 'The regular expression can take too long to run and is not allowed'];
    else verdict = null;
    if (regexVerdicts.size >= 2000) regexVerdicts.clear();
    regexVerdicts.set(key, verdict);
  }
  return verdict;
}

function checkRegex(source: string, key: ParsedKey, path: string, report: Report): void {
  const { pattern, flags } = splitInlineFlags(source);
  if (pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    report('unsafe_regex', `The regular expression is longer than ${MAX_REGEX_PATTERN_LENGTH} characters`, path);
    return;
  }
  const verdict = regexVerdict(pattern, [...new Set(flags + key.reFlags)].join(''));
  if (verdict) report(verdict[0], verdict[1], path);
}

/**
 * Things a rule may well not mean. "\\*" at the end is a literal asterisk, not
 * "a backslash and then anything", which is what paths usually intend.
 */
export function valueWarnings(detection: unknown): string[] {
  if (!detection || typeof detection !== 'object' || isTooLarge(detection)) return [];
  const warnings = new Set<string>();
  const walk = (node: unknown, depth: number) => {
    if (typeof node === 'string') {
      const tokens = tokenize(node);
      if (node.endsWith('\\*') && tokens[tokens.length - 1] === '*') {
        warnings.add(
          `"${node.slice(0, 120)}" ends with a literal asterisk. For a backslash followed by anything, write "\\\\*"`
        );
      }
    } else if (node && typeof node === 'object' && depth < 8) {
      for (const child of Object.values(node)) walk(child, depth + 1);
    }
  };
  walk(detection, 0);
  return [...warnings];
}
