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
import { literalText, textMatcher, tooLongToMatch, WINDASH_CHARS } from './value-pattern.js';

const regexCache = new Map<string, boolean>();
const cidrCache = new Map<string, BlockList | null>();
const textCache = new WeakMap<object, { raw: string[]; lower: string[] }>();
/** Keyword values with no wildcard, lowercased and unescaped; null for the others. */
const plainKeywords = new Map<string, string | null>();

/** Keywords and fields do not look deeper than this into a log. */
const MAX_TEXT_DEPTH = 64;
/** Elements of a list compared one by one. */
const MAX_LIST_VALUES = 10_000;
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
    issues?: MatchIssues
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
        return this.matchKeywords(logData, [].concat(pattern), key, caseSensitive, issues);
      }

      const fieldValue = this.getNestedField(logData, key.field);

      // |exists is a presence check, not a value match.
      if (key.exists) {
        const exists = fieldValue !== undefined;
        return pattern === true ? exists : !exists;
      }

      const context: ScalarContext = {
        key,
        cased: caseSensitive || key.cased,
        reCased: true,
        issues,
      };
      const values = candidates(fieldValue);
      const holds = (p: unknown) => values.some((v) => this.matchScalar(v, p, context));
      if (Array.isArray(pattern)) {
        // |all flips the default OR over a value list into AND.
        return key.all ? pattern.every(holds) : pattern.some(holds);
      }
      return holds(pattern);
    });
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
    issues?: MatchIssues
  ): boolean {
    let texts = textCache.get(logData);
    if (!texts) {
      const raw: string[] = [];
      this.collectText(logData, raw, 0);
      textCache.set(logData, (texts = { raw, lower: raw.map((t) => t.toLowerCase()) }));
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
        ? texts!.lower.some((text) => text.includes(literal))
        : texts!.raw.some((text) => this.matchScalar(text, keyword, context));
    };
    return key.all ? keywords.every(found) : keywords.some(found);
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
      return this.encode(String(pattern), key).some((candidate) => {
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
      for (const inner of value) if (found.length < MAX_LIST_VALUES) found.push(inner);
    } else if (value !== undefined && found.length < MAX_LIST_VALUES) {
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
      if (out.length >= MAX_LIST_VALUES) return;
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
