// ============================================================================
// parseLogQuery (spec 5.3 / 6.3, plan D1 and D2)
// ============================================================================
// Lexes the input, joins OR chains (free text into any-of groups, values of
// one field into an in-list), applies the built-in operator rules and the
// metadataFilterSchema limits, and reports the first error by position.

import { LOG_LEVELS } from '../constants/log-constants.js';
import { isNumericFilterOp, parseDecimalNumber, type NumericFilterOp } from '../schemas/metadata-filter.js';
import { isDurationUnit, parseDurationMs, splitNumberUnit } from './duration.js';
import { builtinForKey } from './keys.js';
import { lexLogQuery, LOG_QUERY_MESSAGES, type LexItem, type LexValue } from './lexer.js';
import { LOG_REGEX_LIMITS, parseLogRegex } from './regex.js';
import {
  LOG_QUERY_LIMITS,
  type BuiltinField,
  type FieldClause,
  type FieldRef,
  type LogQueryNode,
  type LogSearchQuery,
  type ParseLogQueryResult,
  type QueryToken,
  type TextTerm,
} from './types.js';

type TextItem = Extract<LexItem, { type: 'text' }>;
type FieldItem = Extract<LexItem, { type: 'field' }>;
type TermItem = TextItem | FieldItem | Extract<LexItem, { type: 'error' }>;

interface ParseError {
  message: string;
  position: number;
}

export type ShapeOp = FieldClause['op'] | 'not_contains';

export interface ParseLogQueryOptions {
  /**
   * Metadata keys whose comparisons accept a duration unit (`duration:>500ms`).
   * Everywhere else a unit is an error: the unit of a stored value is unknown.
   * The clause keeps the operand as typed; `parseDurationMs` reads it.
   */
  durationKeys?: readonly string[];
}

const COMPARISONS: readonly (readonly [string, NumericFilterOp])[] = [
  ['>=', 'gte'],
  ['<=', 'lte'],
  ['>', 'gt'],
  ['<', 'lt'],
];
const OPPOSITE: Record<NumericFilterOp, string> = { gt: '<=', gte: '<', lt: '>=', lte: '>' };

/** A bare value that starts with a comparison operator: the operator and the operand text after it. */
export function comparisonOf(text: string): { op: NumericFilterOp; symbol: string; operand: string } | null {
  for (const [symbol, op] of COMPARISONS) {
    if (text.startsWith(symbol)) return { op, symbol, operand: text.slice(symbol.length) };
  }
  return null;
}

/** The problem with a comparison operand, with its offset inside the operand. */
function operandError(
  operand: string,
  symbol: string,
  key: string,
  allowUnit: boolean
): { message: string; offset: number } | null {
  const { number, unit } = splitNumberUnit(operand);
  const invalid = { message: LOG_QUERY_MESSAGES.COMPARISON_NUMBER(symbol), offset: 0 };
  if (number === '' || parseDecimalNumber(number) === null) return invalid;
  if (unit === '') return null;
  if (!/^[A-Za-z]+$/.test(unit)) return invalid;
  const offset = number.length;
  if (!allowUnit) return { message: LOG_QUERY_MESSAGES.COMPARISON_UNIT(key, unit), offset };
  if (!isDurationUnit(unit)) return { message: LOG_QUERY_MESSAGES.COMPARISON_UNKNOWN_UNIT(unit), offset };
  if (parseDurationMs(operand) === null) return { message: LOG_QUERY_MESSAGES.COMPARISON_UNIT_RANGE, offset: 0 };
  return null;
}

const WORD_ONLY = /^[\p{L}\p{N}_]+$/u;
const EQUALS_ONLY = new Set<BuiltinField>(['traceId', 'sessionId', 'spanId']);
const BUILTIN_OPS = new Set<ShapeOp>(['equals', 'not_equals', 'in', 'not_in']);
const LEVELS = new Set<string>(LOG_LEVELS);

const emptyQuery = (): LogSearchQuery => ({ text: { all: [], anyOf: [], none: [] }, fields: [] });

