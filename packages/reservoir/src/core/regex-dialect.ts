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
  const cased = casedCodePoints();
  const size = ranges.reduce((sum, [from, to]) => sum + to - from + 1, 0);
  const extra: Ranges = [];
  const add = (cp: number): void => {
    for (const form of caseForms(cp)) if (form !== cp) extra.push([form, form]);
  };
  if (size < cased.length) for (const [from, to] of ranges) for (let cp = from; cp <= to; cp++) add(cp);
  else for (const cp of cased) if (contains(ranges, cp)) add(cp);
  return normalize([...ranges, ...extra]);
}

interface Listed {
  ranges: Ranges;
  negated: boolean;
}

/** Per node and flag: the analysis and the writers ask many times over, on the main thread. */
const listedCache = [new WeakMap<RegexNode, Listed>(), new WeakMap<RegexNode, Listed>()];
const setCache = [new WeakMap<RegexNode, Ranges>(), new WeakMap<RegexNode, Ranges>()];

/** The code points one character of the pattern can be, `negated` still unapplied. */
function listed(node: RegexNode, ignoreCase: boolean): Listed {
  const cache = listedCache[ignoreCase ? 1 : 0];
  let known = cache.get(node);
  if (known) return known;
  if (node.type === 'any') known = { ranges: [[NEWLINE, NEWLINE]], negated: true };
  else {
    const items: RegexClassItem[] =
      node.type === 'char' ? [{ from: node.cp, to: node.cp }] : (node as Extract<RegexNode, { type: 'set' }>).items;
    const ranges = normalize(
      items.flatMap((item): Ranges => ('shorthand' in item ? SHORTHANDS[item.shorthand] : [[item.from, item.to]]))
    );
    known = { ranges: ignoreCase ? foldRanges(ranges) : ranges, negated: node.type === 'set' && node.negated };
  }
  cache.set(node, known);
  return known;
}

const isAtom = (node: RegexNode): boolean => node.type === 'char' || node.type === 'any' || node.type === 'set';

function atomSet(node: RegexNode, ignoreCase: boolean): Ranges {
  const cache = setCache[ignoreCase ? 1 : 0];
  let known = cache.get(node);
  if (!known) {
    const { ranges, negated } = listed(node, ignoreCase);
    cache.set(node, (known = negated ? complement(ranges) : ranges));
  }
  return known;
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
      // A class or one ASCII character can be repeated as it is. ClickHouse takes
      // the fixed text of a bare `é?` for required, byte by byte: it needs the group.
      const body = go(node.node);
      const single = isAtom(node.node) && /^(\[(\\.|[^\]\\])*\]|\\?[\x00-\x7f])$/.test(body);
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

// MongoDB checks maxTimeMS between documents, so these two bound the steps per
// character of a value: what one value can cost is its length times that.

/** Most ways one start position may be tried. */
const MAX_WAYS = 101;
/** Longest stretch one try may walk, open repeats aside (they are linear by the loop rules). */
const MAX_WIDTH = 300;
/** Most characters all the ways of one start position may walk together. */
const MAX_STEPS = 700;
const TOO_MANY = 1_000_000;

const MONGO_REFUSED =
  'This regex could run without a time limit on MongoDB, which cannot stop it inside a long value. ';
const MONGO_TOO_WIDE = 'It has too many ways to match; use smaller bounds, like {0,100}.';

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

function width(node: RegexNode): number {
  switch (node.type) {
    case 'seq':
      return node.nodes.reduce((sum, n) => sum + width(n), 0);
    case 'alt':
      return Math.max(...node.options.map(width));
    case 'repeat':
      return node.max === null ? 0 : node.max * width(node.node);
    default:
      return isAtom(node) ? 1 : 0;
  }
}

/** What one start position can cost: the ways to try and the characters walked over all of them. */
interface Cost {
  ways: number;
  steps: number;
}

const capped = (n: number): number => Math.min(n, TOO_MANY);

/**
 * The cost of a sequence, read from its end: every way of a part tries all that
 * follows it again. `follow` is what may come after the sequence.
 */
