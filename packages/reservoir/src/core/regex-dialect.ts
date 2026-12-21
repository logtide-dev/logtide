// ============================================================================
// One regex, four engines
// ============================================================================
// Rewrites a parsed LogRegex for PostgreSQL (ARE), ClickHouse (RE2), MongoDB
// (PCRE2) and JavaScript, so the same query finds the same values everywhere:
//
// - `.` is any character but a newline (RE2 in ClickHouse and PostgreSQL take
//   newlines by default);
// - `^` and `$` are the ends of the whole value (PCRE `$` also matches before
//   a final newline);
// - `\d \w \s \b` are ASCII (PostgreSQL and UCP classes are not, and `\b` is
//   a backspace in PostgreSQL);
// - ignoring case is written into the pattern as classes, since each engine
//   folds differently: a character stands for its lower and upper case forms.
//
// MongoDB cannot interrupt a regex inside one value and tries every start
// position, so it only gets forms whose time grows linearly with the value
// (see toPcre); anything else is refused.

import type { LogRegex, RegexClassItem, RegexNode } from '@logtide/shared';
import type { EngineType } from './types.js';

type Dialect = 'postgres' | 're2' | 'pcre' | 'js';

/** Sorted, disjoint, inclusive code point ranges. */
type Ranges = [number, number][];

const MAX_CP = 0x10ffff;
const NEWLINE = 10;

const SHORTHANDS: Record<'d' | 'w' | 's', Ranges> = {
  d: [[48, 57]],
  w: [[48, 57], [65, 90], [95, 95], [97, 122]],
  s: [[9, 13], [32, 32]],
};