function isOperator(item: LexItem | undefined): boolean {
  return item !== undefined && (item.type === 'or' || item.type === 'and');
}

function textTerm(item: TextItem): TextTerm | null {
  if (item.quoted) return item.value === '' ? null : { kind: 'phrase', value: item.value };
  return { kind: WORD_ONLY.test(item.value) ? 'word' : 'phrase', value: item.value };
}

/**
 * Operator and raw values of one field clause as typed (before built-in rules).
 * Internal: the query editors classify clauses with it too.
 */
export function shapeOf(item: FieldItem): { op: ShapeOp; values: string[] } {
  const v = item.value;
  if (v.kind === 'list') return { op: item.negated ? 'not_in' : 'in', values: v.values.map((x) => x.text) };
  if (v.kind === 'quoted') return { op: item.negated ? 'not_equals' : 'equals', values: [v.text] };
  const comparison = comparisonOf(v.text);
  if (comparison) return { op: comparison.op, values: [comparison.operand] };
  if (v.text === '*') return { op: item.negated ? 'not_exists' : 'exists', values: [] };
  if (v.text.length >= 3 && v.text.startsWith('*') && v.text.endsWith('*')) {
    return { op: item.negated ? 'not_contains' : 'contains', values: [v.text.slice(1, -1)] };
  }
  return { op: item.negated ? 'not_equals' : 'equals', values: [v.text] };
}

function isComparison(item: FieldItem): boolean {
  return isNumericFilterOp(shapeOf(item).op);
}

function fieldIdentity(key: string): string {
  const builtin = builtinForKey(key);
  return builtin ? `builtin:${builtin}` : `metadata:${key}`;
}

/** Positive equals or in clauses of one field can be OR-ed into one in-list. */
function isMergeable(item: FieldItem): boolean {
  const op = shapeOf(item).op;
  return op === 'equals' || op === 'in';
}

type FieldBuild = { clause: FieldClause } | { error: ParseError; index: number };

function buildField(items: FieldItem[], indexes: number[], options: ParseLogQueryOptions): FieldBuild {
  const fail = (message: string, position: number, n: number): FieldBuild => ({
    error: { message, position },
    index: indexes[n],
  });
  for (let n = 0; n < items.length; n++) {
    if (items[n].key.length > LOG_QUERY_LIMITS.maxKeyLength) return fail(LOG_QUERY_MESSAGES.KEY_TOO_LONG, items[n].start, n);
  }
  const first = items[0];
  const builtin = builtinForKey(first.key);
  const shapes = items.map(shapeOf);
  const op: ShapeOp = items.length > 1 ? 'in' : shapes[0].op;

  for (let n = 0; n < items.length; n++) {
    const list = items[n].value;
    if (list.kind !== 'list') continue;
    const bad = list.values.find((v) => !v.quoted && comparisonOf(v.text) !== null);
    if (bad) return fail(LOG_QUERY_MESSAGES.COMPARISON_LIST, bad.start, n);
  }

  if (builtin) {
    if (EQUALS_ONLY.has(builtin) ? op !== 'equals' : !BUILTIN_OPS.has(op)) {
      const message = EQUALS_ONLY.has(builtin)
        ? LOG_QUERY_MESSAGES.BUILTIN_EQ_ONLY(first.key)
        : LOG_QUERY_MESSAGES.BUILTIN_OP(first.key);
      return fail(message, first.start, 0);
    }
  }
  if (op === 'not_contains') return fail(LOG_QUERY_MESSAGES.NEGATED_CONTAINS, first.start, 0);

  if (isNumericFilterOp(op)) {
    const bare = first.value as Extract<LexValue, { text: string }>;
    const comparison = comparisonOf(bare.text)!;
    if (first.negated) {
      return fail(LOG_QUERY_MESSAGES.COMPARISON_NEGATED(first.key, OPPOSITE[op], comparison.operand), first.start, 0);
    }
    const allowUnit = options.durationKeys?.includes(first.key) ?? false;
    const problem = operandError(comparison.operand, comparison.symbol, first.key, allowUnit);
    if (problem) return fail(problem.message, bare.start + comparison.symbol.length + problem.offset, 0);
  }

  const values: string[] = [];
  for (let n = 0; n < items.length; n++) {
    const item = items[n];
    for (const value of shapes[n].values) {
      if (value.length > LOG_QUERY_LIMITS.maxValueLength) return fail(LOG_QUERY_MESSAGES.VALUE_TOO_LONG, item.start, n);
    }
    if (builtin === 'level') {
      const unknown = shapes[n].values.find((value) => !LEVELS.has(value.toLowerCase()));
      if (unknown !== undefined) return fail(LOG_QUERY_MESSAGES.UNKNOWN_LEVEL(unknown), item.start, n);
    }
    values.push(...(builtin === 'level' ? shapes[n].values.map((value) => value.toLowerCase()) : shapes[n].values));
    if (values.length > LOG_QUERY_LIMITS.maxListValues) {
      const position = item.value.kind === 'list' ? item.value.open : item.start;
      return fail(LOG_QUERY_MESSAGES.TOO_MANY_VALUES, position, n);
    }
  }

  const field: FieldRef = builtin ? { builtin } : { metadata: first.key };
  switch (op) {
    case 'in':
    case 'not_in':
      return { clause: { field, op, values } };
    case 'exists':
    case 'not_exists':
      return { clause: { field, op } };
    case 'equals':
    case 'not_equals':
    case 'contains':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return { clause: { field, op, value: values[0] } };
  }
}

