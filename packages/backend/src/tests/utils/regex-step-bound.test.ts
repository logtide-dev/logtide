import { describe, expect, it } from 'vitest';
import { readPlainRegex, regexStepBound, type RegexTree } from '../../utils/regex/step-bound.js';

/** A backtracking matcher that counts what it does, in the order the engine tries things. */
function search(tree: RegexTree, text: string, giveUpAt: number): { found: Array<[number, number]>; steps: number } {
  let steps = 0;
  const step = (): void => {
    if (++steps > giveUpAt) throw new RangeError(`more than ${giveUpAt} steps`);
  };
  const isWord = (i: number): boolean => i >= 0 && i < text.length && /\w/.test(text[i]);
  const match = (node: RegexTree, at: number, next: (at: number) => number): number => {
    step();
    switch (node.type) {
      case 'unit': {
        if (at >= text.length) return -1;
        const unit = text.charCodeAt(at);
        return node.set.some(([from, to]) => unit >= from && unit <= to) ? next(at + 1) : -1;
      }
      case 'empty': {
        const boundary = isWord(at - 1) !== isWord(at);
        const holds = { '^': at === 0, $: at === text.length, b: boundary, B: !boundary }[node.what];
        return holds ? next(at) : -1;
      }
      case 'seq': {
        const from = (k: number, i: number): number => (k === node.nodes.length ? next(i) : match(node.nodes[k], i, (j) => from(k + 1, j)));
        return from(0, at);
      }
      case 'alt':
        for (const option of node.options) {
          const end = match(option, at, next);
          if (end !== -1) return end;
        }
        return -1;
      case 'repeat': {
        const more = (n: number, i: number): number => {
          const again = (): number =>
            n < node.max ? match(node.node, i, (j) => (j === i && n >= node.min ? -1 : more(n + 1, j))) : -1;
          if (n < node.min) return again();
          if (node.lazy) {
            const end = next(i);
            return end !== -1 ? end : again();
          }
          const end = again();
          return end !== -1 ? end : next(i);
        };
        return more(0, at);
      }
    }
  };
  const found: Array<[number, number]> = [];
  for (let at = 0; at <= text.length; ) {
    const end = match(tree, at, (i) => i);
    if (end !== -1) found.push([at, end]);
    at = end > at ? end : at + 1;
  }
  return { found, steps };
}

let seed = 1;
const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
const pick = <T>(items: readonly T[]): T => items[next(items.length)];

const UNITS = ['a', 'b', 'c', '1', '-', ' ', '\\.', '=', '\\d', '\\w', '\\s', '\\S', '\\W', '.', '[ab]', '[^a]', '[a-c1]', '[^\\s=]', '[\\w-]', '[-. ]'];
const REPEATS = ['*', '+', '?', '{2}', '{1,3}', '{2,}', '{0,2}', '*?', '+?', '??', '{1,2}?'];

function pattern(depth: number): string {
  const parts = Array.from({ length: 1 + next(4) }, () => {
    const kind = next(12);
    if (kind === 0) return pick(['\\b', '\\B', '^', '$']);
    const atom = depth > 0 && kind < 4 ? `${pick(['(', '(?:', '(?<n>'])}${pattern(depth - 1)})` : pick(UNITS);
    return next(3) === 0 ? atom + pick(REPEATS) : atom;
  }).join('');
  return next(5) === 0 && depth > 0 ? `${parts}|${pattern(depth - 1)}` : parts;
}

/** A text the tree could match, or the start of one. */
function sample(node: RegexTree): string {
  switch (node.type) {
    case 'unit': {
      const [from, to] = pick(node.set);
      const candidates = [...'aabc11-=. x\n'].filter((c) => node.set.some(([f, t]) => c.charCodeAt(0) >= f && c.charCodeAt(0) <= t));
      return candidates.length > 0 ? pick(candidates) : String.fromCharCode(from + next(to - from + 1));
    }
    case 'empty':
      return '';
    case 'seq':
      return node.nodes.map(sample).join('');
    case 'alt':
      return sample(pick(node.options));
    case 'repeat': {
      const times = Math.min(node.max, node.min + pick([0, 1, 2, 30]));
      const one = next(2) === 0 ? sample(node.node) : null;
      return Array.from({ length: times }, () => one ?? sample(node.node)).join('');
    }
  }
}

function texts(tree: RegexTree): string[] {
  const random = (n: number): string => Array.from({ length: n }, () => pick([...'aaabc11-=. x\n'])).join('');
  const good = sample(tree);
  const cut = good.slice(0, Math.max(0, good.length - 1));
  return [
    random(60),
    pick([...'abc1- .=']).repeat(150),
    good,
    cut + 'x',
    `${cut}\n`.repeat(8),
    cut.repeat(8),
    (sample(tree) + sample(tree).slice(0, 3)).repeat(4),
    random(5).repeat(20),
  ].map((text) => text.slice(0, 250));
}

