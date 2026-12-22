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

import { BlockList, isIP } from 'node:net';
import isSafeRegex from 'safe-regex2';
import { boundedRegexTest, isRegexPoisoned } from './regex-guard.js';
import { MAX_REGEX_PATTERN_LENGTH, splitInlineFlags } from './regex-source.js';
import { parseFieldKey, type Comparator, type ParsedKey } from './modifiers.js';
import { literalText, textMatcher, tooLongToMatch, WINDASH_CHARS, type TextMatcher } from './value-pattern.js';

const regexCache = new Map<string, boolean>();
const cidrCache = new Map<string, BlockList | null>();
const textCache = new WeakMap<object, { raw: string[]; lower: string[] }>();
/** Keyword values with no wildcard, lowercased and unescaped; null for the others. */
const plainKeywords = new Map<string, string | null>();

/** Keywords and fields do not look deeper than this into a log. */
const MAX_TEXT_DEPTH = 64;
/**
 * What one rule may do on one log. It gives up only when it has both run for
 * longer than the limit and done more work than any healthy rule does, so that
 * a loaded server does not cost a healthy rule its turn. Work is counted in
 * units of about a nanosecond. Regular expressions and large wildcard searches
 * cannot be counted that way: their own time is measured.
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

/** What one rule has done on one log. */
export interface Budget {
  limitMs: number;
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
  if (budget.work > MIN_GIVE_UP_WORK && performance.now() - budget.started > budget.limitMs) giveUp(budget);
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
/** A wildcard search over this much (text length times value length) is timed. */
const HEAVY_SEARCH = 1_000_000;

/** The values of one field of one log, prepared once however many rules read it. */
interface Compared {
  values: unknown[];
  /** As text, "" for an absent value. */
  texts: string[];
  folded?: string[];
  set?: Set<string>;
  foldedSet?: Set<string>;
}

const comparedCache = new WeakMap<object, Map<string, Compared>>();

function compared(logData: Record<string, any>, field: string): Compared {
  let fields = comparedCache.get(logData);
  if (!fields) comparedCache.set(logData, (fields = new Map()));
  let known = fields.get(field);
  if (!known) {
    const values = candidates(SigmaFieldMatcher.getNestedField(logData, field));
    const texts = values.map((v) => (v === null || v === undefined ? '' : String(v)));
    fields.set(field, (known = { values, texts }));
  }
  return known;
}

const foldedTexts = (c: Compared) => (c.folded ??= c.texts.map((t) => t.toLowerCase()));

/** The present values, to look plain rule values up in. */
function textSet(c: Compared, cased: boolean): Set<string> {
  const present = (texts: string[]) => new Set(texts.filter((_, i) => c.values[i] !== null && c.values[i] !== undefined));
  return cased ? (c.set ??= present(c.texts)) : (c.foldedSet ??= present(foldedTexts(c)));
}

/** The rule values under one key, ready to be compared. */
interface Wanted {
  /** Plain equality: looked up in the set of the log's values. */
  plain: string[];
  /** Everything else, each distinct value once. */
  others: unknown[];
  matchers: Array<TextMatcher | undefined>;
  /** Length of a value with wildcards, else 0. */
  wildcards: number[];
}

const wantedCache = new WeakMap<object, Map<string, Wanted>>();

function prepare(pattern: unknown[], key: ParsedKey, cased: boolean): Wanted {
  const plain: string[] = [];
  const others: unknown[] = [];
  const matchers: Wanted['matchers'] = [];
  const wildcards: number[] = [];
  const equality = !key.comparator && !key.windash && key.encodings.length === 0;

  for (const value of new Set(pattern)) {
    const literal = equality && value !== null ? literalText(String(value)) : null;
    if (literal !== null) {
      plain.push(cased ? literal : literal.toLowerCase());
      continue;
    }
    others.push(value);
    const comparator = key.comparator;
    const searched =
      value !== null &&
      key.encodings.length === 0 &&
      (!comparator || comparator === 'contains' || comparator === 'startswith' || comparator === 'endswith');
    const wanted = String(value);
    matchers.push(
      searched && !tooLongToMatch(wanted)
        ? textMatcher(cased ? wanted : wanted.toLowerCase(), comparator ?? 'exact', true, key.windash)
        : undefined
    );
    wildcards.push(comparator !== 're' && /[*?]/.test(wanted) ? wanted.length : 0);
  }
  return { plain, others, matchers, wildcards };
}

function wantedFor(pattern: unknown, name: string, key: ParsedKey, cased: boolean): Wanted {
  if (!Array.isArray(pattern)) return prepare([pattern], key, cased);
  let keys = wantedCache.get(pattern);
  if (!keys) wantedCache.set(pattern, (keys = new Map()));
  const id = `${cased ? 1 : 0}|${name}`;
  let wanted = keys.get(id);
  if (!wanted) keys.set(id, (wanted = prepare(pattern, key, cased)));
  return wanted;
}

/** Encoded forms by key and value: windash with base64 writes many. */
const encodedCache = new Map<string, string[]>();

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
        const exists = this.getNestedField(logData, key.field) !== undefined;
        return pattern === true ? exists : !exists;
      }

      const context: ScalarContext = {
        key,
        cased: caseSensitive || key.cased,
        reCased: true,
        issues,
      };
      const found = compared(logData, key.field);
      const wanted = wantedFor(pattern, name, key, context.cased);
      return this.holds(found, wanted, context, budget);
    });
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
    const test = (pattern: unknown, i: number) => {
      const matcher = wanted.matchers[i];
      const texts = matcher && !context.cased ? foldedTexts(found) : found.texts;
      const wildcard = wanted.wildcards[i];
      return found.values.some((value, j) => {
        spend(budget, textCost(texts[j]));
        if (!matcher) {
          return context.key.comparator === 're'
            ? measured(budget, () => this.matchScalar(value, pattern, context))
            : this.matchScalar(value, pattern, context);
        }
        if (value === null || value === undefined) return false;
        return wildcard * texts[j].length > HEAVY_SEARCH
          ? measured(budget, () => matcher(texts[j]))
          : matcher(texts[j]);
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
    let texts = textCache.get(logData);
    if (!texts) {
      const raw: string[] = [];
      this.collectText(logData, raw, 0);
      // Metadata is in a flattened log twice over, by path and by name: once is enough.
      const distinct = [...new Set(raw)];
      textCache.set(logData, (texts = { raw: distinct, lower: distinct.map((t) => t.toLowerCase()) }));
    }
    const context: ScalarContext = {
      key: { ...key, comparator: key.comparator ?? 'contains' },
      cased: caseSensitive || key.cased,
      reCased: true,
      issues,
    };
    const simple = !context.cased && !key.comparator && !key.windash && key.encodings.length === 0;
    const found = (keyword: unknown) => {
      const literal = simple && keyword !== null ? this.plainKeyword(String(keyword)) : null;
      return literal !== null
        ? texts!.lower.some((text) => {
            spend(budget, textCost(text));
            return text.includes(literal);
          })
        : texts!.raw.some((text) => {
            spend(budget, textCost(text));
            return key.comparator === 're'
              ? measured(budget, () => this.matchScalar(text, keyword, context))
              : this.matchScalar(text, keyword, context);
          });
    };
    const distinct = [...new Set(keywords)];
    return key.all ? distinct.every(found) : distinct.some(found);
  }

  private static plainKeyword(value: string): string | null {
    let literal = plainKeywords.get(value);
    if (literal === undefined) {
      literal = literalText(value)?.toLowerCase() ?? null;
      if (plainKeywords.size >= 10_000) plainKeywords.clear();
      plainKeywords.set(value, literal);
    }
    return literal;
  }

  private static collectText(value: unknown, into: string[], depth: number): void {
    if (typeof value === 'string') into.push(value);
    else if (typeof value === 'number') into.push(String(value));
    else if (value && typeof value === 'object' && depth < MAX_TEXT_DEPTH) {
      for (const inner of Object.values(value)) this.collectText(inner, into, depth + 1);
    }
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

    if (key.encodings.length > 0) {
      // base64 is a substring transform in practice: imply contains.
      const position = comparator ?? 'contains';
      const id = `${key.encodings.join()}|${key.windash ? 1 : 0}|${String(pattern)}`;
      let forms = encodedCache.get(id);
      if (!forms) {
        if (encodedCache.size >= 5000) encodedCache.clear();
        encodedCache.set(id, (forms = this.encode(String(pattern), key)));
      }
      return forms.some((candidate) => {
        const v = context.cased ? value : value.toLowerCase();
        const p = context.cased ? candidate : candidate.toLowerCase();
        if (position === 'startswith') return v.startsWith(p);
        if (position === 'endswith') return v.endsWith(p);
        return v.includes(p);
      });
    }

    const wanted = String(pattern);
    if (tooLongToMatch(wanted)) {
      context.issues?.push('A value with wildcards is too long and was not searched');
      return false;
    }
    return textMatcher(wanted, comparator ?? 'exact', context.cased, key.windash)(value);
  }

  /** The strings a value can look like once the transforms are applied. */
  private static encode(pattern: string, key: ParsedKey): string[] {
    const text = literalText(pattern) ?? pattern;
    let items: Buffer[] = (key.windash ? this.windashVariants(text) : [text]).map((t) => Buffer.from(t, 'utf8'));
    const results: string[] = [];

    for (const encoding of key.encodings) {
      switch (encoding) {
        case 'utf16le':
        case 'wide':
          items = items.map((b) => Buffer.from(b.toString('utf8'), 'utf16le'));
          break;
        case 'utf16':
          items = items.map((b) =>
            Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(b.toString('utf8'), 'utf16le')])
          );
          break;
        case 'utf16be':
          items = items.map((b) => Buffer.from(b.toString('utf8'), 'utf16le').swap16());
          break;
        case 'base64':
          results.push(...items.map((b) => b.toString('base64')));
          break;
        case 'base64offset':
          results.push(...items.flatMap((b) => this.base64Offsets(b)));
          break;
      }
    }
    return results.length > 0 ? results : items.map((b) => b.toString('latin1'));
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
    let allowed = regexCache.get(key);
    if (allowed === undefined) {
      // Cheap static pre-filter. It is NOT sufficient (overlapping alternation
      // like (a|aa)+$ passes it), so the match itself is also time-boxed.
      allowed = pattern.length <= MAX_REGEX_PATTERN_LENGTH && isSafeRegex(pattern);
      if (regexCache.size >= 1000) regexCache.clear();
      regexCache.set(key, allowed);
    }
    if (!allowed) {
      context.issues?.push('A regular expression is invalid or too expensive and was not run');
      return false;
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
    const address = normalizeIp(value);
    const family = isIP(address);
    if (!list || family === 0) return false;
    return list.check(address, family === 4 ? 'ipv4' : 'ipv6');
  }

  /** The range as a BlockList, or null when it is not a valid CIDR or address. */
  static cidrList(cidr: string): BlockList | null {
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
    if (typeof value !== 'number' && (typeof value !== 'string' || value.trim() === '')) return false;
    const a = Number(value);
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
  private static base64Offsets(buf: Buffer): string[] {
    const startOffsets = [0, 2, 3];
    const results: string[] = [];

    for (let i = 0; i < 3; i++) {
      const encoded = Buffer.concat([Buffer.alloc(i, 0x20), buf]).toString('base64');
      // The trailing characters depend on what follows the value.
      const end = [0, 3, 2][(buf.length + i) % 3];
      results.push(encoded.slice(startOffsets[i], encoded.length - end));
    }

    return results;
  }

  /**
   * Get nested field value using dot notation
   * Example: "metadata.user.id" -> logData.metadata.user.id
   */
  static getNestedField(obj: Record<string, any>, path: string): any {
    if (Object.prototype.hasOwnProperty.call(obj, path)) {
      return obj[path];
    }

    return follow(obj, path.split('.'), 0);
  }
}

/**
 * Walk a path. A list met on the way stands for each of its elements, and what
 * they hold is returned as one list.
 */
function follow(current: any, parts: string[], index: number, depth = 0): any {
  if (index === parts.length) return current;
  if (current === null || typeof current !== 'object' || depth > MAX_TEXT_DEPTH) return undefined;
  if (Object.prototype.hasOwnProperty.call(current, parts[index])) {
    return follow(current[parts[index]], parts, index + 1, depth + 1);
  }
  if (!Array.isArray(current)) return undefined;
  const found: unknown[] = [];
  for (const item of current) {
    const value = follow(item, parts, index, depth + 1);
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

/** Drop a zone id and leading zeros, which node:net refuses. */
function normalizeIp(value: string): string {
  const address = value.trim().split('%')[0];
  return address.includes('.') ? address.replace(/(^|[.:])0+(?=\d)/g, '$1') : address;
}

function buildCidr(cidr: string): BlockList | null {
  const [network, prefix, extra] = cidr.trim().split('/');
  const address = normalizeIp(network);
  const family = isIP(address);
  if (family === 0 || extra !== undefined) return null;
  const max = family === 4 ? 32 : 128;
  if (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) return null;
  const bits = prefix === undefined ? max : Number(prefix);
  if (bits > max) return null;
  const list = new BlockList();
  list.addSubnet(address, bits, family === 4 ? 'ipv4' : 'ipv6');
  return list;
}