export function parseLogQuery(input: string, options: ParseLogQueryOptions = {}): ParseLogQueryResult {
  const lex = lexLogQuery(input);
  const items = lex.items;
  const errors: ParseError[] = lex.error ? [lex.error] : [];
  const failed = new Set<number>();
  const fail = (message: string, position: number, index: number): void => {
    errors.push({ message, position });
    failed.add(index);
  };

  if (items.some((item) => item.type === 'open' || item.type === 'regex')) {
    return parseTree(input, items, errors, lex.structural, options);
  }
  // Without groups or regex: the flat form, exactly as it has always been.
  const flat = items as Exclude<LexItem, { type: 'open' | 'close' | 'regex' }>[];

  // Operators: both sides must be terms; OR joins positive free text, or
  // positive equals / in clauses of the same field.
  const joined = new Set<number>();
  flat.forEach((item, k) => {
    if (item.type !== 'or' && item.type !== 'and') return;
    const left = flat[k - 1];
    const right = flat[k + 1];
    if (!left || isOperator(left) || !right || isOperator(right)) {
      fail(item.type === 'or' ? LOG_QUERY_MESSAGES.OR_SIDES : LOG_QUERY_MESSAGES.AND_SIDES, item.start, k);
      return;
    }
    if (item.type === 'and' || left.type === 'error' || right.type === 'error') return;
    const l = left as TextItem | FieldItem;
    const r = right as TextItem | FieldItem;
    if (l.negated || r.negated) {
      fail(LOG_QUERY_MESSAGES.OR_NEGATED, item.start, k);
    } else if ((l.type === 'field' && isComparison(l)) || (r.type === 'field' && isComparison(r))) {
      fail(LOG_QUERY_MESSAGES.COMPARISON_OR, item.start, k);
    } else if (l.type === 'text' && r.type === 'text') {
      joined.add(k);
    } else if (
      l.type === 'field' &&
      r.type === 'field' &&
      fieldIdentity(l.key) === fieldIdentity(r.key) &&
      isMergeable(l) &&
      isMergeable(r)
    ) {
      joined.add(k);
    } else {
      fail(LOG_QUERY_MESSAGES.OR_MIXED(orSuggestion(input, flat, k)), item.start, k);
    }
  });

  // Group terms into units: a single clause or a chain joined by OR.
  const units: { items: TermItem[]; indexes: number[] }[] = [];
  flat.forEach((item, k) => {
    if (isOperator(item)) return;
    const term = item as TermItem;
    if (k >= 2 && joined.has(k - 1)) {
      const unit = units[units.length - 1];
      unit.items.push(term);
      unit.indexes.push(k);
    } else {
      units.push({ items: [term], indexes: [k] });
    }
  });

  const query = emptyQuery();
  const positiveBuiltins = new Set<BuiltinField>();
  let metadataClauses = 0;
  for (const unit of units) {
    const first = unit.items[0];
    if (first.type === 'error') continue;
    if (first.type === 'text') {
      const terms = (unit.items as TextItem[]).map(textTerm).filter((t): t is TextTerm => t !== null);
      if (unit.items.length === 1) {
        if (terms.length === 1) (first.negated ? query.text.none : query.text.all).push(terms[0]);
      } else if (terms.length >= 2) {
        query.text.anyOf.push(terms);
      } else if (terms.length === 1) {
        query.text.all.push(terms[0]);
      }
      continue;
    }

    const builtin = builtinForKey(first.key);
    if (!builtin && ++metadataClauses > LOG_QUERY_LIMITS.maxMetadataClauses) {
      fail(LOG_QUERY_MESSAGES.TOO_MANY_FIELDS, first.start, unit.indexes[0]);
      continue;
    }
    const built = buildField(unit.items as FieldItem[], unit.indexes, options);
    if ('error' in built) {
      fail(built.error.message, built.error.position, built.index);
      continue;
    }
    if (builtin && (built.clause.op === 'equals' || built.clause.op === 'in')) {
      if (positiveBuiltins.has(builtin)) {
        fail(LOG_QUERY_MESSAGES.DUPLICATE_BUILTIN(first.key), first.start, unit.indexes[0]);
        continue;
      }
      positiveBuiltins.add(builtin);
    }
    query.fields.push(built.clause);
  }

  const tokens = buildTokens(items, failed);
  if (errors.length > 0) {
    const error = errors.reduce((a, b) => (b.position < a.position ? b : a));
    return { ok: false, error: { message: error.message, position: error.position }, tokens };
  }
  return { ok: true, query, tokens };
}

