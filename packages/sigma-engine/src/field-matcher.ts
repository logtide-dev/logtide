/**
 * SigmaFieldMatcher - Field matching with wildcards and modifier chains
 *
 * Implements the SigmaHQ field-modifier model:
 * - Transforms (rewrite the value, applied left to right): base64,
 *   base64offset, utf16le/utf16/utf16be/wide, windash
 * - Comparators (final match operator): contains, startswith, endswith, re,
 *   cidr, gt, gte, lt, lte, exists. Default (none) is equals-with-wildcards.
 * - Others: all (AND over a value list instead of OR), cased
 *
 * Matching is case-insensitive, except |re (case-sensitive unless |i) and
 * |cased. What the matcher cannot do correctly is refused by support-check.ts.
 */

import { boundedRegexTest, isRegexPoisoned } from './regex-guard.js';
import { INLINE_STEPS, isAcceptable, mayMatch, regexShape, type RegexShape } from './regex-shape.js';
import { MAX_REGEX_PATTERN_LENGTH, splitInlineFlags } from './regex-source.js';
import { parseFieldKey, type Comparator, type ParsedKey } from './modifiers.js';
import { base64, concat, fromUtf8, ipFamily, ipRange, latin1, utf16be, utf16le, utf8, type IpRange } from './portable.js';
import { literalText, textMatcher, tooLongToMatch, WINDASH_CHARS, type Tick, type TextMatcher } from './value-pattern.js';

/** Null for an expression that is not run at all. */
const regexCache = new Map<string, { shape: RegexShape | null; regex?: RegExp | null } | null>();
const cidrCache = new Map<string, IpRange | null>();
/** Every text of a log, for keywords. */
const textCache = new WeakMap<object, Compared>();
/** Addresses and numbers read from values, so that a long value is read once. */
const addressCache = new Map<string, { address: string; family: number }>();
const numberCache = new Map<string, number>();

/** Keywords and fields do not look deeper than this into a log. */
const MAX_TEXT_DEPTH = 64;
/**
 * What one rule may do on one log. It gives up only when it has both run for
 * longer than the limit and done more work than any healthy rule does, so that
 * a loaded server does not cost a healthy rule its turn. Work is counted in
 * units of about a nanosecond, also from inside a long wildcard search. Regular
 * expressions cannot be counted that way: their own time is measured.
 */
export const RULE_LOG_LIMIT_MS = 250;
export const MIN_GIVE_UP_WORK = 100_000_000;
/** The clock is read this often, in work units. */
const CHECK_EVERY = 1_000_000;
/** What a selection may still do after its rule gave up, so a cheap one still answers. */
export const GRACE_WORK = 1_000_000;

/** Thrown, never answered as "no match": the rule could not be evaluated. */
export class ComparisonBudgetError extends Error {
  constructor() {
    super('The rule needs too many comparisons on this log and could not be evaluated: use fewer or simpler values');
    this.name = 'ComparisonBudgetError';
  }
}