function normalize(ranges: Ranges): Ranges {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: Ranges = [];
  for (const [from, to] of sorted) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

function complement(ranges: Ranges): Ranges {
  const out: Ranges = [];
  let next = 0;
  for (const [from, to] of ranges) {
    if (from > next) out.push([next, from - 1]);
    next = to + 1;
  }
  if (next <= MAX_CP) out.push([next, MAX_CP]);
  return out;
}

const contains = (ranges: Ranges, cp: number): boolean => ranges.some(([from, to]) => cp >= from && cp <= to);
const overlaps = (a: Ranges, b: Ranges): boolean => a.some(([f, t]) => b.some(([g, u]) => f <= u && g <= t));

/** Code points with another case form, computed once (no script above the SMP has case). */
let cased: number[] | null = null;
function casedCodePoints(): number[] {
  if (cased) return cased;
  cased = [];
  for (let cp = 0; cp < 0x20000; cp++) {
    const ch = String.fromCodePoint(cp);
    if (ch.toLowerCase() !== ch || ch.toUpperCase() !== ch) cased.push(cp);
  }
  return cased;
}

const caseCache = new Map<number, number[]>();
function caseForms(cp: number): number[] {
  let forms = caseCache.get(cp);
  if (forms) return forms;
  const seen = new Set([cp]);
  for (const one of seen) {
    const ch = String.fromCodePoint(one);
    for (const other of [ch.toLowerCase(), ch.toUpperCase()]) {
      const first = other.codePointAt(0)!;
      // A mapping to several characters (ß to SS) is not a form of one.
      if (other === String.fromCodePoint(first)) seen.add(first);
    }
  }
  forms = [...seen];
  caseCache.set(cp, forms);
  return forms;
}

function foldRanges(ranges: Ranges): Ranges {
  const extra: Ranges = [];
  for (const cp of casedCodePoints()) {
    if (contains(ranges, cp)) for (const form of caseForms(cp)) extra.push([form, form]);
  }
  return normalize([...ranges, ...extra]);
}

/** The code points one character of the pattern can be, `negated` still unapplied. */
function listed(node: RegexNode, ignoreCase: boolean): { ranges: Ranges; negated: boolean } {
  if (node.type === 'any') return { ranges: [[NEWLINE, NEWLINE]], negated: true };
  const items: RegexClassItem[] =
    node.type === 'char' ? [{ from: node.cp, to: node.cp }] : (node as Extract<RegexNode, { type: 'set' }>).items;
  const ranges = normalize(
    items.flatMap((item): Ranges => ('shorthand' in item ? SHORTHANDS[item.shorthand] : [[item.from, item.to]]))
  );
  return { ranges: ignoreCase ? foldRanges(ranges) : ranges, negated: node.type === 'set' && node.negated };
}

const isAtom = (node: RegexNode): boolean => node.type === 'char' || node.type === 'any' || node.type === 'set';

function atomSet(node: RegexNode, ignoreCase: boolean): Ranges {
  const { ranges, negated } = listed(node, ignoreCase);
  return negated ? complement(ranges) : ranges;
}

// ----------------------------------------------------------------------------
// Writing
// ----------------------------------------------------------------------------

const hex = (cp: number, width: number): string => cp.toString(16).padStart(width, '0');

/** One code point, outside or inside a class. */
function literal(cp: number, dialect: Dialect): string {
  if (cp === 9) return '\\t';
  if (cp === NEWLINE) return '\\n';
  if (cp === 13) return '\\r';
  if (cp < 32 || cp === 127) {
    if (dialect === 'postgres') return `\\u${hex(cp, 4)}`;
    return dialect === 'js' ? `\\x${hex(cp, 2)}` : `\\x{${hex(cp, 2)}}`;
  }
  const ch = String.fromCodePoint(cp);
  if (cp > 127 || /[0-9A-Za-z _]/.test(ch)) return ch;
  return `\\${ch}`;
}

const classBody = (ranges: Ranges, dialect: Dialect): string =>
  ranges
    .map(([from, to]) =>
      from === to
        ? literal(from, dialect)
        : `${literal(from, dialect)}${to === from + 1 ? '' : '-'}${literal(to, dialect)}`
    )
    .join('');

/** Surrogates are not characters: no stored value holds one. */
const withoutSurrogates = (ranges: Ranges): Ranges =>
  ranges.flatMap(([from, to]): Ranges => {
    if (to < 0xd800 || from > 0xdfff) return [[from, to]];
    const out: Ranges = [];
    if (from < 0xd800) out.push([from, 0xd7ff]);
    if (to > 0xdfff) out.push([0xe000, to]);
    return out;
  });

/** A set for JavaScript without the `u` flag (the worker pool takes no flags): surrogate pairs spelled out. */
function jsSet(ranges: Ranges): string {
  const unit = (u: number): string => `\\u${hex(u, 4)}`;
  const span = (a: number, b: number): string => (a === b ? unit(a) : `[${unit(a)}-${unit(b)}]`);
  const bmp: string[] = [];
  const astral: string[] = [];
  for (const [from, to] of withoutSurrogates(ranges)) {
    if (from <= 0xffff) bmp.push(from === Math.min(to, 0xffff) ? unit(from) : `${unit(from)}-${unit(Math.min(to, 0xffff))}`);
    if (to <= 0xffff) continue;
    const low = Math.max(from, 0x10000) - 0x10000;
    const high = to - 0x10000;
    const [h1, l1] = [0xd800 + (low >> 10), 0xdc00 + (low & 0x3ff)];
    const [h2, l2] = [0xd800 + (high >> 10), 0xdc00 + (high & 0x3ff)];
    if (h1 === h2) astral.push(unit(h1) + span(l1, l2));
    else {
      astral.push(unit(h1) + span(l1, 0xdfff));
      if (h2 > h1 + 1) astral.push(span(h1 + 1, h2 - 1) + span(0xdc00, 0xdfff));
      astral.push(unit(h2) + span(0xdc00, l2));
    }
  }
  const options = [...(bmp.length > 0 ? [`[${bmp.join('')}]`] : []), ...astral];
  if (options.length === 0) return '[]';
  return options.length === 1 && astral.length === 0 ? options[0] : `(?:${options.join('|')})`;
}

function writeAtom(node: RegexNode, dialect: Dialect, ignoreCase: boolean): string {
  const { ranges, negated } = listed(node, ignoreCase);
  if (dialect === 'js') return jsSet(negated ? complement(ranges) : ranges);
  if (!negated && ranges.length === 1 && ranges[0][0] === ranges[0][1]) return literal(ranges[0][0], dialect);
  return `[${negated ? '^' : ''}${classBody(withoutSurrogates(ranges), dialect)}]`;
}

const WORD = '[0-9A-Za-z_]';
const BOUNDARY_BY_LOOKAROUND = `(?:(?<=${WORD})(?!${WORD})|(?<!${WORD})(?=${WORD}))`;

function quantifier(min: number, max: number | null): string {
  if (max === null) return min === 0 ? '*' : min === 1 ? '+' : `{${min},}`;
  if (min === 0 && max === 1) return '?';
  return min === max ? `{${min}}` : `{${min},${max}}`;
}

function write(node: RegexNode, dialect: Dialect, ignoreCase: boolean): string {
  const go = (n: RegexNode): string => write(n, dialect, ignoreCase);
  switch (node.type) {
    case 'char':
    case 'any':
    case 'set':
      return writeAtom(node, dialect, ignoreCase);
    case 'start':
      return '^';
    case 'end':
      return dialect === 'pcre' ? '\\z' : '$';
    case 'boundary':
      return dialect === 're2' || dialect === 'js' ? '\\b' : BOUNDARY_BY_LOOKAROUND;
    case 'seq':
      return node.nodes.map(go).join('');
    case 'alt':
      return `(?:${node.options.map(go).join('|')})`;
    case 'repeat': {
      // A class or one escaped character can be repeated as it is.
      const body = go(node.node);
      const single = isAtom(node.node) && /^(\[(\\.|[^\]\\])*\]|\\?.)$/u.test(body);
      return `${single ? body : `(?:${body})`}${quantifier(node.min, node.max)}`;
    }
  }
}

