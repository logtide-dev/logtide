// ============================================================================
// Attribute tokens: the index for equality on span attributes
// ============================================================================
// MongoDB cannot index fields whose names contain a dot (`http.route`), a
// wildcard index included. So a span carries one number per attribute value in
// `attribute_tokens`, and (project_id, attribute_tokens, time) is indexed.
//
// A token is the day of the span plus 38 bits of hash of the key and the text
// of its value. The day keeps the inserts of today inside one part of the
// index, which stays in memory; hashes alone would touch all of it. A search
// asks for one token per day of its range.
//
// Tokens only narrow: the predicate on the attributes stays in the query and
// decides, so a hash collision costs one document read. What must hold is
// that a span matching `equals` has the token asked for, hence:
// - a nested value has the dotted path as key, because `a.b` finds both;
// - numbers whose text may not be what JavaScript writes (fractions,
//   beyond 2^53, -0) share one token per key;
// - a span with too many values has one "look at me" token on top;
// - spans stored before this field have none: the search asks for null too,
//   and `time` in the index keeps that to the old spans of the range.
//
// The hash, the limits and NOT_INDEXED are part of the stored format: changing
// them makes stored spans unfindable. Adding a key to NOT_INDEXED is safe.

import type { Document } from 'mongodb';
import type { MetadataFilter } from '../../core/types.js';

export const ATTRIBUTE_TOKENS_FIELD = 'attribute_tokens';
export const ATTRIBUTE_TOKENS_INDEX = { project_id: 1, [ATTRIBUTE_TOKENS_FIELD]: 1, time: 1 };
export const ATTRIBUTE_TOKENS_INDEX_NAME = 'idx_span_attributes';
/**
 * Up to this many candidates the span list reads them through the index. With
 * more, the value is common: an index in the order of the sort finds a page
 * after a few hundred spans, the plan the list had before the tokens.
 */
export const ATTRIBUTE_TOKENS_RARE = 2000;

const DAY_MS = 86_400_000;
/** 15 bits of day and 38 of hash fill the 53 bits of a double. */
const DAYS = 2 ** 15;
const HASH_RANGE = 2 ** 38;
const MAX_TOKENS = 200;
/** A longer value is a text, not something to look up: its equality reads the range. */
const MAX_VALUE_LENGTH = 256;
/** Tokens per query: beyond, the list costs more than it saves. */
const MAX_QUERY_TOKENS = 2000;

/** Attributes with a handful of values: they would fill a third of the index and narrow nothing. */
const NOT_INDEXED =
  /^(http\.(request\.)?method|http\.(scheme|flavor|version)|url\.scheme|(network|net|telemetry)\..*|server\.port|db\.(system|name|namespace|operation)(\.name)?|user_agent\.original|gen_ai\.(system|operation\.name|provider\.name))$/s;

/** Key spaces of the hash: the text of a value, the numbers without a certain text, the overfull spans. */
const TEXT = 't';
const NUMBER = 'n';
const OVERFULL = 'o';

/** cyrb53 cut to 38 bits: two multiplicative hashes over the UTF-16 units. */
function hash38(s: string): number {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (b & 63) * 2 ** 32 + (a >>> 0);
}

const hashOf = (space: string, key: string, text: string): number => hash38(`${space}${key}\0${text}`);
const dayOf = (ms: number): number => Math.floor(ms / DAY_MS);
const token = (day: number, hash: number): number => (((day % DAYS) + DAYS) % DAYS) * HASH_RANGE + hash;

/** Integers MongoDB ($toString) and JavaScript write as the same digits; from 2^53 on MongoDB writes 1e+16. */
const isPlainInteger = (n: number): boolean => Number.isSafeInteger(n) && !Object.is(n, -0);

function collect(value: unknown, key: string, out: Set<number>): void {
  if (out.size > MAX_TOKENS) return;
  switch (typeof value) {
    case 'string':
      if (value.length <= MAX_VALUE_LENGTH && !NOT_INDEXED.test(key)) out.add(hashOf(TEXT, key, value));
      return;
    case 'boolean':
      if (!NOT_INDEXED.test(key)) out.add(hashOf(TEXT, key, String(value)));
      return;
    case 'number':
    case 'bigint':
      if (NOT_INDEXED.test(key)) return;
      if (typeof value === 'number' && isPlainInteger(value)) out.add(hashOf(TEXT, key, String(value)));
      else out.add(hashOf(NUMBER, key, ''));
      return;
    case 'object':
      // Arrays, dates and null have no text. A BSON number (a copied document) is a number.
      if (value === null || Array.isArray(value) || value instanceof Date) return;
      if ('_bsontype' in value) {
        if (!NOT_INDEXED.test(key)) out.add(hashOf(NUMBER, key, '')).add(hashOf(TEXT, key, String(value)));
        return;
      }
      for (const [k, v] of Object.entries(value)) collect(v, `${key}.${k}`, out);
  }
}

/** The tokens of a span to store (an empty list too: only older spans have no field). */
export function attributeTokens(attributes: Record<string, unknown> | null | undefined, time: Date): number[] {
  const hashes = new Set<number>();
  for (const [key, value] of Object.entries(attributes ?? {})) collect(value, key, hashes);
  if (hashes.size > MAX_TOKENS) {
    hashes.clear();
    hashes.add(hashOf(OVERFULL, '', ''));
  }
  const day = dayOf(time.getTime());
  return [...hashes].map((hash) => token(day, hash));
}

/** Text that a stored number other than a plain integer may have (or compare equal to: 0 and -0). */
function mayBeOtherNumber(value: string): boolean {
  if (value === '0') return true;
  return /^[-+.\d]|^(inf|nan)/i.test(value) && !(/^-?[1-9]\d{0,15}$/.test(value) && isPlainInteger(Number(value)));
}

/**
 * The clauses that find the spans of `[from, to]` (`time`) which can match the
 * `equals` and `in` filters on `attributes`, one per filter; none for a filter
 * the tokens cannot answer. They go beside the filters, never in their place.
 */
export function attributeTokenClauses(filters: MetadataFilter[], from: Date, to: Date): Document[] {
  const first = dayOf(from.getTime());
  const days = dayOf(to.getTime()) - first + 1;
  if (!(days >= 1)) return [];
  const clauses: Document[] = [];
  for (const f of filters) {
    if (f.op !== 'equals' && f.op !== 'in') continue;
    const values = f.op === 'in' ? f.values ?? [] : [f.value ?? ''];
    if (values.length === 0 || NOT_INDEXED.test(f.key) || values.some((v) => v.length > MAX_VALUE_LENGTH)) continue;
    const hashes = new Set([hashOf(OVERFULL, '', '')]);
    for (const value of values) {
      hashes.add(hashOf(TEXT, f.key, value));
      if (mayBeOtherNumber(value)) hashes.add(hashOf(NUMBER, f.key, ''));
    }
    if (hashes.size * days > MAX_QUERY_TOKENS) continue;
    const tokens = Array.from({ length: days }, (_, i) => [...hashes].map((hash) => token(first + i, hash))).flat();
    clauses.push({ [ATTRIBUTE_TOKENS_FIELD]: { $in: [null, ...tokens] } });
  }
  return clauses;
}