/** `(a) OR (b)` for the OR chain around the operator at `k`, as the user would write it. */
function orSuggestion(input: string, items: LexItem[], k: number): string {
  const isOr = (n: number): boolean => items[n]?.type === 'or';
  // The whole operand ending or starting at `n`, parentheses included.
  const span = (n: number, step: 1 | -1): number => {
    const [into, out] = step === 1 ? ['open', 'close'] : ['close', 'open'];
    if (items[n]?.type !== into) return n;
    let depth = 0;
    for (let m = n; m >= 0 && m < items.length; m += step) {
      if (items[m].type === into) depth++;
      else if (items[m].type === out && --depth === 0) return m;
    }
    return n;
  };
  const operands: [number, number][] = [];
  for (let op = k; isOr(op); ) {
    const first = span(op - 1, -1);
    operands.unshift([first, op - 1]);
    op = first - 1;
  }
  for (let op = k; isOr(op); ) {
    const last = span(op + 1, 1);
    operands.push([op + 1, last]);
    op = last + 1;
  }
  return operands
    .filter(([a, b]) => items[a] && items[b])
    .map(([a, b]) => {
      const text = input.slice(items[a].start, items[b].end);
      return a !== b && items[a].type === 'open' ? text : `(${text})`;
    })
    .join(' OR ');
}

// ----------------------------------------------------------------------------
// Queries with groups or regex
// ----------------------------------------------------------------------------

type RegexItem = Extract<LexItem, { type: 'regex' }>;
type LeafItem = TextItem | FieldItem | RegexItem | Extract<LexItem, { type: 'error' }>;

/** One operand of a sequence: a term, or a group with its own sequence. */
type Element =
  | { type: 'leaf'; item: LeafItem; index: number }
  | { type: 'operator'; op: 'or' | 'and'; index: number; start: number }
  | { type: 'group'; negated: boolean; start: number; index: number; body: Element[] };

type Operand = Exclude<Element, { type: 'operator' }>;

