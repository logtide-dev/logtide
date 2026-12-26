/**
 * A JavaScript regular expression written for another engine with the same
 * meaning: classes such as \w are spelled out, "." says what it leaves out, and
 * ignoring case adds the other letter. What has no equal is refused.
 */

export type RegexDialect = 'postgres' | 'clickhouse';

export class RegexConversionError extends Error {}

export type Range = [from: number, to: number];

const TOP = 0x10ffff;
const DIGIT: Range[] = [[48, 57]];
const WORD: Range[] = [[48, 57], [65, 90], [95, 95], [97, 122]];
const SPACE: Range[] = [
  [9, 13], [32, 32], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f],
  [0x3000, 0x3000], [0xfeff, 0xfeff],
];
const LINE_ENDS: Range[] = [[10, 10], [13, 13], [0x2028, 0x2029]];
const CONTROL: Record<string, number> = { n: 10, r: 13, t: 9, f: 12, v: 11 };
const MAX_REPEAT = 1000;
/** PostgreSQL takes no longer repetition than this: longer ones are written in pieces. */
const POSTGRES_REPEAT = 255;

/** `atom` from `least` to `most` times (null: no end), in pieces PostgreSQL takes. */
function inPieces(atom: string, least: number, most: number | null): string {
  let text = '';
  const times = (count: number, write: (n: number) => string) => {
    for (; count > POSTGRES_REPEAT; count -= POSTGRES_REPEAT) text += atom + write(POSTGRES_REPEAT);
    if (count > 0) text += atom + write(count);
  };
  times(least, (n) => `{${n}}`);
  if (most === null) text += `${atom}*`;
  else times(most - least, (n) => `{0,${n}}`);
  return `(?:${text})`;
}

