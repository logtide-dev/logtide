/**
 * How many steps a JavaScript regular expression can take, at most, to go
 * through a text of a given length.
 *
 * Only plain patterns get an answer: literals, classes, anchors, `\b`, groups,
 * alternatives, bounded repeats, and open repeats (`*`, `+`, `{n,}`) of one
 * character or class that cannot take what may follow them and are not inside
 * another repeat. Everything else (lookarounds, back references, `\w+\w+`,
 * `(a+)+`, unusual escapes...) has no bound here: it may be harmless, but it
 * must run where it can be stopped.
 *
 * The pattern is only read. What runs is always the expression as written.
 */

/** Sorted, disjoint, inclusive ranges of UTF-16 units. A superset where the exact set is not known. */
type Ranges = Array<[number, number]>;

export type RegexTree =
  | { type: 'unit'; set: Ranges }
  | { type: 'empty'; what: '^' | '$' | 'b' | 'B' }
  | { type: 'seq'; nodes: RegexTree[] }
  | { type: 'alt'; options: RegexTree[] }
  | { type: 'repeat'; node: RegexTree; min: number; max: number; lazy: boolean };

class NotPlain extends Error {}
const notPlain = (): never => {
  throw new NotPlain();
};

const MAX_UNIT = 0xffff;
const MAX_PATTERN = 1_000;
const MAX_DEPTH = 30;

const DIGIT: Ranges = [[48, 57]];
const WORD: Ranges = [[48, 57], [65, 90], [95, 95], [97, 122]];
const SPACE: Ranges = [
  [9, 13], [32, 32], [160, 160], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f],
  [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff],
];
const LINE_ENDS: Ranges = [[10, 10], [13, 13], [0x2028, 0x2029]];

function normalize(ranges: Ranges): Ranges {
  const out: Ranges = [];
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

function complement(ranges: Ranges): Ranges {
  const out: Ranges = [];
  let next = 0;
  for (const [from, to] of normalize(ranges)) {
    if (from > next) out.push([next, from - 1]);
    next = to + 1;
  }
  if (next <= MAX_UNIT) out.push([next, MAX_UNIT]);
  return out;
}

function overlap(a: Ranges, b: Ranges): boolean {
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i][1] < b[j][0]) i++;
    else if (b[j][1] < a[i][0]) j++;
    else return true;
  }
  return false;
}

// ----------------------------------------------------------------------------
// Ignoring case
// ----------------------------------------------------------------------------

/** Units with another case form, and all the units each can stand for. More than the engine accepts is fine. */
let caseForms: Map<number, number[]> | null = null;

function formsByUnit(): Map<number, number[]> {
  if (caseForms) return caseForms;
  const groups = new Map<number, Set<number>>();
  for (let unit = 0; unit <= MAX_UNIT; unit++) {
    const ch = String.fromCharCode(unit);
    const group = new Set([unit]);
    for (const other of [ch.toUpperCase(), ch.toLowerCase(), ch.toUpperCase().toLowerCase(), ch.toLowerCase().toUpperCase()]) {
      if (other.length === 1) group.add(other.charCodeAt(0));
    }
    if (group.size === 1) continue;
    for (const member of [...group]) for (const known of groups.get(member) ?? []) group.add(known);
    for (const member of group) groups.set(member, group);
  }
  caseForms = new Map([...groups].map(([unit, group]) => [unit, [...group]]));
  return caseForms;
}

function withCaseForms(ranges: Ranges): Ranges {
  const out: Ranges = [...ranges];
  const forms = formsByUnit();
  const size = ranges.reduce((sum, [from, to]) => sum + to - from + 1, 0);
  const add = (unit: number): void => {
    for (const form of forms.get(unit) ?? []) out.push([form, form]);
  };
  if (size < forms.size) for (const [from, to] of ranges) for (let unit = from; unit <= to; unit++) add(unit);
  else for (const unit of forms.keys()) if (overlap(ranges, [[unit, unit]])) add(unit);
  return normalize(out);
}

// ----------------------------------------------------------------------------
// Reading the pattern
// ----------------------------------------------------------------------------

const CONTROLS: Record<string, number> = { t: 9, n: 10, v: 11, f: 12, r: 13 };

class Reader {
  private i = 0;
  private depth = 0;

