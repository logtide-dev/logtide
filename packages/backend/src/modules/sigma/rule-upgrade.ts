/**
 * What the upgrade to the checked engine means for one stored rule. Pure, so
 * that the background pass (support-recheck.ts) and the engine, which meets
 * rules the pass has not reached yet, decide the same way.
 *
 * A rule people wrote was written against the old engine. Where the
 * specification reads it differently and there is a way to write what the old
 * engine did, the rule is rewritten so that it keeps firing as before.
 */

import yaml from 'js-yaml';
import { loadYaml } from '../../utils/document-size.js';
import { MAX_SOURCE_BYTES } from './rule-size.js';
import { checkRuleSupport, isTooLarge, SUPPORT_VERSION, type SupportResult } from './support-check.js';
import { parseFieldKey } from './modifiers.js';
import {
  parseCondition,
  referencedSelections,
  type ConditionNode,
  resolveSelectionName,
  selectionNames,
  selectionsMatching,
  UNDEFINED_SELECTION,
} from './condition-parser.js';
import isSafeRegex from 'safe-regex2';
import { MAX_REGEX_PATTERN_LENGTH, pcreOnlyConstruct, splitInlineFlags } from './regex-source.js';
import { SigmaFieldMatcher } from './field-matcher.js';
import { hasWildcard, tokenize } from './value-pattern.js';
import { isReservedPackSigmaId } from './parser.js';
import type { ParsedSigmaRule } from './types.js';

/** How long a rule whose result may have changed stays quiet. */
export const UPGRADE_QUIET_MS = 24 * 60 * 60 * 1000;

/** The problem of a rule kept running although its count or time window is not applied. */
export const IGNORES_COUNT = 'ignores_count';

const IGNORES_COUNT_PROBLEM = {
  code: IGNORES_COUNT,
  message:
    'Runs as before and ignores the count and time window: it fires on every matching log. Keep it, change it or turn it off.',
  path: 'detection.condition',
};

/** Synced rules of these sources read logs that hold lists. */
const LIST_PRODUCTS = new Set([
  'aws',
  'azure',
  'gcp',
  'm365',
  'okta',
  'onelogin',
  'github',
  'bitbucket',
  'kubernetes',
  'google_workspace',
]);

export interface StoredRuleRow {
  id?: string;
  sigma_id?: string | null;
  sigmahq_path?: string | null;
  repository_id?: string | null;
  logsource: unknown;
  detection: unknown;
  raw_yaml?: string | null;
  conversion_status?: string | null;
  support_version?: number | null;
}

export interface RuleUpgradePlan {
  detection: Record<string, any>;
  /** New rule text, only when it had to change. */
  rawYaml: string | null;
  support: SupportResult;
  /** Keeps running as before although not supported: its count is not applied. */
  ignoresCount: boolean;
  /** Why the rule may answer differently than before. */
  changes: string[];
  /** The rule must not open incidents or notify for a while. */
  quiet: boolean;
}

export function isStale(row: { support_version?: number | null }): boolean {
  return row.support_version === null || row.support_version === undefined || row.support_version < SUPPORT_VERSION;
}

export function ignoresCount(problems: ReadonlyArray<{ code: string }> | null | undefined): boolean {
  return !!problems?.length && problems.every((p) => p.code === IGNORES_COUNT);
}

