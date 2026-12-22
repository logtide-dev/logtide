// ============================================================================
// The regex subset of the log query language
// ============================================================================
// A regex written by a user is parsed here into a small tree and never handed
// to an engine as typed: PostgreSQL, RE2, PCRE and JavaScript disagree on
// too much. Each engine gets a rewrite of the tree (reservoir regex-dialect).
//
// Accepted: literals, `.` (any character but a newline), classes, groups,
// alternation, `* + ? {n} {n,} {n,m}` (also lazy), `^ $` (whole value), `\b`,
// `\d \w \s` (ASCII), `\n \t \r` and escaped punctuation.

export type RegexClassItem = { from: number; to: number } | { shorthand: 'd' | 'w' | 's' };

export type RegexNode =
  | { type: 'char'; cp: number }
  | { type: 'any' }
  | { type: 'set'; negated: boolean; items: RegexClassItem[] }
  | { type: 'start' }
  | { type: 'end' }
  | { type: 'boundary' }
  | { type: 'seq'; nodes: RegexNode[] }
  | { type: 'alt'; options: RegexNode[] }
  | { type: 'repeat'; node: RegexNode; min: number; max: number | null };

export interface LogRegex {
  /** The pattern as typed. */
  source: string;
  ignoreCase: boolean;
  ast: RegexNode;
  /** Fixed strings of 3+ characters that every match contains, for index prefilters. */
  literals: string[];
}

export type ParseLogRegexResult =
  | { ok: true; regex: LogRegex }
  | { ok: false; message: string; offset: number };

export const LOG_REGEX_LIMITS = {
  maxLength: 500,
  maxPerQuery: 5,
  maxRepeat: 255,
  /** Nested counted repeats multiplied together (RE2 refuses more). */
  maxNestedRepeat: 1000,
  /** Atoms after writing out every counted repeat. */
  maxExpandedSize: 2000,
  maxGroupDepth: 20,
} as const;