function toElements(items: LexItem[]): Element[] {
  const root: Element[] = [];
  const stack: Element[][] = [root];
  items.forEach((item, index) => {
    const current = stack[stack.length - 1];
    if (item.type === 'open') {
      const body: Element[] = [];
      current.push({ type: 'group', negated: item.negated, start: item.start, index, body });
      stack.push(body);
    } else if (item.type === 'close') {
      if (stack.length > 1) stack.pop();
    } else if (item.type === 'or' || item.type === 'and') {
      current.push({ type: 'operator', op: item.type, index, start: item.start });
    } else {
      current.push({ type: 'leaf', item, index });
    }
  });
  return root;
}

const negatedOperand = (e: Operand): boolean =>
  e.type === 'group' ? e.negated : e.item.type !== 'error' && e.item.negated;

const messageLevel = (item: LeafItem): boolean =>
  item.type === 'text' || (item.type === 'regex' && item.key === undefined);

/** Why OR cannot join two operands; null when it can. */
function orProblem(l: Operand, r: Operand): 'negated' | 'comparison' | 'mixed' | null {
  if (negatedOperand(l) || negatedOperand(r)) return 'negated';
  if (l.type === 'group' || r.type === 'group') return l.type === r.type ? null : 'mixed';
  const a = l.item;
  const b = r.item;
  if (a.type === 'error' || b.type === 'error') return null;
  if ((a.type === 'field' && isComparison(a)) || (b.type === 'field' && isComparison(b))) return 'comparison';
  if (messageLevel(a) || messageLevel(b)) return messageLevel(a) && messageLevel(b) ? null : 'mixed';
  const keyed = (x: typeof a): string => fieldIdentity((x as FieldItem).key);
  const mergeable = (x: typeof a): boolean => x.type === 'regex' || isMergeable(x as FieldItem);
  return keyed(a) === keyed(b) && mergeable(a) && mergeable(b) ? null : 'mixed';
}

const join = (kind: 'and' | 'or', nodes: LogQueryNode[]): LogQueryNode | null => {
  const flat = nodes.flatMap((n) => (n.kind === kind ? n.nodes : [n]));
  if (flat.length === 0) return null;
  return flat.length === 1 ? flat[0] : { kind, nodes: flat };
};

