// ============================================================================
// matchesLogSearch: in-memory evaluation of a parsed query (plan D3)
// ============================================================================
// Used by live tail and as the conformance oracle, so every engine must give
// the same answer on the conformance corpus.

import { parseDecimalNumber } from '../schemas/metadata-filter.js';
import { resolveMetadataPath } from '../utils/metadata-path.js';
import { metadataValueText, tokenizeWords } from './tokenize.js';
import type { LogRegex } from './regex.js';
import type { BuiltinField, FieldClause, FieldRef, LogQueryNode, LogSearchQuery, MatchableLog, TextTerm } from './types.js';

function builtinValue(log: MatchableLog, field: BuiltinField): string | undefined {
  switch (field) {
    case 'level':
      return log.level ?? undefined;
    case 'service':
      return log.service ?? undefined;
    case 'hostname': {
      // Engines filter on metadata.hostname, which is where ingestion stores it.
      const fromMetadata = log.metadata?.hostname;
      return typeof fromMetadata === 'string' ? fromMetadata : (log.hostname ?? undefined);
    }
    case 'traceId':
      return log.traceId ?? undefined;
    case 'sessionId':
      return log.sessionId ?? undefined;
    case 'spanId':
      return log.spanId ?? undefined;
  }
}

/** The number a stored value stands for: a finite number or a plain decimal string, nothing else. */
function numericValue(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return parseDecimalNumber(value) ?? undefined;
  return undefined;
}

function compare(op: 'gt' | 'gte' | 'lt' | 'lte', stored: number, bound: number): boolean {
  switch (op) {
    case 'gt':
      return stored > bound;
    case 'gte':
      return stored >= bound;
    case 'lt':
      return stored < bound;
    case 'lte':
      return stored <= bound;
  }
}

function fieldValue(log: MatchableLog, field: FieldRef): unknown {
  return 'builtin' in field ? builtinValue(log, field.builtin) : resolveMetadataPath(log.metadata, field.metadata);
}

/** One regex of a query and what it reads. */
export interface LogRegexCondition {
  field: FieldRef | 'message';
  regex: LogRegex;
}

/** The regex conditions of a query, in the order `matchesLogSearch` expects their results. */
export function logQueryRegexes(query: LogSearchQuery): LogRegexCondition[] {
  const out: LogRegexCondition[] = [];
  const visit = (node: LogQueryNode): void => {
    if (node.kind === 'and' || node.kind === 'or') node.nodes.forEach(visit);
    else if (node.kind === 'not') visit(node.node);
    else if (node.kind === 'regex') out.push(node);
  };
  if (query.expression) visit(query.expression);
  return out;
}

/**
 * The numbers a regex reads. Outside this range the databases do not write a
 * number the same way (`1e21`, `1e+21`, all the zeros), so it has no text there.
 */
export const REGEX_NUMBER_RANGE = { min: 1e-4, max: 1e15 } as const;

/**
 * The text a regex runs on, the same `key:*text*` reads; undefined when the log
 * has none (the regex then does not match, whatever it is).
 */
export function regexSubject(log: MatchableLog, field: FieldRef | 'message'): string | undefined {
  if (field === 'message') return log.message;
  const value = fieldValue(log, field);
  if (typeof value === 'number' && value !== 0) {
    const size = Math.abs(value);
    if (!(size >= REGEX_NUMBER_RANGE.min && size < REGEX_NUMBER_RANGE.max)) return undefined;
  }
  return metadataValueText(value);
}

function clauseMatches(log: MatchableLog, clause: FieldClause): boolean {
  const resolved = fieldValue(log, clause.field);
  const text = metadataValueText(resolved);
  switch (clause.op) {
    case 'equals':
      return text !== undefined && text === clause.value;
    case 'not_equals':
      return !(text !== undefined && text === clause.value);
    case 'in':
      return text !== undefined && clause.values.includes(text);
    case 'not_in':
      return !(text !== undefined && clause.values.includes(text));
    case 'exists':
      return resolved !== undefined;
    case 'not_exists':
      return resolved === undefined;
    case 'contains':
      return text !== undefined && clause.value !== undefined && text.toLowerCase().includes(clause.value.toLowerCase());
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const stored = numericValue(resolved);
      const bound = clause.value === undefined ? null : parseDecimalNumber(clause.value);
      return stored !== undefined && bound !== null && compare(clause.op, stored, bound);
    }
  }
}

/**
 * True when the log matches every part of the query: free text against the
 * message (words by token, phrases by case-insensitive substring), built-ins
 * exactly, metadata by text form. Negative clauses match missing keys.
 */
export function matchesLogSearch(
  log: MatchableLog,
  query: LogSearchQuery,
  regexResults?: readonly boolean[]
): boolean {
  let words: Set<string> | undefined;
  let lowerMessage: string | undefined;
  const termMatches = (term: TextTerm): boolean => {
    if (term.kind === 'word') {
      words ??= new Set(tokenizeWords(log.message));
      return words.has(term.value.toLowerCase());
    }
    lowerMessage ??= log.message.toLowerCase();
    return lowerMessage.includes(term.value.toLowerCase());
  };
  const { all, anyOf, none } = query.text;
  if (!all.every(termMatches)) return false;
  if (!anyOf.every((group) => group.some(termMatches))) return false;
  if (none.some(termMatches)) return false;
  if (!query.fields.every((clause) => clauseMatches(log, clause))) return false;
  if (!query.expression) return true;

  // Regexes never run here: a user's pattern can take forever. Without their
  // results the log does not match, under a negation too.
  const conditions = logQueryRegexes(query);
  if (conditions.length > 0 && regexResults?.length !== conditions.length) return false;
  let next = 0;
  const evaluate = (node: LogQueryNode): boolean => {
    switch (node.kind) {
      // Every child is evaluated: the results are read in order.
      case 'and':
        return node.nodes.map(evaluate).every(Boolean);
      case 'or':
        return node.nodes.map(evaluate).some(Boolean);
      case 'not':
        return !evaluate(node.node);
      case 'text':
        return termMatches(node.term);
      case 'field':
        return clauseMatches(log, node.clause);
      case 'regex':
        return regexResults![next++] && regexSubject(log, node.field) !== undefined;
    }
  };
  return evaluate(query.expression);
}