function cost(nodes: RegexNode[], ic: boolean, follow: Ranges): Cost {
  let ways = 1;
  let steps = 0;
  let after = follow;
  for (let k = nodes.length - 1; k >= 0; k--) {
    const node = nodes[k];
    if (isAtom(node)) steps += 1;
    else if (node.type === 'alt') {
      const firsts = node.options.map((o) => first(o, ic));
      const apart = firsts.every((f, i) => !f.empty && firsts.every((g, j) => i === j || !overlaps(f.set, g.set)));
      const each = node.options.map((o) => cost(elements(o), ic, after));
      if (apart) {
        steps = Math.max(...each.map((c) => c.steps + c.ways * steps));
        ways *= Math.max(...each.map((c) => c.ways));
      } else {
        const sum = each.reduce((a, c) => a + c.ways, 0);
        steps = each.reduce((a, c) => a + c.steps, 0) + sum * steps;
        ways *= sum;
      }
    } else if (node.type === 'repeat') {
      // What can follow one copy: another copy, or what follows the repeat.
      const body = cost(elements(node.node), ic, normalize([...first(node.node, ic).set, ...after]));
      if (node.max === null) {
        // An unbounded repeat is judged by the loop rules, not counted here.
        steps += body.steps * node.min;
      } else if (body.ways === 1 && isAtom(node.node) && !overlaps(atomSet(node.node, ic), after)) {
        steps += node.max;
      } else {
        let total = 0;
        for (let n = node.min; n <= node.max && total < TOO_MANY; n++) total += capped(body.ways ** n);
        steps = node.max * body.steps + capped(total) * steps;
        ways *= capped(total);
      }
    }
    ways = capped(ways);
    steps = capped(steps);
    const own = first(node, ic);
    after = own.empty ? normalize([...own.set, ...after]) : own.set;
  }
  return { ways, steps };
}

const affordable = (c: Cost): boolean => c.ways <= MAX_WAYS && c.steps <= MAX_STEPS;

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
    !unbounded({ type: 'seq', nodes: last }) &&
    last.every((n) => n.type !== 'start') &&
    affordable(cost(last, ic, [])) &&
    width({ type: 'seq', nodes }) <= MAX_WIDTH;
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

/** `spent` adds up the steps of the alternatives: each is tried from every position. */
function writeAlternative(node: RegexNode, ic: boolean, spent: { steps: number }): string {
  const nodes = trimEnds(elements(node));
  if (unbounded({ type: 'seq', nodes })) {
    const gaps = writeGaps(nodes, ic);
    if (gaps !== null) return gaps;
    checkLoops(nodes, ic);
  }
  const own = cost(nodes, ic, []);
  spent.steps += own.steps;
  if (!affordable(own) || spent.steps > MAX_STEPS || width({ type: 'seq', nodes }) > MAX_WIDTH) refuse(MONGO_TOO_WIDE);
  return write({ type: 'seq', nodes }, 'pcre', ic);
}

function compilePcre(r: LogRegex): string {
  // A group around the whole pattern changes nothing.
  const options = r.ast.type === 'alt' ? r.ast.options : [r.ast];
  const spent = { steps: 0 };
  const written = options.map((option) => writeAlternative(option, r.ignoreCase, spent));
  return written.length === 1 ? written[0] : written.map((w) => `(?:${w})`).join('|');
}

/** The last patterns analysed, by flag and source: saved searches and alerts ask again and again. */
function remembered<T>(cache: Map<string, T>, r: LogRegex, compute: () => T): T {
  const key = `${r.ignoreCase ? 'i' : ''}/${r.source}`;
  let value = cache.get(key);
  if (value === undefined) {
    value = compute();
    if (cache.size >= 500) cache.delete(cache.keys().next().value!);
    cache.set(key, value);
  }
  return value;
}

const pcreForms = new Map<string, { pattern: string } | { problem: string }>();

function pcreForm(r: LogRegex): { pattern: string } | { problem: string } {
  return remembered(pcreForms, r, () => {
    try {
      return { pattern: compilePcre(r) };
    } catch (err) {
      if (err instanceof Refused) return { problem: MONGO_REFUSED + err.reason };
      throw err;
    }
  });
}

/** Why MongoDB cannot run this regex; null when it can. */
export function mongoRegexProblem(r: LogRegex): string | null {
  const form = pcreForm(r);
  return 'problem' in form ? form.problem : null;
}

/** The pattern for MongoDB; throws RangeError for a form it cannot run safely. */
export function toPcre(r: LogRegex): string {
  const form = pcreForm(r);
  if ('problem' in form) throw new RangeError(form.problem);
  return form.pattern;
}