function parseTree(
  input: string,
  items: LexItem[],
  errors: ParseError[],
  unfinished: boolean,
  options: ParseLogQueryOptions
): ParseLogQueryResult {
  // An open quote or parenthesis is what the user is typing: say that, not what follows from it.
  const structural = unfinished ? errors[0] : undefined;
  const failed = new Set<number>();
  const fail = (message: string, position: number, index: number): void => {
    errors.push({ message, position });
    failed.add(index);
  };
  const query = emptyQuery();
  const expression: LogQueryNode[] = [];
  const positiveBuiltins = new Set<BuiltinField>();
  let metadataClauses = 0;
  let conditions = 0;
  let regexes = 0;

  const count = (leaf: Extract<Operand, { type: 'leaf' }>): void => {
    const { start } = leaf.item;
    if (++conditions === LOG_QUERY_LIMITS.maxConditions + 1) {
      fail(LOG_QUERY_MESSAGES.TOO_MANY_CONDITIONS, start, leaf.index);
    }
    if (leaf.item.type === 'regex' && ++regexes === LOG_REGEX_LIMITS.maxPerQuery + 1) {
      fail(LOG_QUERY_MESSAGES.TOO_MANY_REGEXES, start, leaf.index);
    }
  };

  const regexNode = (leaf: Extract<Operand, { type: 'leaf' }>): LogQueryNode | null => {
    const item = leaf.item as RegexItem;
    let field: FieldRef | 'message' = 'message';
    if (item.key !== undefined) {
      if (item.key.length > LOG_QUERY_LIMITS.maxKeyLength) {
        fail(LOG_QUERY_MESSAGES.KEY_TOO_LONG, item.start, leaf.index);
        return null;
      }
      const builtin = builtinForKey(item.key);
      field = builtin ? { builtin } : { metadata: item.key };
    }
    const parsed = parseLogRegex(item.source, item.ignoreCase);
    if (!parsed.ok) {
      fail(parsed.message, item.at[Math.min(parsed.offset, item.at.length - 1)], leaf.index);
      return null;
    }
    return { kind: 'regex', field, regex: parsed.regex };
  };

  const negate = (negated: boolean, node: LogQueryNode | null): LogQueryNode | null =>
    negated && node ? { kind: 'not', node } : node;

  /** The clause of an OR chain of one field (or a single clause). */
  const fieldClause = (leaves: Extract<Operand, { type: 'leaf' }>[]): FieldClause | null => {
    const built = buildField(
      leaves.map((l) => l.item as FieldItem),
      leaves.map((l) => l.index),
      options
    );
    if ('error' in built) {
      fail(built.error.message, built.error.position, built.index);
      return null;
    }
    return built.clause;
  };

  /** The node of one unit: a single operand or a chain joined by OR. */
  const unitNode = (unit: Operand[], depth: number): LogQueryNode | null => {
    const first = unit[0];
    if (first.type === 'group') {
      return join(
        'or',
        (unit as Extract<Operand, { type: 'group' }>[])
          .map((g) => negate(g.negated, groupNode(g, depth + 1)))
          .filter((n): n is LogQueryNode => n !== null)
      );
    }
    const leaves = unit as Extract<Operand, { type: 'leaf' }>[];
    leaves.forEach(count);
    const nodes: (LogQueryNode | null)[] = [];
    const plain = leaves.filter((l) => l.item.type === 'field');
    if (plain.length > 0) {
      const clause = fieldClause(plain);
      if (clause) nodes.push({ kind: 'field', clause });
    }
    for (const leaf of leaves) {
      if (leaf.item.type === 'regex') nodes.push(negate(leaf.item.negated, regexNode(leaf)));
      else if (leaf.item.type === 'text') {
        const term = textTerm(leaf.item);
        if (term) nodes.push(negate(leaf.item.negated, { kind: 'text', term }));
      }
    }
    return join(
      'or',
      nodes.filter((n): n is LogQueryNode => n !== null)
    );
  };

  const groupNode = (group: Extract<Operand, { type: 'group' }>, depth: number): LogQueryNode | null => {
    if (depth > LOG_QUERY_LIMITS.maxDepth) {
      fail(LOG_QUERY_MESSAGES.TOO_DEEP, group.start, group.index);
      return null;
    }
    const nodes = units(group.body)
      .map((unit) => unitNode(unit, depth))
      .filter((n): n is LogQueryNode => n !== null);
    const node = join('and', nodes);
    const broken = group.body.some((e) => e.type === 'leaf' && e.item.type === 'error');
    if (!node && !broken && errors.length === 0) fail(LOG_QUERY_MESSAGES.EMPTY_GROUP, group.start, group.index);
    return node;
  };

  /** Checks the operators of one sequence and groups its operands by OR. */
  const units = (elements: Element[]): Operand[][] => {
    const joined = new Set<number>();
    elements.forEach((e, k) => {
      if (e.type !== 'operator') return;
      const left = elements[k - 1];
      const right = elements[k + 1];
      if (!left || left.type === 'operator' || !right || right.type === 'operator') {
        fail(e.op === 'or' ? LOG_QUERY_MESSAGES.OR_SIDES : LOG_QUERY_MESSAGES.AND_SIDES, e.start, e.index);
        return;
      }
      if (e.op === 'and') return;
      const problem = orProblem(left, right);
      if (problem === 'negated') fail(LOG_QUERY_MESSAGES.OR_NEGATED, e.start, e.index);
      else if (problem === 'comparison') fail(LOG_QUERY_MESSAGES.COMPARISON_OR, e.start, e.index);
      else if (problem === 'mixed') fail(LOG_QUERY_MESSAGES.OR_MIXED(orSuggestion(input, items, e.index)), e.start, e.index);
      else joined.add(k);
    });
    const out: Operand[][] = [];
    elements.forEach((e, k) => {
      if (e.type === 'operator' || (e.type === 'leaf' && e.item.type === 'error')) return;
      if (joined.has(k - 1)) out[out.length - 1]?.push(e);
      else out.push([e]);
    });
    return out;
  };

  for (const unit of units(toElements(items))) {
    const first = unit[0];
    const types = new Set(unit.map((e) => (e.type === 'leaf' ? e.item.type : 'group')));
    if (types.size === 1 && types.has('text')) {
      // Plain text stays in the flat form, where engines know it best.
      const leaves = unit as Extract<Operand, { type: 'leaf' }>[];
      leaves.forEach(count);
      const terms = leaves.map((l) => textTerm(l.item as TextItem)).filter((t): t is TextTerm => t !== null);
      if (unit.length === 1) {
        if (terms.length === 1) ((leaves[0].item as TextItem).negated ? query.text.none : query.text.all).push(terms[0]);
      } else if (terms.length >= 2) {
        query.text.anyOf.push(terms);
      } else if (terms.length === 1) {
        query.text.all.push(terms[0]);
      }
      continue;
    }
    if (types.size === 1 && types.has('field')) {
      const leaves = unit as Extract<Operand, { type: 'leaf' }>[];
      leaves.forEach(count);
      const item = (first as Extract<Operand, { type: 'leaf' }>).item as FieldItem;
      const index = (first as Extract<Operand, { type: 'leaf' }>).index;
      const builtin = builtinForKey(item.key);
      if (!builtin && ++metadataClauses > LOG_QUERY_LIMITS.maxMetadataClauses) {
        fail(LOG_QUERY_MESSAGES.TOO_MANY_FIELDS, item.start, index);
        continue;
      }
      const clause = fieldClause(leaves);
      if (!clause) continue;
      if (builtin && (clause.op === 'equals' || clause.op === 'in')) {
        if (positiveBuiltins.has(builtin)) {
          fail(LOG_QUERY_MESSAGES.DUPLICATE_BUILTIN(item.key), item.start, index);
          continue;
        }
        positiveBuiltins.add(builtin);
      }
      query.fields.push(clause);
      continue;
    }
    const node = unitNode(unit, 0);
    if (node) expression.push(node);
  }

  const tokens = buildTokens(items, failed);
  if (errors.length > 0) {
    const error = structural ?? errors.reduce((a, b) => (b.position < a.position ? b : a));
    return { ok: false, error: { message: error.message, position: error.position }, tokens };
  }
  const node = join('and', expression);
  if (node) query.expression = node;
  return { ok: true, query, tokens };
}