function normalized(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

function complement(ranges: Range[]): Range[] {
  const out: Range[] = [];
  let next = 0;
  for (const [from, to] of normalized(ranges)) {
    if (from > next) out.push([next, from - 1]);
    next = to + 1;
  }
  if (next <= TOP) out.push([next, TOP]);
  return out;
}

let capitals: Map<string, Range[]> | undefined;

/** Every character that is `small` in lower case, itself included. */
export function lettersOf(small: string): Range[] {
  if (!capitals) {
    capitals = new Map();
    for (let code = 0x41; code < 0xd800; code++) add(code);
    for (let code = 0xe000; code <= 0xffff; code++) add(code);
  }
  return [[small.charCodeAt(0), small.charCodeAt(0)], ...(capitals.get(small) ?? [])];
}

function add(code: number): void {
  const c = String.fromCharCode(code);
  const small = c.toLowerCase();
  if (small === c) return;
  const known = capitals!.get(small);
  if (known) known.push([code, code]);
  else capitals!.set(small, [[code, code]]);
}

function refuse(what: string): never {
  throw new RegexConversionError(`The regular expression uses ${what}, which has no equal in a query`);
}

function escaped(code: number, dialect: RegexDialect): string {
  const c = String.fromCodePoint(code);
  if (/[0-9A-Za-z]/.test(c)) return c;
  const hex = code.toString(16);
  if (dialect === 'clickhouse') return `\\x{${hex}}`;
  return code > 0xffff ? `\\U${hex.padStart(8, '0')}` : `\\u${hex.padStart(4, '0')}`;
}

/** Any one character of a set. */
export function classFor(set: Range[], dialect: RegexDialect): string {
  const ranges = normalized(set);
  if (ranges.length === 0) return refuse('a class that nothing matches');
  // PostgreSQL texts never hold a zero byte, and neither may an expression.
  if (dialect === 'postgres' && ranges[0][0] === 0 && ranges[ranges.length - 1][1] !== TOP) {
    if (ranges[0][1] === 0) return refuse('a zero byte');
    ranges[0][0] = 1;
  }
  const written = (list: Range[]) =>
    list.map(([from, to]) => (from === to ? escaped(from, dialect) : `${escaped(from, dialect)}-${escaped(to, dialect)}`)).join('');
  if (ranges[ranges.length - 1][1] !== TOP) {
    const [[from, to]] = ranges;
    return ranges.length === 1 && from === to ? escaped(from, dialect) : `[${written(ranges)}]`;
  }
  const left = complement(ranges);
  if (dialect === 'postgres' && left[0]?.[0] === 0) {
    if (left[0][1] === 0) left.shift();
    else left[0][0] = 1;
  }
  if (left.length === 0) return dialect === 'postgres' ? '.' : '(?s:.)';
  return `[^${written(left)}]`;
}

export function regexForSql(pattern: string, flags: string, dialect: RegexDialect): string {
  const ignoreCase = flags.includes('i');
  let i = 0;
  const oneOf = (set: Range[]) => classFor(set, dialect);

  const folded = (set: Range[]): Range[] => {
    if (!ignoreCase) return set;
    const ranges = normalized(set);
    const has = (code: number) => ranges.some(([from, to]) => code >= from && code <= to);
    const out = [...ranges];
    for (const [first, last, shift] of [[65, 90, 32], [97, 122, -32]]) {
      for (const [from, to] of ranges) {
        if (from <= last && to >= first) out.push([Math.max(from, first) + shift, Math.min(to, last) + shift]);
      }
    }
    for (const [from, to] of ranges) {
      for (let code = Math.max(from, 128); code <= Math.min(to, 0xffff); code++) {
        const c = String.fromCharCode(code);
        const others = [c.toLowerCase(), c.toUpperCase()].filter((o) => o.length === 1 && o.charCodeAt(0) >= 128);
        if (others.some((o) => !has(o.charCodeAt(0)))) refuse('letters outside ASCII while ignoring case');
      }
    }
    return out;
  };

  const literal = (code: number) => {
    if (code >= 0xd800 && code <= 0xdfff) refuse('a character outside the basic plane');
    return code;
  };

  /** After a backslash: a set, or one character. */
  const escape = (inClass: boolean): Range[] | number => {
    const c = pattern[i++];
    if (c === undefined) return refuse('a backslash at the end');
    switch (c) {
      case 'd':
        return DIGIT;
      case 'D':
        return complement(DIGIT);
      case 'w':
        return WORD;
      case 'W':
        return complement(WORD);
      case 's':
        return SPACE;
      case 'S':
        return complement(SPACE);
    }
    if (c in CONTROL) return CONTROL[c];
    if (c === 'b' && inClass) return 8;
    if (c === '0' && !/\d/.test(pattern[i] ?? '')) return 0;
    if (c === 'x' || c === 'u') {
      const length = c === 'x' ? 2 : 4;
      const hex = pattern.slice(i, i + length);
      if (hex.length !== length || !/^[\da-f]+$/i.test(hex)) return refuse(`\\${c}`);
      i += length;
      return literal(parseInt(hex, 16));
    }
    if (/[0-9A-Za-z]/.test(c)) return refuse(`\\${c}`);
    return literal(c.charCodeAt(0));
  };

  const readClass = (): string => {
    const negated = pattern[i] === '^';
    if (negated) i++;
    const set: Range[] = [];
    const member = (): Range[] | number => {
      if (i >= pattern.length) return refuse('a class that is not closed');
      const c = pattern[i++];
      return c === '\\' ? escape(true) : literal(c.charCodeAt(0));
    };
    while (pattern[i] !== ']') {
      const from = member();
      if (pattern[i] === '-' && pattern[i + 1] !== ']' && i + 1 < pattern.length) {
        i++;
        const to = member();
        if (typeof from === 'number' && typeof to === 'number') set.push([from, to]);
        else for (const part of [from, 45, to]) set.push(...(typeof part === 'number' ? [[part, part] as Range] : part));
      } else set.push(...(typeof from === 'number' ? [[from, from] as Range] : from));
    }
    i++;
    const wanted = folded(set.map(([from, to]) => [from, to]));
    return oneOf(negated ? complement(wanted) : wanted);
  };

  /** What was read, and how many times its longest repetition is written out. */
  interface Read {
    text: string;
    repeats: number;
  }

  const alternatives = (): Read => {
    const branches = [branch()];
    while (pattern[i] === '|') {
      i++;
      branches.push(branch());
    }
    return { text: branches.map((b) => b.text).join('|'), repeats: Math.max(...branches.map((b) => b.repeats)) };
  };

  const branch = (): Read => {
    let text = '';
    let repeats = 1;
    while (i < pattern.length && pattern[i] !== '|' && pattern[i] !== ')') {
      const atom = readAtom();
      const times = atom.quantifiable ? quantifier() : null;
      if (times) {
        atom.text = dialect === 'postgres' && times.repeats > POSTGRES_REPEAT ? inPieces(atom.text, times.least, times.most) : atom.text + times.text;
        atom.repeats *= Math.max(1, times.repeats);
        if (atom.repeats > MAX_REPEAT) refuse('too many repetitions');
      }
      text += atom.text;
      repeats = Math.max(repeats, atom.repeats);
    }
    return { text, repeats };
  };

  const quantifier = (): (Read & { least: number; most: number | null }) | null => {
    const found = /^(?:[*+?]|\{(\d+)(?:,(\d*))?\})/.exec(pattern.slice(i));
    if (!found) return null;
    i += found[0].length;
    // Lazy or not, the same texts match.
    if (pattern[i] === '?') i++;
    const repeats = Math.max(Number(found[1] ?? 1), Number(found[2] || 1));
    const least = Number(found[1] ?? 0);
    return { text: found[0], repeats, least, most: found[2] === undefined ? least : found[2] === '' ? null : Number(found[2]) };
  };

  const readAtom = (): Read & { quantifiable: boolean } => {
    const one = (text: string, quantifiable = true) => ({ text, repeats: 1, quantifiable });
    const c = pattern[i++];
    switch (c) {
      case '^':
      case '$':
        if (flags.includes('m')) refuse(`"${c}" at every line (the m flag)`);
        return one(c, false);
      case '.':
        return one(oneOf(flags.includes('s') ? [[0, TOP]] : complement(LINE_ENDS)));
      case '[':
        return one(readClass());
      case '(': {
        if (pattern[i] === '?') {
          const kind = /^\?(?::|<[A-Za-z_$][\w$]*>)/.exec(pattern.slice(i));
          if (!kind) return refuse('a look-around or an inline option');
          i += kind[0].length;
        }
        const inner = alternatives();
        if (pattern[i++] !== ')') refuse('a group that is not closed');
        return { text: `(?:${inner.text})`, repeats: inner.repeats, quantifiable: true };
      }
      case '\\':
        if (pattern[i] === 'b' || pattern[i] === 'B') {
          const edge = pattern[i++];
          return one(dialect === 'postgres' ? (edge === 'b' ? '\\y' : '\\Y') : `\\${edge}`, false);
        }
        break;
    }
    const code = c === '\\' ? escape(false) : literal(c.charCodeAt(0));
    return one(oneOf(folded(typeof code === 'number' ? [[code, code]] : code)));
  };

  const { text } = alternatives();
  if (i < pattern.length) refuse('a bracket that is not opened');
  return text;
}
