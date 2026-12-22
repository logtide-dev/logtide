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

  const pattern: Token[] = [
    ...(position === 'contains' || position === 'endswith' ? [ANY_MANY as Token] : []),
    ...tokens,
    ...(position === 'contains' || position === 'startswith' ? [ANY_MANY as Token] : []),
  ];
  return (text) => glob(pattern, fold(text));
}

/** Linear two pointer glob: O(text * pattern) at worst. */
function glob(pattern: Token[], text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    const token = pattern[p];
    if (token === ANY_MANY) {
      star = p++;
      mark = t;
    } else if (
      token === ANY_ONE ||
      (token === DASH && WINDASH_CHARS.includes(text[t])) ||
      token === text[t]
    ) {
      p++;
      t++;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === ANY_MANY) p++;
  return p === pattern.length;
}