function buildTokens(items: LexItem[], failed: Set<number>): QueryToken[] {
  const tokens: QueryToken[] = [];
  items.forEach((item, k) => {
    if (item.type === 'error' || failed.has(k)) {
      tokens.push({ kind: 'error', start: item.start, end: item.end });
      return;
    }
    if (item.type === 'or' || item.type === 'and') {
      tokens.push({ kind: 'operator', start: item.start, end: item.end });
      return;
    }
    if (item.type === 'close') {
      tokens.push({ kind: 'paren', start: item.start, end: item.end });
      return;
    }
    let start = item.start;
    if (item.negated) {
      tokens.push({ kind: 'negation', start, end: start + 1 });
      start += 1;
    }
    if (item.type === 'field' || (item.type === 'regex' && item.key !== undefined)) {
      tokens.push({ kind: 'field', start, end: item.end });
    } else if (item.type === 'regex' || item.type === 'open') {
      tokens.push({ kind: item.type === 'open' ? 'paren' : 'regex', start, end: item.end });
    } else {
      const kind = item.quoted || !WORD_ONLY.test(item.value) ? 'phrase' : 'word';
      tokens.push({ kind, start, end: item.end });
    }
  });
  return tokens;
}

/** Legacy `searchMode=substring`: the whole input is one phrase, kept as typed. */
export function legacySubstringQuery(input: string): LogSearchQuery {
  const query = emptyQuery();
  if (input.trim() !== '') query.text.all.push({ kind: 'phrase', value: input });
  return query;
}
