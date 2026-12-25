/**
 * Sigma string values: "*" and "?" wildcards, backslash escapes, and the dash
 * variants of |windash. Matching never uses a regular expression, so a value
 * with many wildcards cannot backtrack exponentially.
 */

export const ANY_ONE = 1;
export const ANY_MANY = 2;
export const DASH = 3;

export type Token = string | typeof ANY_ONE | typeof ANY_MANY | typeof DASH;

/** The characters |windash treats as one: hyphen, slash, en dash, em dash, horizontal bar. */
export const WINDASH_CHARS = ['-', '/', '\u2013', '\u2014', '\u2015'];

/**
 * Split a rule value into literal characters and wildcards. "\*" and "\?" are
 * literal, "\\" is one backslash, any other backslash stays as it is.
 */
export function tokenize(value: string, windash = false): Token[] {
  const tokens: Token[] = [];
  for (let i = 0; i < value.length; i++) {
    let c = value[i];
    const next = value[i + 1];
    if (c === '\\' && (next === '*' || next === '?' || next === '\\')) {
      c = next;
      i++;
    } else if (c === '*') {
      tokens.push(ANY_MANY);
      continue;
    } else if (c === '?') {
      tokens.push(ANY_ONE);
      continue;
    }
    tokens.push(windash && WINDASH_CHARS.includes(c) ? DASH : c);
  }
  return tokens;
}

export function hasWildcard(tokens: Token[]): boolean {
  return tokens.some((t) => t === ANY_ONE || t === ANY_MANY);
}

/** The value without escapes, or null when it has a wildcard. */
export function literalText(value: string): string | null {
  const tokens = tokenize(value);
  return hasWildcard(tokens) ? null : tokens.join('');
}

export type Position = 'exact' | 'contains' | 'startswith' | 'endswith';

/**
 * Told how many steps a search has taken, about every million of them; it
 * throws to stop the search. One search of a long text can take seconds.
 */
export type Tick = (steps: number) => void;

export type TextMatcher = (text: string, tick?: Tick) => boolean;

const TICK_EVERY = 1_000_000;
/** After this many places where the literal part was found but the rest did not fit. */
const CANDIDATES_BEFORE_LINEAR = 64;

/** Longest value with wildcards (or dash variants) that is matched. */
export const MAX_WILDCARD_VALUE = 1024;

/** True for a value too long to be searched with its wildcards. */
export function tooLongToMatch(value: string): boolean {
  return value.length > MAX_WILDCARD_VALUE && hasWildcard(tokenize(value));
}

const cache = new Map<string, TextMatcher>();

/** A compiled matcher for one rule value. */
export function textMatcher(value: string, position: Position, cased: boolean, windash: boolean): TextMatcher {
  const key = `${position}|${cased ? 1 : 0}|${windash ? 1 : 0}|${value}`;
  let matcher = cache.get(key);
  if (!matcher) {
    matcher = compile(value, position, cased, windash);
    if (cache.size >= 10000) cache.clear();
    cache.set(key, matcher);
  }
  return matcher;
}

function compile(value: string, position: Position, cased: boolean, windash: boolean): TextMatcher {
  const fold = (s: string) => (cased ? s : s.toLowerCase());
  const tokens = tokenize(fold(value), windash);

  if (tokens.every((t) => typeof t === 'string')) {
    const literal = tokens.join('');
    switch (position) {
      case 'exact':
        return (text) => fold(text) === literal;
      case 'contains':
        return (text) => fold(text).includes(literal);
      case 'startswith':
        return (text) => fold(text).startsWith(literal);
      case 'endswith':
        return (text) => fold(text).endsWith(literal);
    }
  }

  if (tokens.length > MAX_WILDCARD_VALUE) return () => false;

  const pattern: Token[] = [
    ...(position === 'contains' || position === 'endswith' ? [ANY_MANY as Token] : []),
    ...tokens,
    ...(position === 'contains' || position === 'startswith' ? [ANY_MANY as Token] : []),
  ];
  const matches = glob(pattern);
  return (text, tick) => matches(fold(text), tick);
}

/** A run of tokens between two "*", with its longest literal stretch. */
interface Piece {
  tokens: Token[];
  literal: string;
  offset: number;
  /** Built the first time the piece is searched bit by bit. */
  masks?: { byCode: Map<number, Uint32Array>; other: Uint32Array };
}

function piece(tokens: Token[]): Piece {
  let literal = '';
  let offset = 0;
  for (let i = 0; i < tokens.length; ) {
    let end = i;
    while (end < tokens.length && typeof tokens[end] === 'string') end++;
    if (end - i > literal.length) {
      literal = tokens.slice(i, end).join('');
      offset = i;
    }
    i = end + 1;
  }
  return { tokens, literal, offset };
}