export const toPostgres = (r: LogRegex): string => write(r.ast, 'postgres', r.ignoreCase);
export const toRe2 = (r: LogRegex): string => write(r.ast, 're2', r.ignoreCase);
export const toJs = (r: LogRegex): string => write(r.ast, 'js', r.ignoreCase);

// ----------------------------------------------------------------------------
// MongoDB: only what a backtracking engine runs in linear time
// ----------------------------------------------------------------------------

/** Most ways one start position may be tried. */
const MAX_WAYS = 300;

const MONGO_REFUSED =
  'This regex could run without a time limit on MongoDB, which cannot stop it inside a long value. ';

class Refused {
  constructor(readonly reason: string) {}
}

const refuse = (reason: string): never => {
  throw new Refused(reason);
};

function elements(node: RegexNode): RegexNode[] {
  if (node.type === 'seq') return node.nodes.flatMap(elements);
  return [node];
}

const unbounded = (node: RegexNode): boolean => {
  switch (node.type) {
    case 'seq':
      return node.nodes.some(unbounded);
    case 'alt':
      return node.options.some(unbounded);
    case 'repeat':
      return node.max === null || unbounded(node.node);
    default:
      return false;
  }
};

/** The characters a node can start with, and whether it can match nothing. */
function first(node: RegexNode, ic: boolean): { set: Ranges; empty: boolean } {
  switch (node.type) {
    case 'seq': {
      const set: Ranges = [];
      for (const child of node.nodes) {
        const f = first(child, ic);
        set.push(...f.set);
        if (!f.empty) return { set: normalize(set), empty: false };
      }
      return { set: normalize(set), empty: true };
    }
    case 'alt': {
      const all = node.options.map((o) => first(o, ic));
      return { set: normalize(all.flatMap((f) => f.set)), empty: all.some((f) => f.empty) };
    }
    case 'repeat': {
      const f = first(node.node, ic);
      return { set: f.set, empty: f.empty || node.min === 0 };
    }
    case 'start':
    case 'end':
    case 'boundary':
      return { set: [], empty: true };
    default:
      return { set: atomSet(node, ic), empty: false };
  }
}