  constructor(
    private readonly s: string,
    private readonly ignoreCase: boolean
  ) {}

  read(): RegexTree {
    const tree = this.alternatives();
    return this.i < this.s.length ? notPlain() : tree;
  }

  private alternatives(): RegexTree {
    if (++this.depth > MAX_DEPTH) notPlain();
    const options = [this.sequence()];
    while (this.s[this.i] === '|') {
      this.i++;
      options.push(this.sequence());
    }
    this.depth--;
    return options.length === 1 ? options[0] : { type: 'alt', options };
  }

  private sequence(): RegexTree {
    const nodes: RegexTree[] = [];
    while (this.i < this.s.length && this.s[this.i] !== '|' && this.s[this.i] !== ')') nodes.push(this.repeated());
    return nodes.length === 1 ? nodes[0] : { type: 'seq', nodes };
  }

  private repeated(): RegexTree {
    const node = this.atom();
    const bounds = /[*+?]|\{(\d{1,4})(,(\d{0,4}))?\}/y;
    bounds.lastIndex = this.i;
    const found = bounds.exec(this.s);
    if (!found) return node;
    if (node.type === 'empty') notPlain();
    this.i += found[0].length;
    let [min, max] = found[0] === '*' ? [0, Infinity] : found[0] === '+' ? [1, Infinity] : [0, 1];
    if (found[1] !== undefined) {
      min = Number(found[1]);
      max = found[2] === undefined ? min : found[3] === '' ? Infinity : Number(found[3]);
      if (max < min) notPlain();
    }
    const lazy = this.s[this.i] === '?';
    if (lazy) this.i++;
    return { type: 'repeat', node, min, max, lazy };
  }

  private atom(): RegexTree {
    const c = this.s[this.i];
    if (c === '(') return this.group();
    if (c === '[') return { type: 'unit', set: this.classSet() };
    if (c === '^' || c === '$') {
      this.i++;
      return { type: 'empty', what: c };
    }
    if (c === '.') {
      this.i++;
      return { type: 'unit', set: complement(LINE_ENDS) };
    }
    if (c === '\\') {
      const next = this.s[this.i + 1];
      if (next === 'b' || next === 'B') {
        this.i += 2;
        return { type: 'empty', what: next };
      }
      const { set, negated } = this.escape();
      return { type: 'unit', set: negated || !this.ignoreCase ? set : withCaseForms(set) };
    }
    if ('*+?{}]'.includes(c)) notPlain();
    this.i++;
    const unit = c.charCodeAt(0);
    return { type: 'unit', set: this.ignoreCase ? withCaseForms([[unit, unit]]) : [[unit, unit]] };
  }

  private group(): RegexTree {
    this.i++;
    if (this.s[this.i] === '?') {
      const kind = /\?(?::|<[A-Za-z_]\w*>)/y;
      kind.lastIndex = this.i;
      const found = kind.exec(this.s);
      if (!found) return notPlain();
      this.i += found[0].length;
    }
    const node = this.alternatives();
    if (this.s[this.i] !== ')') notPlain();
    this.i++;
    return node;
  }

  /** An escape inside or outside a class. `\b` is the caller's. */
  private escape(): { set: Ranges; negated: boolean; unit?: number } {
    const c = this.s[this.i + 1];
    if (c === undefined) return notPlain();
    this.i += 2;
    const one = (unit: number) => ({ set: [[unit, unit]] as Ranges, negated: false, unit });
    switch (c) {
      case 'd': return { set: DIGIT, negated: false };
      case 'w': return { set: WORD, negated: false };
      case 's': return { set: SPACE, negated: false };
      case 'D': return { set: complement(DIGIT), negated: true };
      case 'W': return { set: complement(WORD), negated: true };
      case 'S': return { set: complement(SPACE), negated: true };
    }
    if (c in CONTROLS) return one(CONTROLS[c]);
    if (c === 'x' || c === 'u') {
      const digits = c === 'x' ? /[0-9a-f]{2}/iy : /[0-9a-f]{4}/iy;
      digits.lastIndex = this.i;
      const found = digits.exec(this.s);
      if (!found) return notPlain();
      this.i += found[0].length;
      return one(parseInt(found[0], 16));
    }
    // Back references, octal and control escapes, letters that mean nothing.
    if (/[0-9A-Za-z]/.test(c)) return notPlain();
    return one(c.charCodeAt(0));
  }