// ----------------------------------------------------------------------------
// ClickHouse: only patterns with a small automaton
// ----------------------------------------------------------------------------
// ClickHouse checks max_execution_time between blocks, never inside a value, so
// a regex must run at scanning speed on any data. RE2 does while its DFA fits
// in memory; a pattern whose DFA explodes (a counted wildcard after something
// that can recur, like `a.{0,100}b`) runs tens of times slower and is refused.

/** DFA states of the search a pattern may need. */
const MAX_DFA_STATES = 3_000;
/** Bound on the work of finding that out. */
const MAX_DFA_WORK = 3_000_000;

interface Nfa {
  /** Empty moves of each state. */
  empty: number[][];
  /** The one character move of a state: which set, and where to. */
  move: ({ set: number; to: number } | undefined)[];
  sets: Ranges[];
}

/** Adds `node` to the automaton starting at `from`; returns the state it ends in. */
function build(nfa: Nfa, node: RegexNode, from: number, ic: boolean, setOf: Map<RegexNode, number>): number {
  const state = (): number => {
    nfa.empty.push([]);
    nfa.move.push(undefined);
    return nfa.empty.length - 1;
  };
  switch (node.type) {
    case 'seq':
      return node.nodes.reduce((at, child) => build(nfa, child, at, ic, setOf), from);
    case 'alt': {
      const end = state();
      for (const option of node.options) {
        const start = state();
        nfa.empty[from].push(start);
        nfa.empty[build(nfa, option, start, ic, setOf)].push(end);
      }
      return end;
    }
    case 'repeat': {
      let at = from;
      for (let n = 0; n < node.min; n++) at = build(nfa, node.node, at, ic, setOf);
      const end = state();
      if (node.max === null) {
        const loop = state();
        nfa.empty[at].push(loop);
        nfa.empty[build(nfa, node.node, loop, ic, setOf)].push(loop);
        nfa.empty[loop].push(end);
      } else {
        for (let n = node.min; n < node.max; n++) {
          nfa.empty[at].push(end);
          at = build(nfa, node.node, at, ic, setOf);
        }
        nfa.empty[at].push(end);
      }
      return end;
    }
    // Anchors and boundaries only narrow a match: leaving them out never needs fewer states.
    case 'start':
    case 'end':
    case 'boundary':
      return from;
    default: {
      let set = setOf.get(node);
      if (set === undefined) {
        set = nfa.sets.push(atomSet(node, ic)) - 1;
        setOf.set(node, set);
      }
      const start = state();
      const end = state();
      nfa.empty[from].push(start);
      nfa.move[start] = { set, to: end };
      return end;
    }
  }
}

/** The characters split into groups no set of the pattern tells apart: per group, the sets holding it. */
function alphabet(sets: Ranges[]): Set<number>[] {
  const cuts = [...new Set([0, ...sets.flatMap((set) => set.flatMap(([from, to]) => [from, to + 1]))])];
  const groups = new Map<string, Set<number>>();
  for (const cp of cuts) {
    if (cp > MAX_CP) continue;
    const holding = sets.flatMap((set, i) => (contains(set, cp) ? [i] : []));
    groups.set(holding.join(), new Set(holding));
  }
  return [...groups.values()].filter((group) => group.size > 0).concat([new Set<number>()]);
}

const startsAnchored = (node: RegexNode): boolean => {
  if (node.type === 'alt') return node.options.every(startsAnchored);
  if (node.type === 'seq') return node.nodes.length > 0 && startsAnchored(node.nodes[0]);
  return node.type === 'start';
};

interface Verdict {
  small: boolean;
  /** Work it took to find out. */
  work: number;
}