/** Upper bound of the ways a sequence can be tried from one position. `follow` is what may come after it. */
function ways(nodes: RegexNode[], ic: boolean, follow: Ranges): number {
  let total = 1;
  nodes.forEach((node, k) => {
    const rest = first({ type: 'seq', nodes: nodes.slice(k + 1) }, ic);
    const after = rest.empty ? normalize([...rest.set, ...follow]) : rest.set;
    if (node.type === 'alt') {
      const firsts = node.options.map((o) => first(o, ic));
      const apart = firsts.every(
        (f, i) => !f.empty && firsts.every((g, j) => i === j || !overlaps(f.set, g.set))
      );
      const each = node.options.map((o) => ways(elements(o), ic, after));
      total *= apart ? Math.max(...each) : each.reduce((a, b) => a + b, 0);
    } else if (node.type === 'repeat') {
      const body = elements(node.node);
      // What can follow one copy: another copy, or what follows the repeat.
      const inner = ways(body, ic, normalize([...first(node.node, ic).set, ...after]));
      const max = node.max ?? node.min;
      let sum = 0;
      for (let n = node.min; n <= max && sum <= MAX_WAYS; n++) sum += Math.min(inner ** n, MAX_WAYS + 1);
      const oneWay = inner === 1 && isAtom(node.node) && !overlaps(atomSet(node.node, ic), after);
      // An unbounded repeat is judged by the loop rules, not counted here.
      total *= node.max === null || oneWay ? (node.max === null ? inner : 1) : sum;
    }
    total = Math.min(total, MAX_WAYS + 1);
  });
  return total;
}

const copies = (r: Extract<RegexNode, { type: 'repeat' }>): RegexNode[] =>
  Array.from({ length: r.min }, () => elements(r.node)).flat();

/**
 * Where a match may start or end anywhere, a repeat at that end adds nothing:
 * `x{2,}y` finds the same values as `x{2}y`. Repeated until a fixed element is
 * first (or last).
 */
function trimEnds(nodes: RegexNode[]): RegexNode[] {
  const out = [...nodes];
  if (out[0]?.type !== 'start') {
    while (out[0]?.type === 'repeat') {
      const repeat = out[0];
      out.splice(0, 1, ...copies(repeat));
    }
  }
  while (out[out.length - 1]?.type === 'repeat') {
    const repeat = out[out.length - 1] as Extract<RegexNode, { type: 'repeat' }>;
    out.splice(out.length - 1, 1, ...copies(repeat));
  }
  return out;
}

/** One character of a fixed-width part, never a newline when `inLine`. */
function fixed(node: RegexNode, ic: boolean, inLine: boolean): boolean {
  if (node.type === 'start' || node.type === 'boundary') return true;
  if (isAtom(node)) return !inLine || !contains(atomSet(node, ic), NEWLINE);
  return node.type === 'repeat' && node.min === node.max && elements(node.node).every((n) => fixed(n, ic, inLine));
}

const isGap = (node: RegexNode): boolean => node.type === 'repeat' && node.max === null && node.node.type === 'any';

/**
 * `A.*B.*C` finds the same values as "the first A of a line, then the first B
 * after it, then C on the same line", which never backs up over a gap. A and B
 * must have a fixed width. Null when the pattern has another shape.
 */
function writeGaps(nodes: RegexNode[], ic: boolean): string | null {
  const parts: RegexNode[][] = [[]];
  for (const node of nodes) {
    if (isGap(node)) {
      const gap = node as Extract<RegexNode, { type: 'repeat' }>;
      // `.{2,}` is `..` and then `.*`.
      for (let n = 0; n < gap.min; n++) parts[parts.length - 1].push(gap.node);
      parts.push([]);
    } else parts[parts.length - 1].push(node);
  }
  if (parts.length === 1) return null;
  const last = parts.pop()!;
  const anchored = parts[0][0]?.type === 'start';
  const lastFits =
    !unbounded({ type: 'seq', nodes: last }) && last.every((n) => n.type !== 'start') && ways(last, ic, []) <= MAX_WAYS;
  if (!lastFits || !parts.every((part, i) => part.every((n) => fixed(n, ic, true) && (n.type !== 'start' || i === 0)))) {
    return null;
  }
  const text = (part: RegexNode[]): string => write({ type: 'seq', nodes: part }, 'pcre', ic);
  const [head, ...middle] = parts;
  const start = anchored ? text(head) : `(?:^|\\n)(?>[^\\n]*?${text(head)})`;
  return `${start}${middle.map((part) => `(?>[^\\n]*?${text(part)})`).join('')}[^\\n]*${text(last)}`;
}

/**
 * The rules for a pattern with open repeats: each repeats one character, only
 * the last may be followed by characters it also takes, and unless the pattern
 * starts at `^` each has before it, at a fixed distance, a character it cannot
 * take (so two start positions never walk the same run).
 */
