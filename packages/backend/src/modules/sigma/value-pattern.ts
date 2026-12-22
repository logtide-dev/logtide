/**
 * Sigma string values: "*" and "?" wildcards, backslash escapes, and the dash
 * variants of |windash. Matching never uses a regular expression, so a value
 * with many wildcards cannot backtrack exponentially.
 */

const ANY_ONE = 1;
const ANY_MANY = 2;
const DASH = 3;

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

export type TextMatcher = (text: string) => boolean;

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
  return (text) => matches(fold(text));
}

/** A run of tokens between two "*", with its longest literal stretch. */
interface Piece {
  tokens: Token[];
  literal: string;
  offset: number;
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

/** The first place from `from` where the piece fits and ends by `limit`, or -1. */
function find(wanted: Piece, text: string, from: number, limit: number): number {
  const last = limit - wanted.tokens.length;
  if (wanted.literal === '') {
    for (let at = from; at <= last; at++) if (fitsAt(wanted, text, at, false)) return at;
    return -1;
  }
  for (let hit = text.indexOf(wanted.literal, from + wanted.offset); hit !== -1; ) {
    const at = hit - wanted.offset;
    if (at > last) return -1;
    if (fitsAt(wanted, text, at, true)) return at;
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
function glob(pattern: Token[]): (text: string) => boolean {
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
  return (text) => {
    const end = text.length - tail.tokens.length;
    if (end < head.tokens.length || !fitsAt(head, text, 0, false) || !fitsAt(tail, text, end, false)) return false;
    let from = head.tokens.length;
    for (const wanted of middle) {
      const at = find(wanted, text, from, end);
      if (at === -1) return false;
      from = at + wanted.tokens.length;
    }
    return true;
  };
}