function automaton(r: LogRegex): Verdict {
  const nfa: Nfa = { empty: [[]], move: [undefined], sets: [] };
  const accept = build(nfa, r.ast, 0, r.ignoreCase, new Map());
  const closure = (seeds: number[]): number[] => {
    const seen = new Set<number>(seeds);
    for (const at of seen) for (const next of nfa.empty[at]) seen.add(next);
    return [...seen].filter((at) => nfa.move[at] !== undefined || at === accept).sort((a, b) => a - b);
  };
  const groups = alphabet(nfa.sets);
  // A match can start at any character unless the pattern is anchored.
  const restart = startsAnchored(r.ast) ? [] : [0];
  const first = closure([0]);
  const known = new Set([first.join()]);
  const pending = [first];
  let work = 0;
  while (pending.length > 0) {
    const states = pending.pop()!;
    for (const group of groups) {
      const targets = [...restart];
      for (const at of states) {
        const move = nfa.move[at];
        if (move && group.has(move.set)) targets.push(move.to);
      }
      const next = closure(targets);
      work += states.length + next.length;
      const key = next.join();
      if (!known.has(key)) {
        known.add(key);
        pending.push(next);
      }
      if (known.size > MAX_DFA_STATES || work > MAX_DFA_WORK) return { small: false, work };
    }
  }
  return { small: true, work };
}

const automata = new Map<string, Verdict>();

// A pattern whose automaton explodes can still run on Hyperscan (multiMatchAny),
// which holds a bounded state. It has no dependable `^ $ \b` there.

const anchorFree = (node: RegexNode): boolean => {
  switch (node.type) {
    case 'start':
    case 'end':
    case 'boundary':
      return false;
    case 'seq':
      return node.nodes.every(anchorFree);
    case 'alt':
      return node.options.every(anchorFree);
    case 'repeat':
      return anchorFree(node.node);
    default:
      return true;
  }
};

const clickhouseAutomaton = (r: LogRegex): Verdict => remembered(automata, r, () => automaton(r));

/** Whether ClickHouse runs this regex on Hyperscan rather than RE2. */
export function usesHyperscan(r: LogRegex): boolean {
  return !clickhouseAutomaton(r).small && anchorFree(r.ast);
}

export const CLICKHOUSE_REFUSED =
  'This regex is too expensive for ClickHouse, which cannot stop it inside a long value. ' +
  'Replace a counted repeat like .{0,100} with .* or use a smaller bound.';

// ----------------------------------------------------------------------------
// PostgreSQL: bounded optional positions
// ----------------------------------------------------------------------------

/**
 * PostgreSQL builds its automaton when it plans and when it runs, and the cost
 * grows fast with the positions that may or may not be taken: 14 seconds for
 * `(?:a?b?c?d?){249}z` on one short value.
 */
const MAX_OPTIONAL_POSITIONS = 300;

const mayBeEmpty = (node: RegexNode): boolean => first(node, false).empty;

/** Characters of the pattern, counted repeats written out, that a match may leave out. */
function optionalPositions(node: RegexNode, optional: boolean): number {
  switch (node.type) {
    case 'seq':
      return node.nodes.reduce((sum, n) => sum + optionalPositions(n, optional), 0);
    case 'alt': {
      const inside = optional || node.options.some(mayBeEmpty);
      return node.options.reduce((sum, n) => sum + optionalPositions(n, inside), 0);
    }
    case 'repeat': {
      const copies = node.max ?? node.min + 1;
      return copies * optionalPositions(node.node, optional || node.min !== node.max);
    }
    default:
      return isAtom(node) && optional ? 1 : 0;
  }
}

const POSTGRES_REFUSED =
  'This query has too many optional parts for PostgreSQL to run it in time. ' +
  `Keep the characters a match may leave out within ${MAX_OPTIONAL_POSITIONS}, counting each repeat, or use * and +.`;

/** Most work spent finding out about the automata of one query, on the main thread. */
const MAX_QUERY_DFA_WORK = MAX_DFA_WORK;

/** Why an engine cannot run these regexes of one query within its time limit; null when it can. */
export function engineRegexProblem(engine: EngineType, regexes: readonly LogRegex[]): string | null {
  let work = 0;
  let optional = 0;
  for (const regex of regexes) {
    if (engine === 'timescale') {
      optional += optionalPositions(regex.ast, false);
      if (optional > MAX_OPTIONAL_POSITIONS) return POSTGRES_REFUSED;
    }
    if (engine === 'mongodb') {
      const problem = mongoRegexProblem(regex);
      if (problem !== null) return problem;
    }
    if (engine === 'clickhouse') {
      const verdict = clickhouseAutomaton(regex);
      work += verdict.work;
      // Remembered work counts too: the answer does not depend on what was asked before.
      if ((!verdict.small && !anchorFree(regex.ast)) || work > MAX_QUERY_DFA_WORK) return CLICKHOUSE_REFUSED;
    }
  }
  return null;
}
