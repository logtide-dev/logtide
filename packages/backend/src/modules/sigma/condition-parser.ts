/**
 * Sigma condition language: and / or / not, brackets, "1 of" / "all of" over a
 * selection name pattern or "them". "N of" is kept as "at least N" (LogTide has
 * always accepted it). Anything else is an error, so a condition is never
 * half evaluated.
 */

export type ConditionNode =
  | { type: 'selection'; name: string }
  | { type: 'not'; node: ConditionNode }
  | { type: 'and'; nodes: ConditionNode[] }
  | { type: 'or'; nodes: ConditionNode[] }
  /** count null = all of the matching selections. */
  | { type: 'of'; count: number | null; pattern: string };

export type ConditionErrorCode = 'aggregation' | 'condition_syntax';

export class SigmaConditionError extends Error {
  constructor(
    readonly code: ConditionErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'SigmaConditionError';
  }
}

const RESERVED = new Set(['and', 'or', 'not', 'of', '(', ')']);
const MAX_CONDITION_LENGTH = 4096;
const MAX_DEPTH = 64;

export function parseCondition(condition: string): ConditionNode {
  if (condition.length > MAX_CONDITION_LENGTH) {
    throw new SigmaConditionError('condition_syntax', 'The condition is too long');
  }
  if (condition.includes('|')) {
    throw new SigmaConditionError(
      'aggregation',
      'Aggregations in the condition (such as "| count()") are not supported'
    );
  }
  const tokens = condition.replace(/[()]/g, ' $& ').split(/\s+/).filter(Boolean);
  if (tokens.some((t) => t.toLowerCase() === 'near')) {
    throw new SigmaConditionError('aggregation', 'The "near" aggregation is not supported');
  }

  let i = 0;
  let depth = 0;
  const peek = () => tokens[i]?.toLowerCase();
  const fail = (message: string): never => {
    throw new SigmaConditionError('condition_syntax', `Invalid condition: ${message}`);
  };

  const parseOr = (): ConditionNode => {
    const nodes = [parseAnd()];
    while (peek() === 'or') {
      i++;
      nodes.push(parseAnd());
    }
    return nodes.length === 1 ? nodes[0] : { type: 'or', nodes };
  };

  const parseAnd = (): ConditionNode => {
    const nodes = [parseTerm()];
    while (peek() === 'and') {
      i++;
      nodes.push(parseTerm());
    }
    return nodes.length === 1 ? nodes[0] : { type: 'and', nodes };
  };

  const parseTerm = (): ConditionNode => {
    if (++depth > MAX_DEPTH) fail('nested too deeply');
    const token = tokens[i];
    if (token === undefined) return fail('something is missing at the end');
    const lower = token.toLowerCase();
    i++;
    let node: ConditionNode;
    if (lower === 'not') {
      node = { type: 'not', node: parseTerm() };
    } else if (token === '(') {
      node = parseOr();
      if (tokens[i] !== ')') fail('a bracket is not closed');
      i++;
    } else if ((lower === 'all' || /^\d+$/.test(lower)) && peek() === 'of') {
      i++;
      const pattern = tokens[i];
      if (pattern === undefined || RESERVED.has(pattern.toLowerCase())) {
        return fail(`"${token} of" needs a selection name, a pattern or "them"`);
      }
      i++;
      const count = lower === 'all' ? null : Number(lower);
      if (count === 0) fail('"0 of" is not valid');
      node = { type: 'of', count, pattern };
    } else if (RESERVED.has(lower)) {
      return fail(`unexpected "${token}"`);
    } else {
      node = { type: 'selection', name: token };
    }
    depth--;
    return node;
  };

  const tree = parseOr();
  if (i < tokens.length) fail(`unexpected "${tokens[i]}"`);
  return tree;
}

/**
 * A selection name for "a selection that does not exist", written by the
 * upgrade into old conditions that named one. No pattern matches it.
 */
export const UNDEFINED_SELECTION = '_undefined_selection';

/** A name against a pattern with "*", in time linear in both. */
function nameMatcher(pattern: string): (name: string) => boolean {
  const parts = pattern.split('*');
  const first = parts[0];
  const last = parts[parts.length - 1];
  return (name) => {
    if (name.length < first.length + last.length || !name.startsWith(first) || !name.endsWith(last)) return false;
    let from = first.length;
    for (let i = 1; i < parts.length - 1; i++) {
      const at = name.indexOf(parts[i], from);
      if (at === -1 || at + parts[i].length > name.length - last.length) return false;
      from = at + parts[i].length;
    }
    return true;
  };
}

/** The names of the selections of a detection block. */
export function selectionNames(detection: Record<string, unknown>): string[] {
  return Object.keys(detection).filter((k) => k !== 'condition' && k !== 'timeframe');
}

/**
 * The selection a name refers to: the exact one, else the only one that differs
 * in capitals.
 */
export function resolveSelectionName(name: string, names: string[]): string | null {
  if (names.includes(name)) return name;
  const lower = name.toLowerCase();
  const close = names.filter((n) => n.toLowerCase() === lower);
  return close.length === 1 ? close[0] : null;
}

/** Names matched by the pattern of an "of" expression. */
export function selectionsMatching(pattern: string, names: string[]): string[] {
  if (pattern.toLowerCase() === 'them') return names.filter((n) => !n.startsWith('_'));
  if (!pattern.includes('*')) {
    const name = resolveSelectionName(pattern, names);
    return name === null ? [] : [name];
  }
  const candidates = names.filter((n) => n !== UNDEFINED_SELECTION);
  const exact = candidates.filter(nameMatcher(pattern));
  if (exact.length > 0) return exact;
  const matches = nameMatcher(pattern.toLowerCase());
  return candidates.filter((n) => matches(n.toLowerCase()));
}

/** Every selection a condition refers to. */
export function referencedSelections(node: ConditionNode, names: string[]): string[] {
  switch (node.type) {
    case 'selection': {
      const name = resolveSelectionName(node.name, names);
      return name === null ? [] : [name];
    }
    case 'of':
      return selectionsMatching(node.pattern, names);
    case 'not':
      return referencedSelections(node.node, names);
    default:
      return [...new Set(node.nodes.flatMap((n) => referencedSelections(n, names)))];
  }
}