function fitsAt({ tokens, literal, offset }: Piece, text: string, at: number, literalFound: boolean): boolean {
  for (let i = 0; i < tokens.length; i++) {
    if (literalFound && i === offset) {
      i += literal.length - 1;
      continue;
    }
    const token = tokens[i];
    if (token === ANY_ONE) continue;
    if (token === DASH ? !WINDASH_CHARS.includes(text[at + i]) : token !== text[at + i]) return false;
  }
  return true;
}

/** For each character, the positions of the piece that accept it, one bit each. */
function masksOf({ tokens }: Piece): NonNullable<Piece['masks']> {
  const words = Math.ceil(tokens.length / 32);
  const set = (mask: Uint32Array, i: number) => (mask[i >> 5] |= 1 << (i & 31));
  const other = new Uint32Array(words);
  tokens.forEach((t, i) => {
    if (t === ANY_ONE) set(other, i);
  });
  const byCode = new Map<number, Uint32Array>();
  const at = (c: string) => {
    let mask = byCode.get(c.charCodeAt(0));
    if (!mask) byCode.set(c.charCodeAt(0), (mask = other.slice()));
    return mask;
  };
  tokens.forEach((t, i) => {
    if (t === DASH) for (const c of WINDASH_CHARS) set(at(c), i);
    else if (typeof t === 'string') set(at(t), i);
  });
  return { byCode, other };
}

/**
 * Every position of the piece followed at once, one bit each ("shift and"):
 * each character of the text is read once, whatever the piece holds, so "?"
 * and dashes need no backtracking.
 */
function findByBits(wanted: Piece, text: string, from: number, limit: number, tick?: Tick): number {
  const length = wanted.tokens.length;
  const { byCode, other } = (wanted.masks ??= masksOf(wanted));
  const words = other.length;
  const state = new Uint32Array(words);
  const lastWord = (length - 1) >> 5;
  const lastBit = 1 << ((length - 1) & 31);
  let steps = 0;
  for (let t = from; t < limit; t++) {
    const mask = byCode.get(text.charCodeAt(t)) ?? other;
    let carry = 1;
    for (let w = 0; w < words; w++) {
      const next = state[w] >>> 31;
      state[w] = ((state[w] << 1) | carry) & mask[w];
      carry = next;
    }
    if (state[lastWord] & lastBit) return t - length + 1;
    // A character costs a few steps, plus one per word of the state.
    steps += 4 + words;
    if (steps >= TICK_EVERY) {
      tick?.(steps);
      steps = 0;
    }
  }
  tick?.(steps);
  return -1;
}

/** The first place from `from` where the piece fits and ends by `limit`, or -1. */
function find(wanted: Piece, text: string, from: number, limit: number, tick?: Tick): number {
  const length = wanted.tokens.length;
  const last = limit - length;
  if (from > last) return -1;
  const literal = wanted.literal.length === length;
  if (literal) {
    const at = text.indexOf(wanted.literal, from);
    return at === -1 || at > last ? -1 : at;
  }
  if (wanted.literal === '') return findByBits(wanted, text, from, limit, tick);
  // The literal part is usually rare: look for it, and check the rest around it.
  // When it is everywhere, checking it at every place costs text times piece.
  let tries = 0;
  for (let hit = text.indexOf(wanted.literal, from + wanted.offset); hit !== -1; ) {
    const at = hit - wanted.offset;
    if (at > last) return -1;
    if (fitsAt(wanted, text, at, true)) return at;
    if (++tries === CANDIDATES_BEFORE_LINEAR) return findByBits(wanted, text, at + 1, limit, tick);
    hit = text.indexOf(wanted.literal, hit + 1);
  }
  return -1;
}

/**
 * The pieces between "*" are searched from left to right, the first and last
 * ones held to the ends of the text when the pattern does not start or end
 * with "*". The earliest place of each piece is the best one, so nothing is
 * tried twice.
 */
function glob(pattern: Token[]): TextMatcher {
  const groups: Token[][] = [[]];
  for (const token of pattern) {
    if (token === ANY_MANY) groups.push([]);
    else groups[groups.length - 1].push(token);
  }
  if (groups.length === 1) {
    const only = piece(groups[0]);
    return (text) => text.length === only.tokens.length && fitsAt(only, text, 0, false);
  }
  const head = piece(groups[0]);
  const tail = piece(groups[groups.length - 1]);
  const middle = groups.slice(1, -1).filter((g) => g.length > 0).map(piece);
  return (text, tick) => {
    const end = text.length - tail.tokens.length;
    if (end < head.tokens.length || !fitsAt(head, text, 0, false) || !fitsAt(tail, text, end, false)) return false;
    let from = head.tokens.length;
    for (const wanted of middle) {
      const at = find(wanted, text, from, end, tick);
      if (at === -1) return false;
      from = at + wanted.tokens.length;
    }
    return true;
  };
}