function compiled(pattern: string, flags: string): RegExp | null {
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

/** What one rule has done on one log. */
export interface Budget {
  limitMs: number;
  /** Below this much work the time is not looked at. */
  minWork: number;
  started: number;
  work: number;
  nextCheck: number;
  heavyMs: number;
  heavyRuns: number;
  exhausted: boolean;
  grace: number;
  /** A "not" filter could not be checked, so it was taken not to apply. */
  unchecked: boolean;
}

export const newBudget = (limitMs: number = RULE_LOG_LIMIT_MS): Budget => ({
  limitMs,
  // A short try gives up as soon as its time is out, whatever work it has done.
  minWork: limitMs < RULE_LOG_LIMIT_MS ? CHECK_EVERY : MIN_GIVE_UP_WORK,
  started: performance.now(),
  work: 0,
  nextCheck: CHECK_EVERY,
  heavyMs: 0,
  heavyRuns: 0,
  exhausted: false,
  grace: 0,
  unchecked: false,
});

function giveUp(budget: Budget): never {
  budget.exhausted = true;
  throw new ComparisonBudgetError();
}

function spend(budget: Budget, cost: number): void {
  if (budget.exhausted) {
    budget.grace -= cost;
    if (budget.grace < 0) throw new ComparisonBudgetError();
    return;
  }
  budget.work += cost;
  if (budget.work < budget.nextCheck) return;
  budget.nextCheck = budget.work + CHECK_EVERY;
  if (budget.work > budget.minWork && performance.now() - budget.started > budget.limitMs) giveUp(budget);
}

/**
 * Runs something whose cost cannot be told in advance, once the time such
 * things already took on this log allows it. They all share it.
 */
function measured<T>(budget: Budget, work: () => T): T {
  // More than two runs: one slow call on a busy server decides nothing.
  if (budget.heavyRuns > 2 && budget.heavyMs > budget.limitMs) giveUp(budget);
  const started = performance.now();
  try {
    return work();
  } finally {
    budget.heavyRuns++;
    budget.heavyMs += performance.now() - started;
  }
}

const textCost = (text: string) => 32 + (text.length >> 3);
/** On top of the text: what a comparison of this kind costs by itself. */
const ADDRESS_COST = 1000;
const NUMBER_COST = 100;
/** Walking one element of a list on the way to a field. */
const WALK_COST = 50;

/** The values of one field of one log, prepared once however many rules read it. */
interface Compared {
  values: unknown[];
  /** Whether the log has the field at all, null and empty lists included. */
  present: boolean;
  /** As text, "" for an absent value. */
  texts: string[];
  folded?: string[];
  set?: Set<string>;
  foldedSet?: Set<string>;
}

const comparedCache = new WeakMap<object, Map<string, Compared>>();

function compared(logData: Record<string, any>, field: string, budget: Budget): Compared {
  let fields = comparedCache.get(logData);
  if (!fields) comparedCache.set(logData, (fields = new Map()));
  let known = fields.get(field);
  if (!known) {
    const walked = { elements: 0 };
    const raw = SigmaFieldMatcher.getNestedField(logData, field, walked);
    const values = candidates(raw);
    const texts = values.map((v) => (v === null || v === undefined ? '' : String(v)));
    fields.set(field, (known = { values, texts, present: raw !== undefined }));
    spend(budget, (walked.elements + values.length) * WALK_COST);
  }
  return known;
}

const foldedTexts = (c: Compared) => (c.folded ??= c.texts.map((t) => t.toLowerCase()));

/** The present values, to look plain rule values up in. */
function textSet(c: Compared, cased: boolean): Set<string> {
  const present = (texts: string[]) => new Set(texts.filter((_, i) => c.values[i] !== null && c.values[i] !== undefined));
  return cased ? (c.set ??= present(c.texts)) : (c.foldedSet ??= present(foldedTexts(c)));
}

function collectText(value: unknown, into: string[], depth: number): void {
  if (typeof value === 'string') into.push(value);
  else if (typeof value === 'number') into.push(String(value));
  else if (value && typeof value === 'object' && depth < MAX_TEXT_DEPTH) {
    for (const inner of Object.values(value)) collectText(inner, into, depth + 1);
  }
}

/** Every text of a log, wherever it is. */
function everyText(logData: Record<string, any>): Compared {
  let texts = textCache.get(logData);
  if (!texts) {
    const raw: string[] = [];
    collectText(logData, raw, 0);
    // Metadata is in a flattened log twice over, by path and by name: once is enough.
    const distinct = [...new Set(raw)];
    textCache.set(logData, (texts = { values: distinct, texts: distinct, present: true }));
  }
  return texts;
}

/** The texts keywords are searched in, in lower case. */
export const foldedLogTexts = (logData: Record<string, any>): string[] => foldedTexts(everyText(logData));

/** The texts a field is compared as, in lower case; null when the log does not have it. */
export function foldedFieldTexts(logData: Record<string, any>, field: string, budget: Budget): string[] | null {
  const found = compared(logData, field, budget);
  return found.present ? foldedTexts(found) : null;
}

/** The rule values under one key, ready to be compared. */
interface Wanted {
  /** Plain equality: looked up in the set of the log's values. */
  plain: string[];
  /** Everything else, each distinct value once. */
  others: unknown[];
  matchers: Array<TextMatcher | undefined>;
  /** How many texts each comparison searches for, and what it costs besides. */
  searches: number[];
  costs: number[];
}

interface Known {
  name: string;
  cased: boolean;
  wanted: Wanted;
  next?: Known;
}

const wantedCache = new WeakMap<object, Known>();

function prepare(pattern: unknown[], key: ParsedKey, cased: boolean): Wanted {
  const plain: string[] = [];
  const others: unknown[] = [];
  const matchers: Wanted['matchers'] = [];
  const searches: number[] = [];
  const costs: number[] = [];
  const equality = !key.comparator && !key.windash && key.encodings.length === 0;
  const comparator = key.comparator;
  const position =
    !comparator || comparator === 'contains' || comparator === 'startswith' || comparator === 'endswith';

  for (const value of new Set(pattern)) {
    const literal = equality && value !== null ? literalText(String(value)) : null;
    if (literal !== null) {
      plain.push(cased ? literal : literal.toLowerCase());
      continue;
    }
    others.push(value);
    let matcher: TextMatcher | undefined;
    let count = 1;
    if (value !== null && position && key.encodings.length > 0) {
      // Each way the value can look once encoded; base64 alone implies contains.
      const forms = SigmaFieldMatcher.encode(String(value), key).map((form) =>
        cased ? form : form.toLowerCase()
      );
      const at = comparator ?? 'contains';
      count = forms.length;
      matcher = (text) =>
        forms.some((form) =>
          at === 'startswith' ? text.startsWith(form) : at === 'endswith' ? text.endsWith(form) : text.includes(form)
        );
    } else if (value !== null && position) {
      const wanted = String(value);
      if (!tooLongToMatch(wanted)) {
        matcher = textMatcher(cased ? wanted : wanted.toLowerCase(), comparator ?? 'exact', true, key.windash);
      }
    }
    matchers.push(matcher);
    searches.push(count);
    costs.push(comparator === 'cidr' ? ADDRESS_COST : position || comparator === 're' ? 0 : NUMBER_COST);
  }
  return { plain, others, matchers, searches, costs };
}

function wantedFor(pattern: unknown, name: string, key: ParsedKey, cased: boolean): Wanted {
  if (!Array.isArray(pattern)) return prepare([pattern], key, cased);
  let known = wantedCache.get(pattern);
  // Nearly every list is under one key: a few string comparisons find it.
  while (known && (known.name !== name || known.cased !== cased)) known = known.next;
  if (!known) {
    known = { name, cased, wanted: prepare(pattern, key, cased), next: wantedCache.get(pattern) };
    wantedCache.set(pattern, known);
  }
  return known.wanted;
}

/** |windash before base64 writes out every combination, for this many dashes. */
export const MAX_ENCODED_DASHES = 3;

export type FieldModifier =
  | Comparator
  | 'base64'
  | 'base64offset'
  | 'all'
  | 'exists'
  | 'utf16le'
  | 'utf16'
  | 'utf16be'
  | 'wide'
  | 'windash';

export interface FieldMatchOptions {
  caseSensitive?: boolean;
  modifier?: FieldModifier;
}

/** Problems met while matching, such as a regular expression that was not run. */
export type MatchIssues = string[];

// Warn at most once per unknown modifier token so a malformed rule never throws
// and never silently disappears.
const warnedModifiers = new Set<string>();

interface ScalarContext {
  key: ParsedKey;
  cased: boolean;
  /** Case-sensitive |re, from the rule or the caller. */
  reCased: boolean;
  issues?: MatchIssues;
}

export class SigmaFieldMatcher {
  /**
   * Match a field value against a pattern with an optional single modifier.
   * Kept for backward compatibility; chains are driven from matchSelection.
   */
  static match(
    fieldValue: any,
    pattern: any,
    options: FieldMatchOptions = {}
  ): boolean {
    const { caseSensitive = false, modifier } = options;

    if (fieldValue === null || fieldValue === undefined) {
      return false;
    }

    // Handle arrays in pattern (OR logic - match if ANY pattern matches)
    if (Array.isArray(pattern)) {
      return pattern.some((p) => this.match(fieldValue, p, options));
    }

    const key = parseFieldKey(modifier ? `field|${modifier}` : 'field');
    return this.matchScalar(fieldValue, pattern, {
      key,
      cased: caseSensitive,
      reCased: caseSensitive,
    });
  }

  /**
   * Match a Sigma selection map against log data.
   *
   * @returns true if ALL fields in selection match (AND logic)
   */
  static matchSelection(
    logData: Record<string, any>,
    selection: Record<string, any>,
    caseSensitive: boolean = false,
    issues?: MatchIssues,
    budget: Budget = newBudget()
  ): boolean {
    if (!selection || Object.keys(selection).length === 0) {
      return false;
    }

    return Object.entries(selection).every(([name, pattern]) => {
      const key = parseFieldKey(name);
      for (const problem of key.problems) {
        if (problem.code === 'unknown_modifier' && !warnedModifiers.has(problem.message)) {
          warnedModifiers.add(problem.message);
          console.warn(`[SigmaFieldMatcher] ${problem.message} ignored`);
        }
      }

      if (key.field === '') {
        return this.matchKeywords(logData, Array.isArray(pattern) ? pattern : [pattern], key, caseSensitive, issues, budget);
      }

      // |exists is a presence check, not a value match.
      if (key.exists) {
        const exists = compared(logData, key.field, budget).present;
        return pattern === true ? exists : !exists;
      }

      const context: ScalarContext = {
        key,
        cased: caseSensitive || key.cased,
        reCased: true,
        issues,
      };
      if (key.fieldRef) return this.matchField(logData, pattern, key, context.cased, budget);
      const found = compared(logData, key.field, budget);
      const wanted = wantedFor(pattern, name, key, context.cased);
      return this.holds(found, wanted, context, budget);
    });
  }

  /** Whether a field holds what another one (with |all: each other one) holds. An absent field equals nothing. */
  private static matchField(logData: Record<string, any>, names: unknown, key: ParsedKey, cased: boolean, budget: Budget): boolean {
    const textsOf = (field: string) => {
      const found = compared(logData, field, budget);
      return (cased ? found.texts : foldedTexts(found)).filter((_, i) => found.values[i] !== null && found.values[i] !== undefined);
    };
    const own = textsOf(key.field);
    const sameAs = (name: unknown) =>
      textsOf(String(name)).some((other) =>
        own.some((text) => {
          spend(budget, textCost(text));
          switch (key.comparator) {
            case 'contains':
              return text.includes(other);
            case 'startswith':
              return text.startsWith(other);
            case 'endswith':
              return text.endsWith(other);
            default:
              return text === other;
          }
        })
      );
    const list = Array.isArray(names) ? names : [names];
    return key.all ? list.every(sameAs) : list.some(sameAs);
  }

  /** Whether the values of a field hold one (with |all: each) of the rule values. */
  private static holds(found: Compared, wanted: Wanted, context: ScalarContext, budget: Budget): boolean {
    const { all } = context.key;
    if (wanted.plain.length > 0) {
      spend(budget, wanted.plain.length + found.texts.length);
      const set = textSet(found, context.cased);
      // |all flips the default OR over a value list into AND.
      if (all ? !wanted.plain.every((p) => set.has(p)) : wanted.plain.some((p) => set.has(p))) return !all;
    }
    const tick: Tick = (steps) => spend(budget, steps);
    const test = (pattern: unknown, i: number) => {
      const matcher = wanted.matchers[i];
      const texts = matcher && !context.cased ? foldedTexts(found) : found.texts;
      if (!matcher && context.key.comparator !== 're' && typeof pattern === 'string' && tooLongToMatch(pattern)) {
        context.issues?.push('A value with wildcards is too long and was not searched');
        return false;
      }
      return found.values.some((value, j) => {
        spend(budget, textCost(texts[j]) * wanted.searches[i] + wanted.costs[i]);
        if (!matcher) {
          return context.key.comparator === 're'
            ? measured(budget, () => this.matchScalar(value, pattern, context))
            : this.matchScalar(value, pattern, context);
        }
        return value !== null && value !== undefined && matcher(texts[j], tick);
      });
    };
    return all ? wanted.others.every(test) : wanted.others.some(test);
  }

  /**
   * Values searched anywhere in the log: every one of them with |all, else any
   * one of them.
   */
  static matchKeywords(
    logData: Record<string, any>,
    keywords: unknown[],
    key: ParsedKey = parseFieldKey(''),
    caseSensitive: boolean = false,
    issues?: MatchIssues,
    budget: Budget = newBudget()
  ): boolean {
    const texts = everyText(logData);
    const context: ScalarContext = {
      key: { ...key, comparator: key.comparator ?? 'contains' },
      cased: caseSensitive || key.cased,
      reCased: true,
      issues,
    };
    const wanted = wantedFor(keywords, `keywords ${[key.comparator, key.windash, key.all, key.encodings, key.reFlags].join()}`, context.key, context.cased);
    return this.holds(texts, wanted, context, budget);
  }

  /** One field value against one rule value. */
  private static matchScalar(fieldValue: any, pattern: any, context: ScalarContext): boolean {
    const { key } = context;
    const absent = fieldValue === null || fieldValue === undefined;
    // "field: null" asks for a field that is missing or null.
    if (pattern === null) return absent && !key.comparator;
    if (absent) return false;

    const comparator = key.comparator;
    const value = String(fieldValue);

    switch (comparator) {
      case 're':
        return this.matchRegex(value, String(pattern), context);
      case 'cidr':
        return this.matchCidr(value, String(pattern));
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        return this.matchNumeric(fieldValue, String(pattern), comparator);
      default:
        break;
    }

    // One value on its own, as match() asks: the same matcher a rule would use.
    const matcher = prepare([String(pattern)], key, context.cased);
    const text = context.cased ? value : value.toLowerCase();
    if (matcher.plain.length > 0) return matcher.plain[0] === text;
    return matcher.matchers[0]?.(text) ?? false;
  }

  /** The strings a value can look like once the transforms are applied. */
  static encode(pattern: string, key: ParsedKey): string[] {
    const text = literalText(pattern) ?? pattern;
    let items = (key.windash ? this.windashVariants(text) : [text]).map(utf8);
    const results: string[] = [];

    for (const encoding of key.encodings) {
      switch (encoding) {
        case 'utf16le':
        case 'wide':
          items = items.map((b) => utf16le(fromUtf8(b)));
          break;
        case 'utf16':
          items = items.map((b) => concat(new Uint8Array([0xff, 0xfe]), utf16le(fromUtf8(b))));
          break;
        case 'utf16be':
          items = items.map((b) => utf16be(fromUtf8(b)));
          break;
        case 'base64':
          results.push(...items.map(base64));
          break;
        case 'base64offset':
          results.push(...items.flatMap((b) => this.base64Offsets(b)));
          break;
      }
    }
    return results.length > 0 ? results : items.map(latin1);
  }

  private static windashVariants(text: string): string[] {
    const parts = text.split(/[-/\u2013\u2014\u2015]/);
    if (parts.length === 1) return [text];
    // Every combination for a few dashes, the same character everywhere beyond.
    if (parts.length - 1 > MAX_ENCODED_DASHES) return WINDASH_CHARS.map((c) => parts.join(c));
    return parts.reduce<string[]>(
      (variants, part, i) =>
        i === 0 ? [part] : variants.flatMap((v) => WINDASH_CHARS.map((c) => `${v}${c}${part}`)),
      []
    );
  }

  private static matchRegex(value: string, source: string, context: ScalarContext): boolean {
    const inline = splitInlineFlags(source);
    let flags = [...new Set(inline.flags + context.key.reFlags)].sort().join('');
    if (!context.reCased && !flags.includes('i')) flags = [...`${flags}i`].sort().join('');

    const pattern = inline.pattern;
    const key = `${flags}/${pattern}`;
    let known = regexCache.get(key);
    if (known === undefined) {
      // Cheap static pre-filter. It is NOT sufficient (overlapping alternation
      // like (a|aa)+$ passes it), so the match itself is also time-boxed.
      const allowed = pattern.length <= MAX_REGEX_PATTERN_LENGTH && isAcceptable(pattern);
      known = allowed ? { shape: regexShape(pattern) } : null;
      if (regexCache.size >= 1000) regexCache.clear();
      regexCache.set(key, known);
    }
    if (!known) {
      context.issues?.push('A regular expression is invalid or too expensive and was not run');
      return false;
    }
    const { shape } = known;
    if (shape) {
      if (!mayMatch(shape, value)) return false;
      // Cheap whatever the text: no need to ask the worker, which costs more than the search.
      if (shape.steps(value.length) <= INLINE_STEPS) {
        if (known.regex === undefined) known.regex = compiled(pattern, flags);
        return known.regex?.test(value) ?? false;
      }
    }
    const matched = boundedRegexTest(pattern, flags, value);
    if (!matched && isRegexPoisoned(pattern, flags, undefined, value)) {
      context.issues?.push('A regular expression took too long on a long value and is skipped for a few minutes');
    }
    return matched;
  }

  /** IPv4 and IPv6 range membership. Not an address or a malformed range: no match. */
  private static matchCidr(value: string, cidr: string): boolean {
    const list = this.cidrList(cidr);
    if (!list) return false;
    let parsed = addressCache.get(value);
    if (!parsed) {
      const address = normalizeIp(value);
      if (addressCache.size >= 1000) addressCache.clear();
      addressCache.set(value, (parsed = { address, family: ipFamily(address) }));
    }
    const { address, family } = parsed;
    if (family === 0) return false;
    return list(address);
  }

  /** The range, or null when it is not a valid CIDR or address. */
  static cidrList(cidr: string): IpRange | null {
    let list = cidrCache.get(cidr);
    if (list === undefined) {
      list = buildCidr(cidr);
      if (cidrCache.size >= 1000) cidrCache.clear();
      cidrCache.set(cidr, list);
    }
    return list;
  }

  /** Numeric comparison (gt/gte/lt/lte). Non-numeric input -> no match. */
  private static matchNumeric(value: any, pattern: string, op: 'gt' | 'gte' | 'lt' | 'lte'): boolean {
    if (typeof value !== 'number' && typeof value !== 'string') return false;
    let a = typeof value === 'number' ? value : numberCache.get(value);
    if (a === undefined) {
      a = (value as string).trim() === '' ? Number.NaN : Number(value);
      if (numberCache.size >= 1000) numberCache.clear();
      numberCache.set(value as string, a);
    }
    const b = Number(pattern);
    if (Number.isNaN(a) || Number.isNaN(b)) return false;

    switch (op) {
      case 'gt':
        return a > b;
      case 'gte':
        return a >= b;
      case 'lt':
        return a < b;
      case 'lte':
        return a <= b;
    }
  }

  /**
   * SigmaHQ base64offset: produce the three encodings covering the possible
   * byte alignments of the pattern inside a larger base64 blob.
   */
  private static base64Offsets(bytes: Uint8Array): string[] {
    const startOffsets = [0, 2, 3];
    const results: string[] = [];

    for (let i = 0; i < 3; i++) {
      const encoded = base64(concat(new Uint8Array(i).fill(0x20), bytes));
      // The trailing characters depend on what follows the value.
      const end = [0, 3, 2][(bytes.length + i) % 3];
      results.push(encoded.slice(startOffsets[i], encoded.length - end));
    }

    return results;
  }

  /**
   * Get nested field value using dot notation
   * Example: "metadata.user.id" -> logData.metadata.user.id
   */
  static getNestedField(obj: Record<string, any>, path: string, walked?: { elements: number }): any {
    if (Object.prototype.hasOwnProperty.call(obj, path)) {
      return obj[path];
    }

    return follow(obj, path.split('.'), 0, 0, walked);
  }
}

/**
 * Walk a path. A list met on the way stands for each of its elements, and what
 * they hold is returned as one list.
 */
function follow(
  current: any,
  parts: string[],
  index: number,
  depth: number,
  walked?: { elements: number }
): any {
  if (index === parts.length) return current;
  if (current === null || typeof current !== 'object' || depth > MAX_TEXT_DEPTH) return undefined;
  if (Object.prototype.hasOwnProperty.call(current, parts[index])) {
    return follow(current[parts[index]], parts, index + 1, depth + 1, walked);
  }
  if (!Array.isArray(current)) return undefined;
  const found: unknown[] = [];
  for (const item of current) {
    if (walked) walked.elements++;
    const value = follow(item, parts, index, depth + 1, walked);
    if (Array.isArray(value)) {
      for (const inner of value) found.push(inner);
    } else if (value !== undefined) {
      found.push(value);
    }
  }
  return found.length > 0 ? found : undefined;
}

/** An object as the text a rule can search; empty when it is too deep to write. */
function asJson(value: object): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

/**
 * The values a rule value is compared with: each element of a list, and the
 * list joined into one text as earlier versions compared it. Objects are
 * compared as JSON.
 */
function candidates(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object' || value instanceof Date) return [value];
  if (!Array.isArray(value)) return [asJson(value)];
  const out: unknown[] = [];
  let scalars = true;
  const add = (items: unknown[], depth: number) => {
    for (const item of items) {
      if (Array.isArray(item)) {
        scalars = false;
        if (depth < MAX_TEXT_DEPTH) add(item, depth + 1);
      } else if (item !== null && typeof item === 'object') {
        scalars = false;
        out.push(asJson(item));
      } else if (item !== null && item !== undefined) {
        out.push(item);
      }
    }
  };
  add(value, 0);
  if (scalars && value.length !== 1) out.push(value.join(','));
  return out;
}

/** Drop a zone id and leading zeros, which are not part of an address. */
function normalizeIp(value: string): string {
  const address = value.trim().split('%')[0];
  return address.includes('.') ? address.replace(/(^|[.:])0+(?=\d)/g, '$1') : address;
}

/** The network and prefix length of a rule value, or null when it is not a range. */
export function readCidr(cidr: string): [network: string, bits: number] | null {
  const [network, prefix, extra] = cidr.trim().split('/');
  const address = normalizeIp(network);
  const family = ipFamily(address);
  if (family === 0 || extra !== undefined) return null;
  const max = family === 4 ? 32 : 128;
  if (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) return null;
  const bits = prefix === undefined ? max : Number(prefix);
  if (bits > max) return null;
  return [address, bits];
}

function buildCidr(cidr: string): IpRange | null {
  const range = readCidr(cidr);
  return range && ipRange(...range);
}