  private classSet(): Ranges {
    this.i++;
    const negated = this.s[this.i] === '^';
    if (negated) this.i++;
    if (this.s[this.i] === ']') notPlain();
    const items: Ranges = [];
    const member = (): { set: Ranges; unit?: number } => {
      if (this.i >= this.s.length) return notPlain();
      if (this.s[this.i] === '\\') {
        if (this.s[this.i + 1] !== 'b') return this.escape();
        this.i += 2;
        return { set: [[8, 8]], unit: 8 };
      }
      const unit = this.s.charCodeAt(this.i++);
      return { set: [[unit, unit]], unit };
    };
    while (this.s[this.i] !== ']') {
      const first = member();
      if (this.s[this.i] !== '-' || this.s[this.i + 1] === ']') {
        items.push(...first.set);
        continue;
      }
      this.i++;
      const last = member();
      if (first.unit !== undefined && last.unit !== undefined) {
        if (last.unit < first.unit) notPlain();
        items.push([first.unit, last.unit]);
      } else {
        // `[\w-.]`: the dash is itself.
        items.push(...first.set, [45, 45], ...last.set);
      }
    }
    this.i++;
    // Without the case forms the complement is larger, never smaller, than what the engine takes.
    if (negated) return complement(items);
    return this.ignoreCase ? withCaseForms(normalize(items)) : normalize(items);
  }
}

/** The tree of a plain pattern, null for any other. */
export function readPlainRegex(source: string, flags: string): RegexTree | null {
  // `u`, `v`, `s` and `y` change what a pattern means; no rule is stored with them.
  if (/[^gimd]/.test(flags) || source.length > MAX_PATTERN) return null;
  try {
    return new Reader(source, flags.includes('i')).read();
  } catch (err) {
    if (err instanceof NotPlain) return null;
    throw err;
  }
}

// ----------------------------------------------------------------------------
// Counting
// ----------------------------------------------------------------------------

/** Steps as `fixed + perUnit * length of the text`. */
interface Steps {
  fixed: number;
  perUnit: number;
}

const plus = (a: Steps, b: Steps): Steps => ({ fixed: a.fixed + b.fixed, perUnit: a.perUnit + b.perUnit });
const times = (a: Steps, n: number): Steps => ({ fixed: a.fixed * n, perUnit: a.perUnit * n });
const steps = (fixed: number, perUnit = 0): Steps => ({ fixed, perUnit });

/** What comes after a node. */
interface Rest {
  /** Units it can begin with, those of what comes after an optional part included. */
  first: Ranges;
  /** Steps to find out that it cannot begin here. */
  refusal: number;
  /** Nothing comes after: reaching this point is a match. */
  isEnd: boolean;
}

/** How a node can match from one place: in how many ways, and the steps to try them all. */
interface Tries {
  ways: number;
  steps: Steps;
}

const mayBeEmpty = (node: RegexTree): boolean => {
  switch (node.type) {
    case 'unit':
      return false;
    case 'empty':
      return true;
    case 'seq':
      return node.nodes.every(mayBeEmpty);
    case 'alt':
      return node.options.some(mayBeEmpty);
    case 'repeat':
      return node.min === 0 || mayBeEmpty(node.node);
  }
};

const hasOpenRepeat = (node: RegexTree): boolean => {
  switch (node.type) {
    case 'seq':
      return node.nodes.some(hasOpenRepeat);
    case 'alt':
      return node.options.some(hasOpenRepeat);
    case 'repeat':
      return node.max === Infinity || hasOpenRepeat(node.node);
    default:
      return false;
  }
};

/** `rest` seen from before `node`. */
function before(node: RegexTree, rest: Rest): Rest {
  switch (node.type) {
    case 'unit':
      return { first: node.set, refusal: 1, isEnd: false };
    case 'empty':
      return { first: rest.first, refusal: 2 + rest.refusal, isEnd: false };
    case 'seq':
      return node.nodes.reduceRight((after, child) => before(child, after), rest);
    case 'alt': {
      const all = node.options.map((option) => before(option, rest));
      return {
        first: normalize(all.flatMap((r) => r.first)),
        refusal: all.reduce((sum, r) => sum + r.refusal + 1, 0),
        isEnd: false,
      };
    }
    case 'repeat': {
      const one = before(node.node, rest);
      if (node.min > 0) return { ...one, refusal: one.refusal + 1, isEnd: false };
      return {
        first: normalize([...one.first, ...rest.first]),
        refusal: one.refusal + rest.refusal + 1,
        isEnd: false,
      };
    }
  }
}