function checkLoops(nodes: RegexNode[], ic: boolean): void {
  const anchored = nodes[0]?.type === 'start';
  const loops = nodes.flatMap((node, k) => (node.type === 'repeat' && node.max === null ? [k] : []));
  if (nodes.some((n) => (n.type === 'repeat' && n.max === null ? !isAtom(n.node) : unbounded(n)))) {
    refuse('Repeat a single character or class with * + {n,}, not a group.');
  }
  for (const k of loops) {
    const taken = atomSet((nodes[k] as Extract<RegexNode, { type: 'repeat' }>).node, ic);
    if (k !== loops[loops.length - 1]) {
      const rest = first({ type: 'seq', nodes: nodes.slice(k + 1) }, ic);
      if (overlaps(taken, rest.set)) {
        refuse('What follows a * + {n,} must not be a character it also matches; use a bounded repeat like {0,100}.');
      }
    }
    if (anchored) continue;
    let separated = false;
    for (let j = k - 1; j >= 0 && !separated; j--) {
      const node = nodes[j];
      if (!fixed(node, ic, false)) break;
      if (isAtom(node)) separated = !overlaps(atomSet(node, ic), taken);
    }
    if (!separated) {
      refuse(
        'Put before each * + {n,} a fixed character it cannot match (or start with ^), or use a bounded repeat like {0,100}.'
      );
    }
  }
}

function writeAlternative(node: RegexNode, ic: boolean): string {
  const nodes = trimEnds(elements(node));
  if (unbounded({ type: 'seq', nodes })) {
    const gaps = writeGaps(nodes, ic);
    if (gaps !== null) return gaps;
    checkLoops(nodes, ic);
  }
  if (ways(nodes, ic, []) > MAX_WAYS) refuse('It has too many ways to match; use smaller bounds.');
  return write({ type: 'seq', nodes }, 'pcre', ic);
}

function compilePcre(r: LogRegex): string {
  // A group around the whole pattern changes nothing.
  const options = r.ast.type === 'alt' ? r.ast.options : [r.ast];
  const written = options.map((option) => writeAlternative(option, r.ignoreCase));
  return written.length === 1 ? written[0] : written.map((w) => `(?:${w})`).join('|');
}

/** Why MongoDB cannot run this regex; null when it can. */
export function mongoRegexProblem(r: LogRegex): string | null {
  try {
    compilePcre(r);
    return null;
  } catch (err) {
    if (err instanceof Refused) return MONGO_REFUSED + err.reason;
    throw err;
  }
}

/** The pattern for MongoDB; throws RangeError for a form it cannot run safely. */
export function toPcre(r: LogRegex): string {
  const problem = mongoRegexProblem(r);
  if (problem !== null) throw new RangeError(problem);
  return compilePcre(r);
}

// ----------------------------------------------------------------------------
// ClickHouse: bounded time per value
// ----------------------------------------------------------------------------

/**
 * RE2 never backtracks, but ClickHouse cannot stop it inside a value, and a
 * pattern that overflows its automaton runs at one step per byte and per
 * position of the pattern. This bounds the positions that can cause it (a
 * class or `.`, counted repeats written out) over all the regexes of a query.
 */
const MAX_WIDE_POSITIONS = 256;

function widePositions(node: RegexNode): number {
  switch (node.type) {
    case 'any':
    case 'set':
      return 1;
    case 'seq':
      return node.nodes.reduce((sum, n) => sum + widePositions(n), 0);
    case 'alt':
      return node.options.reduce((sum, n) => sum + widePositions(n), 0);
    case 'repeat':
      return Math.max(1, node.max ?? node.min) * widePositions(node.node);
    default:
      return 0;
  }
}

/** Why an engine cannot run these regexes of one query within its time limit; null when it can. */
export function engineRegexProblem(engine: EngineType, regexes: readonly LogRegex[]): string | null {
  if (engine === 'mongodb') {
    for (const regex of regexes) {
      const problem = mongoRegexProblem(regex);
      if (problem !== null) return problem;
    }
  }
  if (engine === 'clickhouse' && regexes.reduce((sum, r) => sum + widePositions(r.ast), 0) > MAX_WIDE_POSITIONS) {
    return (
      'This query repeats too many wildcards and classes for ClickHouse, which cannot stop a regex inside a long value. ' +
      `Keep them within ${MAX_WIDE_POSITIONS} positions, counting each repeat.`
    );
  }
  return null;
}