const PUNCTUATION = /^[!-/:-@[-`{-~ ]$/;

class Failure {
  constructor(readonly message: string, readonly offset: number) {}
}

const fail = (message: string, offset: number): never => {
  throw new Failure(message, offset);
};

class Parser {
  private i = 0;
  private depth = 0;

  constructor(private readonly s: string) {}

  parse(): RegexNode {
    const node = this.alternation();
    if (this.i < this.s.length) fail('Unmatched ) in regex', this.i);
    return node;
  }

  private alternation(): RegexNode {
    const options = [this.sequence()];
    while (this.s[this.i] === '|') {
      this.i++;
      options.push(this.sequence());
    }
    return options.length === 1 ? options[0] : { type: 'alt', options };
  }

  private sequence(): RegexNode {
    const nodes: RegexNode[] = [];
    while (this.i < this.s.length && this.s[this.i] !== '|' && this.s[this.i] !== ')') {
      nodes.push(this.quantified());
    }
    return nodes.length === 1 ? nodes[0] : { type: 'seq', nodes };
  }

  private quantified(): RegexNode {
    const node = this.atom();
    const at = this.i;
    const bounds = this.quantifier();
    if (!bounds) return node;
    if (node.type === 'start' || node.type === 'end' || node.type === 'boundary') {
      fail('An anchor cannot be repeated', at);
    }
    // Lazy or greedy finds the same values, so the `?` is dropped.
    if (this.s[this.i] === '?') this.i++;
    if (this.s[this.i] === '+' || this.s[this.i] === '*' || this.s[this.i] === '?' || this.s[this.i] === '{') {
      fail('Two repeats in a row are not supported', this.i);
    }
    return { type: 'repeat', node, min: bounds[0], max: bounds[1] };
  }

  private quantifier(): [number, number | null] | null {
    const c = this.s[this.i];
    if (c === '*') return this.take([0, null]);
    if (c === '+') return this.take([1, null]);
    if (c === '?') return this.take([0, 1]);
    if (c !== '{') return null;
    const m = /^\{(\d+)(,(\d*))?\}/.exec(this.s.slice(this.i));
    if (!m) return fail('Write a literal { as \\{', this.i);
    const min = Number(m[1]);
    const max = m[2] === undefined ? min : m[3] === '' ? null : Number(m[3]);
    if (min > LOG_REGEX_LIMITS.maxRepeat || (max !== null && max > LOG_REGEX_LIMITS.maxRepeat)) {
      fail(`A repeat can be at most ${LOG_REGEX_LIMITS.maxRepeat}`, this.i);
    }
    if (max !== null && max < min) fail('Repeat bounds are in the wrong order', this.i);
    this.i += m[0].length;
    return [min, max];
  }

  private take(bounds: [number, number | null]): [number, number | null] {
    this.i++;
    return bounds;
  }

  private atom(): RegexNode {
    const at = this.i;
    const c = this.s[this.i];
    switch (c) {
      case '.':
        this.i++;
        return { type: 'any' };
      case '^':
        this.i++;
        return { type: 'start' };
      case '$':
        this.i++;
        return { type: 'end' };
      case '(':
        return this.group();
      case '[':
        return this.set();
      case '*':
      case '+':
      case '?':
        return fail('Nothing to repeat', at);
      case '{':
        return fail('Write a literal { as \\{', at);
      case '\\':
        return this.escape();
      default:
        return { type: 'char', cp: this.codePoint() };
    }
  }

  private codePoint(): number {
    const cp = this.s.codePointAt(this.i)!;
    if (cp === 0 || (cp >= 0xd800 && cp <= 0xdfff)) fail('Unsupported character in regex', this.i);
    this.i += cp > 0xffff ? 2 : 1;
    return cp;
  }

  private group(): RegexNode {
    const open = this.i++;
    if (this.s[this.i] === '?') {
      if (this.s[this.i + 1] !== ':') {
        const look = /^\?(=|!|<=|<!)/.test(this.s.slice(this.i));
        fail(
          look
            ? 'Lookahead and lookbehind are not supported'
            : 'Only (...) and (?:...) groups are supported, use ~i("...") to ignore case',
          open,
        );
      }
      this.i += 2;
    }
    if (++this.depth > LOG_REGEX_LIMITS.maxGroupDepth) fail('Too many nested groups', open);
    const node = this.alternation();
    if (this.s[this.i] !== ')') fail('Unclosed group', open);
    this.i++;
    this.depth--;
    return node;
  }

  /** The escape at `i` as a class item: a shorthand or one code point. */
  private escapeItem(): { shorthand: 'd' | 'w' | 's' } | { cp: number } {
    const at = this.i;
    const c = this.s[this.i + 1];
    if (c === undefined) return fail('A regex cannot end with a single \\', at);
    this.i += 2;
    if (c === 'd' || c === 'w' || c === 's') return { shorthand: c };
    if (c === 'n') return { cp: 10 };
    if (c === 't') return { cp: 9 };
    if (c === 'r') return { cp: 13 };
    if (PUNCTUATION.test(c)) return { cp: c.charCodeAt(0) };
    if (/\d/.test(c) || c === 'k') return fail('Backreferences are not supported', at);
    return fail(`\\${c} is not supported`, at);
  }

  private escape(): RegexNode {
    if (this.s[this.i + 1] === 'b') {
      this.i += 2;
      return { type: 'boundary' };
    }
    const item = this.escapeItem();
    return 'cp' in item ? { type: 'char', cp: item.cp } : { type: 'set', negated: false, items: [item] };
  }

  private set(): RegexNode {
    const open = this.i++;
    let negated = false;
    if (this.s[this.i] === '^') {
      negated = true;
      this.i++;
    }
    const items: RegexClassItem[] = [];
    const member = (): { shorthand: 'd' | 'w' | 's' } | { cp: number } => {
      if (this.s[this.i] === '\\') return this.escapeItem();
      if (this.s[this.i] === '[' && /[:.=]/.test(this.s[this.i + 1] ?? '')) {
        fail('POSIX classes are not supported, use a range like [a-z] or \\d', this.i);
      }
      return { cp: this.codePoint() };
    };
    while (this.i < this.s.length && this.s[this.i] !== ']') {
      const first = member();
      if (this.s[this.i] === '-' && this.s[this.i + 1] !== undefined && this.s[this.i + 1] !== ']') {
        const dash = this.i++;
        const last = member();
        if (!('cp' in first) || !('cp' in last) || last.cp < first.cp) fail('Invalid range in class', dash);
        items.push({ from: (first as { cp: number }).cp, to: (last as { cp: number }).cp });
      } else {
        items.push('cp' in first ? { from: first.cp, to: first.cp } : first);
      }
    }
    if (this.s[this.i] !== ']') fail('Unclosed class', open);
    this.i++;
    if (items.length === 0) fail('Empty class', open);
    return { type: 'set', negated, items };
  }
}

/** Refuses trees whose written out form no engine would accept. */
function checkSize(ast: RegexNode): void {
  const size = (node: RegexNode, nested: number): number => {
    switch (node.type) {
      case 'seq':
        return node.nodes.reduce((sum, n) => sum + size(n, nested), 0);
      case 'alt':
        return node.options.reduce((sum, n) => sum + size(n, nested), 0);
      case 'repeat': {
        const copies = Math.max(1, node.max ?? node.min + 1);
        const product = nested * copies;
        if (product > LOG_REGEX_LIMITS.maxNestedRepeat) fail('This regex repeats too much, use smaller bounds', 0);
        return copies * size(node.node, product);
      }
      default:
        return 1;
    }
  };
  if (size(ast, 1) > LOG_REGEX_LIMITS.maxExpandedSize) fail('This regex is too complex, use smaller bounds', 0);
}

/**
 * Fixed strings every match contains. With `ignoreCase` only characters whose
 * folding every engine agrees on (ASCII, or without case) take part.
 */
function requiredLiterals(ast: RegexNode, ignoreCase: boolean): string[] {
  const out: string[] = [];
  let run: string[] = [];
  const flush = (): void => {
    if (run.length >= 3) out.push(run.join(''));
    run = [];
  };
  const visit = (node: RegexNode): void => {
    switch (node.type) {
      case 'char': {
        const ch = String.fromCodePoint(node.cp);
        if (ignoreCase && node.cp > 127 && ch.toLowerCase() !== ch.toUpperCase()) flush();
        else if (node.cp < 32) flush();
        else run.push(ch);
        return;
      }
      case 'seq':
        node.nodes.forEach(visit);
        return;
      case 'start':
      case 'end':
      case 'boundary':
        return;
      case 'repeat':
        if (node.min === 0) return flush();
        // The first copy follows what came before; the last one precedes what follows.
        visit(node.node);
        if (node.max !== 1) {
          flush();
          visit(node.node);
        }
        return;
      default:
        flush();
    }
  };
  visit(ast);
  flush();
  return [...new Set(out)];
}

export function parseLogRegex(source: string, ignoreCase: boolean): ParseLogRegexResult {
  if (source === '') return { ok: false, message: 'Empty regex', offset: 0 };
  if (source.length > LOG_REGEX_LIMITS.maxLength) {
    return {
      ok: false,
      message: `Regex is too long (max ${LOG_REGEX_LIMITS.maxLength} characters)`,
      offset: LOG_REGEX_LIMITS.maxLength,
    };
  }
  try {
    const ast = new Parser(source).parse();
    checkSize(ast);
    return { ok: true, regex: { source, ignoreCase, ast, literals: requiredLiterals(ast, ignoreCase) } };
  } catch (err) {
    if (err instanceof Failure) return { ok: false, message: err.message, offset: err.offset };
    throw err;
  }
}