function tries(node: RegexTree, rest: Rest, repeated: boolean): Tries {
  switch (node.type) {
    case 'unit':
      return { ways: 1, steps: steps(1) };
    case 'empty':
      return { ways: 1, steps: steps(2) };
    case 'seq': {
      let total: Tries = { ways: 1, steps: steps(0) };
      let after = rest;
      for (let k = node.nodes.length - 1; k >= 0; k--) {
        const child = node.nodes[k];
        const own = tries(child, after, repeated);
        // Every way of this part goes through all that follows it.
        total = { ways: own.ways * total.ways, steps: plus(own.steps, times(total.steps, own.ways)) };
        after = before(child, after);
      }
      return total;
    }
    case 'alt': {
      const each = node.options.map((option) => tries(option, rest, repeated));
      const firsts = node.options.map((option) => before(option, rest));
      const refusals = firsts.reduce((sum, f) => sum + f.refusal + 1, 0);
      const apart =
        !node.options.some(mayBeEmpty) && firsts.every((f, i) => firsts.every((g, j) => j <= i || !overlap(f.first, g.first)));
      if (!apart) {
        // Two empty options are two ways to stand still: a repeat of them has no use for that.
        if (node.options.filter(mayBeEmpty).length > 1) notPlain();
        return {
          ways: each.reduce((sum, t) => sum + t.ways, 0),
          steps: each.reduce((sum, t) => plus(sum, t.steps), steps(refusals)),
        };
      }
      // Only one of them can go past its first character.
      return {
        ways: Math.max(...each.map((t) => t.ways)),
        steps: steps(
          Math.max(...each.map((t) => t.steps.fixed)) + refusals,
          Math.max(...each.map((t) => t.steps.perUnit))
        ),
      };
    }
    case 'repeat':
      return repeatTries(node, rest, repeated);
  }
}

function repeatTries(node: Extract<RegexTree, { type: 'repeat' }>, rest: Rest, repeated: boolean): Tries {
  const { node: body, min, max } = node;
  if (max === 0) return notPlain();
  if (max === Infinity) {
    if (repeated || body.type !== 'unit') return notPlain();
    // At the very end the match is found as soon as `min` is reached, and what is
    // taken beyond is not searched again (counted once for the whole text).
    if (rest.isEnd) return { ways: 1, steps: steps(2 * min + 2) };
    if (overlap(body.set, rest.first)) return notPlain();
    // It gives back one unit at a time, and what follows refuses each at once.
    return { ways: 1, steps: steps(2 + rest.refusal, 2 + rest.refusal) };
  }
  if (max > 1 && (mayBeEmpty(body) || hasOpenRepeat(body))) return notPlain();
  const again = before(body, rest);
  const bodyRest: Rest =
    max === 1
      ? rest
      : { first: normalize([...again.first, ...rest.first]), refusal: again.refusal + rest.refusal, isEnd: false };
  const one = tries(body, bodyRest, repeated || max > 1);
  if (one.ways === 1 && !mayBeEmpty(body) && !overlap(again.first, rest.first)) {
    return { ways: 1, steps: times(plus(one.steps, steps(2 + rest.refusal + again.refusal)), max) };
  }
  let ways = 0;
  let copies = 0;
  for (let n = 0; n <= max; n++) {
    const combinations = one.ways ** n;
    if (n >= min) ways += combinations;
    copies += combinations;
    if (!(copies < 1e9)) return notPlain();
  }
  return { ways, steps: times(plus(one.steps, steps(2)), copies) };
}

/** The units a node can end with. */
function lastUnits(node: RegexTree): Ranges {
  switch (node.type) {
    case 'unit':
      return node.set;
    case 'empty':
      return [];
    case 'seq':
      return lastBefore(node.nodes, node.nodes.length) ?? node.nodes.flatMap(lastUnits);
    case 'alt':
      return node.options.flatMap(lastUnits);
    case 'repeat':
      return lastUnits(node.node);
  }
}