describe('regexStepBound', () => {
  it('is never passed, on random patterns and on texts made to nearly match them', () => {
    let accepted = 0;
    let closest = 0;
    for (let round = 0; round < 20_000; round++) {
      const source = pattern(2);
      const tree = readPlainRegex(source, '');
      const bound = regexStepBound(source, '');
      if (!tree || bound(0) === Infinity) continue;
      let engine: RegExp;
      try {
        engine = new RegExp(source, 'g');
      } catch {
        continue; // the same group name twice
      }
      accepted++;
      for (const text of texts(tree)) {
        const limit = bound(text.length);
        const { found, steps } = search(tree, text, limit);
        closest = Math.max(closest, steps / limit);
        // The tree says what the engine does, so its steps are worth counting.
        const real = [...text.matchAll(engine)].map((m): [number, number] => [m.index, m.index + m[0].length]);
        expect(found, `${source} on ${JSON.stringify(text)}`).toEqual(real);
      }
    }
    expect(accepted).toBeGreaterThan(3_000);
    // Not so generous that it says nothing.
    expect(closest).toBeGreaterThan(0.2);
  });

  it('holds when case is ignored', () => {
    // One letter of each pair stands for the other, and a few letters for more than one.
    for (const [source, text] of [['k+K', '\u212a'], ['s*S', '\u017f'], ['[a-z]+Z', 'z'], ['\u03c3+\u03c2', '\u03a3'], ['i+I', '\u0131']]) {
      expect(regexStepBound(source, 'gi')(10), `${source} ${text}`).toBe(Infinity);
    }
    expect(regexStepBound('a+A', 'g')(10)).toBeLessThan(Infinity);
    for (const source of ['[^k]', '[^s]', '\\W', '[a-z]', '[^a-z]', '\u00e9', '\\w', '[\\w-\u00ff]', '\u03c3']) {
      const engine = new RegExp(`^${source}$`, 'i');
      const { set } = readPlainRegex(source, 'i') as Extract<RegexTree, { type: 'unit' }>;
      for (let unit = 0; unit <= 0xffff; unit++) {
        if (!engine.test(String.fromCharCode(unit))) continue;
        if (!set.some(([from, to]) => unit >= from && unit <= to)) expect.fail(`${source} takes unit ${unit}`);
      }
    }
  });

  it('gives no bound to a pattern that is not plain', () => {
    const others = [
      '(\\w|\\d)+@', '(a|aa)+$', '(a+)+', '(a*)*', '\\w+\\w+', '\\w+\\d', '(\\w+\\s?)*$', '(a|ab|b)+c', '(\\w+,)+', '(a{1,30}){1,30}b',
      'a(?=b)', 'a(?!b)', '(?<=a)b', '(?<!a)b', '(a)\\1', '(?<n>a)\\k<n>', '(|){30}c', '(a|){20}b', 'a{', ']', '\\a', '[]', '(', 'a**',
      '(?:a?){25}a{25}', `${'(?:a|a)'.repeat(40)}b`, 'a'.repeat(1_001),
    ];
    for (const source of others) {
      const bound = regexStepBound(source, 'gi')(300);
      expect(bound, source).toBeGreaterThan(1e8);
    }
    for (const flags of ['u', 'v', 's', 'y']) expect(regexStepBound('a', flags)(1), flags).toBe(Infinity);
  });

  it('leaves ordinary rules room for ordinary texts', () => {
    const ordinary: Record<string, number> = {
      '\\bEMP-\\d{6}\\b': 10_000,
      'password=\\S+': 10_000,
      '\\b\\d{3}-\\d{2}-\\d{4}\\b': 10_000,
      '\\b(?:visa|amex|mastercard)\\s*[:=]\\s*\\d{12,19}\\b': 3_000,
      '[A-Z]{2}\\d{2}[A-Z0-9]{11,30}': 3_000,
      'Bearer\\s+[A-Za-z0-9._-]+': 5_000,
      '\\bcust_[a-z0-9]{8,32}\\b': 3_000,
      'user_id:\\s*([a-z0-9]+)': 5_000,
    };
    for (const [source, length] of Object.entries(ordinary)) {
      expect(regexStepBound(source, 'gi')(length), source).toBeLessThan(1_000_000);
    }
  });

  it('means little time', () => {
    // The longest text each may read on the event loop, made only of near matches.
    const worst: Array<[string, string]> = [
      ['a+b', 'a'], ['\\s+x', ' '], ['[^=]+=', 'a'], ['\\w+@', 'a'], ['.*;', 'a'], ['\\S+\\s\\S+\\s=', 'a a'],
    ];
    for (const [source, piece] of worst) {
      const bound = regexStepBound(source, 'gi');
      let length = 1;
      while (bound(length * 2) <= 3_000_000) length *= 2;
      const text = piece.repeat(length).slice(0, length);
      const regex = new RegExp(source, 'gi');
      text.replace(regex, '');
      const started = performance.now();
      text.replace(regex, '');
      expect(performance.now() - started, source).toBeLessThan(50);
    }
  });
});