/** A condition with an aggregation: "| count() > 5" or "near". */
const isCounting = (c: unknown) => typeof c === 'string' && (c.includes('|') || /(^|[\s(])near([\s(]|$)/i.test(c));

function readable(condition: string): boolean {
  try {
    parseCondition(condition);
    return true;
  } catch {
    return false;
  }
}

/**
 * A detection as it ran before the check existed: what the old engine read of
 * the condition, and no time window.
 */
export function withoutCount(detection: Record<string, any>): Record<string, any> {
  const { timeframe: _timeframe, ...block } = detection;
  const names = selectionNames(block);
  let usesUndefined = false;
  const read = (c: unknown) => {
    if (typeof c !== 'string' || readable(c)) return c;
    const old = oldCondition(c, names);
    usesUndefined ||= old.includes(UNDEFINED_SELECTION);
    return old;
  };
  const condition = Array.isArray(block.condition) ? block.condition.map(read) : read(block.condition);
  return { ...block, condition, ...(usesUndefined ? { [UNDEFINED_SELECTION]: NEVER } : {}) };
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

function checked(row: StoredRuleRow, detection: unknown): SupportResult {
  return checkRuleSupport({
    id: row.id ?? '',
    title: '',
    level: 'medium',
    status: 'stable',
    logsource: row.logsource as ParsedSigmaRule['logsource'],
    detection: detection as ParsedSigmaRule['detection'],
  });
}

export function planRuleUpgrade(row: StoredRuleRow): RuleUpgradePlan {
  // Never checked: the rule comes from before the upgrade. A later check of the
  // same rule must not translate it again.
  const fresh = row.support_version === null || row.support_version === undefined;
  const custom = !row.sigmahq_path && !row.repository_id && (!isReservedPackSigmaId(row.sigma_id) || !!row.raw_yaml);
  const original = row.detection as Record<string, any>;
  const translate = fresh && custom && isObject(original) && !isTooLarge(original);
  const detection = translate ? keepOldBehaviour(original) : original;
  const rewritten = detection !== original;

  let support = checked(row, detection);
  const evaluatedBefore = row.conversion_status === 'success' || row.conversion_status === 'partial';

  let keptCounting = false;
  if (
    !support.supported &&
    fresh &&
    evaluatedBefore &&
    isObject(detection) &&
    !isTooLarge(detection) &&
    (detection.timeframe !== undefined || ([] as unknown[]).concat(detection.condition).some(isCounting)) &&
    canFire(withoutCount(detection)) &&
    !threwBefore(withoutCount(original)) &&
    checked(row, withoutCount(detection)).supported
  ) {
    keptCounting = true;
    support = { supported: false, problems: [IGNORES_COUNT_PROBLEM] };
  }

  const changes = isTooLarge(original)
    ? []
    : resultChanges(isObject(original) ? original : {}, { translated: translate });
  const logsource = (row.logsource ?? {}) as { product?: unknown };
  if (row.sigmahq_path && LIST_PRODUCTS.has(String(logsource.product).toLowerCase())) {
    changes.push('fields holding lists');
  }
  if (!evaluatedBefore) changes.push('not evaluated before');

  return {
    // The stored value itself when nothing had to change, however broken it is.
    detection,
    rawYaml: rewritten && row.raw_yaml ? rewriteYaml(row.raw_yaml, detection) : null,
    support,
    ignoresCount: keptCounting,
    changes,
    quiet: (!support.supported && !keptCounting) || changes.length > 0,
  };
}

/** The rule text with the new detection; the rest of the document stays. */
function rewriteYaml(raw: string, detection: Record<string, any>): string | null {
  try {
    const document = loadYaml(raw, { maxWrittenBytes: MAX_SOURCE_BYTES });
    if (!isObject(document)) return null;
    const text = yaml.dump({ ...document, detection }, { lineWidth: -1, noRefs: true });
    return `# Rewritten by LogTide on upgrade so that the rule keeps matching as before.\n${text}`;
  } catch {
    return null;
  }
}

/** Fields every log has as one text: a filter on them answers as before. */
const ALWAYS_TEXT = new Set(['message', 'level', 'service']);
const CONDITION_SHOWN = 200;

/**
 * The condition of a rule with a "not" filter that reads fields which may hold
 * lists (or searches keywords): a filter like that can now match one element
 * and exclude a log that used to alert. Null when there is none.
 */
export function mayAlertLess(detection: unknown): string | null {
  if (!isObject(detection) || isTooLarge(detection)) return null;
  const names = selectionNames(detection);
  const readsLists = (name: string) =>
    ([] as unknown[])
      .concat(detection[name])
      .some((item) =>
        isObject(item)
          ? Object.keys(item).some((key) => !ALWAYS_TEXT.has(parseFieldKey(key).field))
          : true
      );
  const negates = (node: ConditionNode): boolean => {
    if (node.type === 'not') return referencedSelections(node.node, names).some(readsLists);
    return node.type === 'and' || node.type === 'or' ? node.nodes.some(negates) : false;
  };

  for (const condition of ([] as unknown[]).concat(detection.condition ?? [])) {
    if (typeof condition !== 'string') continue;
    try {
      // Of a count, only what the old engine read is evaluated.
      const read = readable(condition) ? condition : oldCondition(condition, names);
      if (negates(parseCondition(read))) return condition.slice(0, CONDITION_SHOWN);
    } catch {
      // A condition that cannot be read excludes nothing.
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// The old engine, written down in the rule
// ---------------------------------------------------------------------------

/** Never matches: the field cannot be both missing or null and hold text. */
const NEVER = { message: null, 'message|contains': 'x' };

const COMPARATORS = ['contains', 'startswith', 'endswith', 're', 'cidr', 'gt', 'gte', 'lt', 'lte'];
const ENCODINGS = ['base64', 'base64offset', 'utf16le', 'utf16', 'utf16be', 'wide'];
/** Every modifier the old engine acted on; it ignored any other. */
const OLD_MODIFIERS = new Set([...COMPARATORS, ...ENCODINGS, 'windash', 'all', 'exists']);

/** A plain value: the old engine knew "*" and "?" but no escapes. */
const asPlain = (value: string) => value.replace(/\\(?=[*?\\])/g, '\\\\');
/** A value of contains, startswith, endswith or a keyword: all of it was text. */
const asText = (value: string) => asPlain(value).replace(/[*?]/g, '\\$&');

/** Selections the old engine could evaluate but never matched. */
function neverMatched(selection: unknown): boolean {
  if (Array.isArray(selection)) return selection.length === 0;
  if (!isObject(selection)) return true;
  const entries = Object.entries(selection);
  return (
    entries.length === 0 ||
    entries.some(([key, v]) => Array.isArray(v) && v.length === 0 && !key.includes('|all'))
  );
}

/** A value the old engine could not match. */
const NO_MATCH = Symbol('no match');

/** An expression JavaScript ran although PCRE reads it differently, spelt the way it ran. */
function asJavaScript(pattern: string): string {
  return pattern
    .replace(/\\(x(?![0-9a-fA-F]{2})|u(?![0-9a-fA-F]{4})|[a-wyzA-Z]|.)/g, (escape, next: string) =>
      /^[a-zA-Z]/.test(next) && !/^[bBdDsSwWnrtfvcxu0k]$/.test(next) ? next : escape
    )
    .replace(/\[\[:/g, '[\\[:')
    .replace(/\{,(\d+)\}/g, '\\{,$1}');
}

/** One value as the old engine compared it. */
function oldValue(value: unknown, comparator: string | undefined, encoded: boolean): unknown {
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) value = String(value);
  if (value === null) {
    // Compared as the word "null", except alone and plain: now a missing field.
    if (!comparator) return null;
    value = 'null';
  }
  if (comparator === 're') {
    const { pattern, flags } = splitInlineFlags(String(value));
    // It did not run these at all.
    if (pattern.length > MAX_REGEX_PATTERN_LENGTH || !isSafeRegex(pattern)) return NO_MATCH;
    const inline = flags ? `(?${flags})` : '';
    return pcreOnlyConstruct(pattern) ? `${inline}${asJavaScript(pattern)}` : value;
  }
  if (comparator === 'cidr') return SigmaFieldMatcher.cidrList(String(value)) ? value : NO_MATCH;
  if (comparator && !['contains', 'startswith', 'endswith'].includes(comparator)) {
    if (String(value).trim() === '') return 0;
    return Number.isNaN(Number(value)) ? NO_MATCH : value;
  }
  if (typeof value !== 'string') return value;
  return comparator || encoded ? asText(value) : asPlain(value);
}

/** Null when the map could never match. */
function translateMap(map: Record<string, unknown>): Record<string, unknown> | null {
  const result: Record<string, unknown> = {};
  const taken = (key: string) => key in result;

  for (const [key, value] of Object.entries(map)) {
    const [field, ...written] = key.split('|');
    if (field === '') {
      result[key] = value;
      continue;
    }

    if (written.includes('exists')) {
      // Presence meant "not null", and anything but true meant "absent".
      const next = [field, `${field}|all`, `${field}|all|all`].find((k) => !taken(k) && (k === key || !(k in map)))!;
      result[next] = value === true ? '*' : null;
      continue;
    }

    // A modifier it did not know (a typo, |neq, |cased, a regex flag) changed
    // nothing: what is left says what the rule did.
    const modifiers = written.filter((m) => OLD_MODIFIERS.has(m));
    const comparators = modifiers.filter((m) => COMPARATORS.includes(m));
    const comparator = comparators[comparators.length - 1];
    const encodings = modifiers.filter((m) => ENCODINGS.includes(m));
    const encoded = encodings.some((m) => m === 'base64' || m === 'base64offset');

    const addCaseFlag = comparator === 're' && !modifiers.includes('i');
    const addContains = encoded && !['contains', 'startswith', 'endswith'].includes(comparator ?? '');
    const misordered =
      comparators.length > 1 ||
      (!!comparator && modifiers.slice(modifiers.indexOf(comparator) + 1).some((m) => ENCODINGS.includes(m)));

    let next = key;
    if (misordered || addCaseFlag || addContains || modifiers.join('|') !== written.join('|')) {
      const position = addContains ? 'contains' : comparator;
      const rest = modifiers.filter((m) => !COMPARATORS.includes(m) && !ENCODINGS.includes(m) && m !== 'all');
      next = [
        field,
        ...rest,
        ...encodings,
        ...(position ? [position] : []),
        ...(comparator === 're' ? ['i'] : []),
        ...(modifiers.includes('all') ? ['all'] : []),
      ].join('|');
      // Two keys that become one are told apart by |all, which changes nothing
      // for a single value.
      if (next !== key && (next in map || taken(next))) {
        next = Array.isArray(value)
          ? key
          : [`${next}|all`, `${next}|all|all`].find((k) => !(k in map) && !taken(k)) ?? key;
      }
    }

    const encodedValue = encodings.length > 0;
    let translated: unknown;
    // "every value of an empty list" held for any log: the key asks nothing.
    if (Array.isArray(value) && value.length === 0 && modifiers.includes('all')) continue;
    if (Array.isArray(value)) {
      // In a list, null was compared as the word "null".
      const values = value.map((v) => oldValue(v === null ? 'null' : v, comparator, encodedValue));
      const matching = values.filter((v) => v !== NO_MATCH);
      if (matching.length === 0 || (modifiers.includes('all') && matching.length < values.length)) return null;
      translated = matching;
    } else {
      translated = oldValue(value, comparator, encodedValue);
      if (translated === NO_MATCH) return null;
    }
    result[next] = translated;
  }
  // Nothing left to ask: a null test on a field no log has holds for every log.
  if (Object.keys(result).length === 0 && Object.keys(map).length > 0) return { [UNDEFINED_SELECTION]: null };
  return result;
}

/**
 * A condition as the old engine read it: a name that is not defined is false,
 * and "them" includes the names starting with an underscore.
 */
function translateCondition(condition: string, names: string[]): { condition: string; usesUndefined: boolean } {
  const tokens = condition
    .replace(/[()]/g, ' $& ')
    .split(/\s+/)
    .filter(Boolean);
  const underscored = names.some((n) => n.startsWith('_'));
  let changed = false;
  let usesUndefined = false;
  const replace = (i: number, by: string) => {
    tokens[i] = by;
    changed = true;
    if (by === UNDEFINED_SELECTION) usesUndefined = true;
  };

  for (let i = 0; i < tokens.length; i++) {
    const lower = tokens[i].toLowerCase();
    if (['and', 'or', 'not', 'of', '(', ')'].includes(lower)) continue;
    if ((lower === 'all' || /^\d+$/.test(lower)) && tokens[i + 1]?.toLowerCase() === 'of') {
      const pattern = tokens[i + 2];
      i += 2;
      if (pattern === undefined) continue;
      if (pattern.toLowerCase() === 'them') {
        if (underscored) replace(i, '*');
      } else if (selectionsMatching(pattern, names).length === 0) {
        replace(i, UNDEFINED_SELECTION);
      }
      continue;
    }
    if (resolveSelectionName(tokens[i], names) === null) replace(i, UNDEFINED_SELECTION);
  }

  return {
    condition: changed ? tokens.join(' ').replace(/\( /g, '(').replace(/ \)/g, ')') : condition,
    usesUndefined,
  };
}

/**
 * What the old engine evaluated of a condition it could not read whole: it
 * stopped at the first thing it did not expect, and took anything it did not
 * know for a selection that is not there. Written as a condition.
 */
function oldCondition(condition: string, names: string[]): string {
  const tokens = condition
    .toLowerCase()
    .replace(/(\d+)\s+of/g, '$1_OF')
    .replace(/[()]/g, ' $& ')
    .replace(/\b(and|or|not|of|all)\b/g, (word) => ` ${word.toUpperCase()} `)
    .split(/\s+/)
    .filter(Boolean);
  const underscored = names.some((n) => n.startsWith('_'));
  let i = 0;
  let depth = 0;

  const or = (): string => {
    const parts = [and()];
    while (tokens[i] === 'OR') {
      i++;
      parts.push(and());
    }
    return parts.join(' or ');
  };
  const and = (): string => {
    const parts = [term()];
    while (tokens[i] === 'AND') {
      i++;
      parts.push(term());
    }
    return parts.join(' and ');
  };
  const term = (): string => {
    const token = tokens[i];
    if (token === undefined || ++depth > 64) return UNDEFINED_SELECTION;
    i++;
    let node: string;
    if (token === 'NOT') node = `not ${term()}`;
    else if (token === '(') {
      node = `(${or()})`;
      if (tokens[i] === ')') i++;
    } else if (token === 'ALL' || /^\d+_of$/i.test(token)) {
      if (token === 'ALL' && tokens[i] === 'OF') i++;
      const pattern = tokens[i++] ?? '';
      const them = pattern === 'them';
      const count = token === 'ALL' ? 'all' : String(parseInt(token, 10));
      if (!them && selectionsMatching(pattern, names).length === 0) node = UNDEFINED_SELECTION;
      else if (count === '0') node = `not ${UNDEFINED_SELECTION}`;
      else node = `${count} of ${them && underscored ? '*' : pattern}`;
    } else {
      node = resolveSelectionName(token, names) ?? UNDEFINED_SELECTION;
    }
    depth--;
    return node;
  };
  return or();
}

/**
 * The old engine threw, and matched nothing, when a selection it evaluated was
 * a list holding anything but text. It evaluated every selection the condition
 * named.
 */
function threwBefore(detection: Record<string, any>): boolean {
  const names = selectionNames(detection);
  return ([] as unknown[])
    .concat(detection.condition ?? [])
    .some(
      (c) =>
        typeof c === 'string' &&
        readable(c) &&
        referencedSelections(parseCondition(c), names).some(
          // It stopped at the first keyword found, so it threw only when the
          // first item was not text: a number after a word was often never reached.
          (name) => Array.isArray(detection[name]) && typeof detection[name][0] !== 'string'
        )
    );
}

/** Whether any log at all could satisfy a detection that has been translated. */
function canFire(detection: Record<string, any>): boolean {
  const names = selectionNames(detection);
  type Answer = 'never' | 'maybe' | 'always';
  const selection = (name: string): Answer =>
    name === UNDEFINED_SELECTION || neverMatched(detection[name]) || detection[name] === NEVER ? 'never' : 'maybe';
  const walk = (node: ConditionNode): Answer => {
    switch (node.type) {
      case 'selection': {
        const name = resolveSelectionName(node.name, names);
        return name === null ? 'never' : selection(name);
      }
      case 'of':
        return selectionsMatching(node.pattern, names).some((n) => selection(n) !== 'never') ? 'maybe' : 'never';
      case 'not': {
        const inner = walk(node.node);
        return inner === 'never' ? 'always' : inner === 'always' ? 'never' : 'maybe';
      }
      case 'and': {
        const answers = node.nodes.map(walk);
        if (answers.includes('never')) return 'never';
        return answers.every((a) => a === 'always') ? 'always' : 'maybe';
      }
      case 'or': {
        const answers = node.nodes.map(walk);
        if (answers.includes('always')) return 'always';
        return answers.every((a) => a === 'never') ? 'never' : 'maybe';
      }
    }
  };
  return ([] as unknown[])
    .concat(detection.condition ?? [])
    .some((c) => typeof c === 'string' && readable(c) && walk(parseCondition(c)) !== 'never');
}

function keepOldBehaviour(detection: Record<string, any>): Record<string, any> {
  const result: Record<string, any> = {};
  const names = selectionNames(detection);

  for (const [name, value] of Object.entries(detection)) {
    if (name === 'condition' || name === 'timeframe') result[name] = value;
    else if (neverMatched(value)) result[name] = NEVER;
    else if (Array.isArray(value)) {
      result[name] = value.map((item) =>
        isObject(item) ? (translateMap(item) ?? NEVER) : typeof item === 'string' ? asText(item) : item
      );
    } else result[name] = translateMap(value) ?? NEVER;
  }

  let usesUndefined = false;
  const translate = (c: unknown) => {
    if (typeof c !== 'string') return c;
    // A count stays as its author wrote it: withoutCount reads it when the rule runs.
    if (isCounting(c)) return c;
    if (!readable(c)) {
      const old = oldCondition(c, names);
      usesUndefined ||= old.includes(UNDEFINED_SELECTION);
      return old;
    }
    const next = translateCondition(c, names);
    usesUndefined ||= next.usesUndefined;
    return next.condition;
  };
  if (detection.condition !== undefined) {
    result.condition = Array.isArray(detection.condition)
      ? detection.condition.map(translate)
      : translate(detection.condition);
  }
  if (usesUndefined) result[UNDEFINED_SELECTION] = NEVER;

  if (JSON.stringify(result) === JSON.stringify(detection)) return detection;
  // A rule that could never fire is left as written, to be refused with its reason.
  const counting = ([] as unknown[]).concat(result.condition).some(isCounting);
  return counting || canFire(result) ? result : detection;
}

// ---------------------------------------------------------------------------
// What answers differently
// ---------------------------------------------------------------------------

/**
 * The constructs of a detection that the old engine evaluated differently. An
 * empty list means the rule answers as before. With `translated`, the rule was
 * rewritten to keep its behaviour, so only what a rewrite cannot keep counts.
 */
export function resultChanges(detection: Record<string, any>, options: { translated?: boolean } = {}): string[] {
  const changes = new Set<string>();
  const names = selectionNames(detection);
  const conditions: unknown[] = ([] as unknown[]).concat(detection.condition ?? []);

  if (Array.isArray(detection.condition)) changes.add('list of conditions');
  if (names.some((n) => n !== n.toLowerCase())) changes.add('capitals in a selection name');
  if (
    !options.translated &&
    names.some((n) => n.startsWith('_')) &&
    conditions.some((c) => /\bthem\b/i.test(String(c)))
  ) {
    changes.add('underscore selections in "them"');
  }

  for (const name of names) {
    const selection = detection[name];
    for (const item of ([] as unknown[]).concat(selection)) {
      if (typeof item !== 'object' || item === null) {
        // Keywords now read wildcards and escapes and look inside lists.
        changes.add('keywords');
        continue;
      }
      if (Array.isArray(selection)) changes.add('maps in a list');
      for (const [field, value] of Object.entries(item)) mapChanges(field, value, changes, !!options.translated);
    }
  }
  return [...changes];
}

function mapChanges(name: string, value: unknown, changes: Set<string>, translated: boolean): void {
  const key = parseFieldKey(name);
  const values: unknown[] = ([] as unknown[]).concat(value);

  if (key.field === '') changes.add('keywords');
  if (translated ? value === null : values.includes(null)) changes.add('null');
  if (key.windash || (!translated && (key.cased || key.exists))) changes.add('|cased, |windash or |exists');
  if (key.encodings.some((e) => e !== 'base64')) changes.add('encoded values');
  if (key.comparator === 'cidr') changes.add('|cidr');
  if (key.comparator && ['gt', 'gte', 'lt', 'lte'].includes(key.comparator)) changes.add('numeric comparison');

  for (const v of values) {
    if (typeof v !== 'string') continue;
    if (key.comparator === 're') {
      const inline = splitInlineFlags(v);
      const sameCase = key.reFlags === 'i' && !inline.flags;
      if (!sameCase && !(translated && !inline.flags)) {
        changes.add('regular expression flags');
      }
      continue;
    }
    if (!translated && /\\[*?\\]/.test(v)) changes.add('escaped characters');
    if (key.comparator) {
      if (!translated && /[*?]/.test(v)) changes.add('wildcards inside contains, startswith or endswith');
    } else if (key.encodings.length === 0 && (translated ? /[*?]/.test(v) : hasWildcard(tokenize(v)))) {
      // "*" and "?" used to stop at a line break.
      changes.add('wildcards across lines');
    }
  }
}