/** The units that can stand right before the node at `k`, null when that can be where the match starts. */
function lastBefore(nodes: RegexTree[], k: number): Ranges | null {
  const units: Ranges = [];
  for (let i = k - 1; i >= 0; i--) {
    units.push(...lastUnits(nodes[i]));
    if (!mayBeEmpty(nodes[i])) return normalize(units);
  }
  return null;
}

/** The shortest and the longest text a node takes. */
function widths(node: RegexTree): [number, number] {
  switch (node.type) {
    case 'unit':
      return [1, 1];
    case 'empty':
      return [0, 0];
    case 'seq':
      return node.nodes.map(widths).reduce((sum, w) => [sum[0] + w[0], sum[1] + w[1]], [0, 0]);
    case 'alt': {
      const all = node.options.map(widths);
      return [Math.min(...all.map((w) => w[0])), Math.max(...all.map((w) => w[1]))];
    }
    case 'repeat': {
      const [least, most] = widths(node.node);
      return [least * node.min, most * node.max];
    }
  }
}

interface Total {
  /** For each place of the text where a match is tried. */
  perStart: Steps;
  /** Once per unit of the text, over all the places together. */
  shared: number;
}

/**
 * The whole pattern. An open repeat that comes after a unit it cannot take, like
 * the `\s*` of `id:\s*\d`, starts where a run of its units starts. So the tries
 * from different places do not read the same run again and again: it is read
 * once for each place that can lead there, and those are as many as the widths
 * of what comes before.
 */
function total(tree: RegexTree): Total {
  const nodes = tree.type === 'seq' ? tree.nodes : [tree];
  const rests: Rest[] = [];
  let rest: Rest = { first: [], refusal: 1, isEnd: true };
  for (let k = nodes.length - 1; k >= 0; k--) {
    rests[k] = rest;
    rest = before(nodes[k], rest);
  }
  let perStart = steps(0);
  let shared = 0;
  let ways = 1;
  let places = 1;
  nodes.forEach((node, k) => {
    const own = tries(node, rests[k], false);
    const isOpen = node.type === 'repeat' && node.max === Infinity;
    const units = isOpen ? lastBefore(nodes, k) : null;
    const separate = isOpen && units !== null && !overlap(units, (node.node as { set: Ranges }).set);
    if (separate && places < Infinity) {
      perStart = plus(perStart, steps(own.steps.fixed * ways));
      shared += own.steps.perUnit * ways * places;
    } else {
      perStart = plus(perStart, times(own.steps, ways));
      const [least, most] = widths(node);
      places *= most - least + 1;
    }
    ways *= own.ways;
  });
  return { perStart, shared };
}

const startsAtTextStart = (node: RegexTree): boolean => {
  if (node.type === 'seq') return node.nodes.length > 0 && startsAtTextStart(node.nodes[0]);
  if (node.type === 'alt') return node.options.every(startsAtTextStart);
  return node.type === 'empty' && node.what === '^';
};

/** The most steps to find every match in a text of `length` units; Infinity when no bound is known. */
export type StepBound = (length: number) => number;

const NO_BOUND: StepBound = () => Infinity;

function count(source: string, flags: string): StepBound {
  const tree = readPlainRegex(source, flags);
  if (!tree) return NO_BOUND;
  let all: Total;
  try {
    all = total(tree);
  } catch (err) {
    if (err instanceof NotPlain) return NO_BOUND;
    throw err;
  }
  const anchored = startsAtTextStart(tree) && !flags.includes('m');
  return (length) => {
    const start = all.perStart.fixed + 1 + all.perStart.perUnit * length;
    // Without an anchor every place of the text is a start. The last term is what the matches take in.
    return (anchored ? start + 3 * length : start * (length + 1)) + (all.shared + 2) * length;
  };
}

const known = new Map<string, StepBound>();

export function regexStepBound(source: string, flags: string): StepBound {
  const key = `${flags}/${source}`;
  let bound = known.get(key);
  if (!bound) {
    bound = count(source, flags);
    if (known.size >= 2_000) known.clear();
    known.set(key, bound);
  }
  return bound;
}
