// The boolean part of a parsed log query as one PostgreSQL condition. AND and
// OR keep NULL meaning "no match"; only NOT has to turn it into false first.

import { REGEX_NUMBER_RANGE } from '@logtide/shared';
import { toPostgres } from '../../core/regex-dialect.js';
import type { CompiledNode } from '../../core/types.js';
import { bindJsonKey, compileJsonFilters } from './json-path.js';
import { compileTerm, escapeIlike } from './text-query.js';

const HOSTNAME = "metadata->>'hostname'";

/** A hostname is a string: a number or a list there is no hostname, on every engine. */
const IS_HOSTNAME = "jsonb_typeof(metadata->'hostname') = 'string'";
const HOSTNAME_STRING = `CASE WHEN ${IS_HOSTNAME} THEN ${HOSTNAME} END`;

const COLUMNS = {
  level: 'level',
  service: 'service',
  hostname: HOSTNAME,
  traceId: 'trace_id',
  sessionId: 'session_id',
  spanId: 'span_id',
} as const;

export function compileExpression(
  expression: CompiledNode,
  startIdx: number,
): { condition: string; values: unknown[]; nextIdx: number } {
  const values: unknown[] = [];
  let idx = startIdx;
  const bind = (value: unknown): string => {
    values.push(value);
    return `$${idx++}`;
  };
  const take = (part: { values: unknown[]; nextIdx: number }): void => {
    values.push(...part.values);
    idx = part.nextIdx;
  };

  const compile = (node: CompiledNode): string => {
    switch (node.kind) {
      case 'and':
      case 'or':
        return `(${node.nodes.map(compile).join(node.kind === 'and' ? ' AND ' : ' OR ')})`;
      case 'not':
        return `NOT COALESCE(${compile(node.node)}, false)`;
      case 'text': {
        const term = compileTerm(node.term, idx);
        take(term);
        return term.condition;
      }
      case 'builtin':
        // The plain expression first, which the index serves.
        return node.field === 'hostname'
          ? `(${HOSTNAME} = ANY(${bind(node.values)}) AND ${IS_HOSTNAME})`
          : `${COLUMNS[node.field]} = ANY(${bind(node.values)})`;
      case 'metadata': {
        const filter = compileJsonFilters([node.filter], 'metadata', idx);
        take(filter);
        return filter.conditions[0];
      }
      case 'regex': {
        const { field, regex } = node;
        let subject: string;
        if (field === 'message') subject = 'message';
        else if ('builtin' in field) subject = field.builtin === 'hostname' ? HOSTNAME_STRING : COLUMNS[field.builtin];
        else {
          const bound = bindJsonKey('metadata', field.metadata, idx);
          take(bound);
          const { value, text } = bound.key;
          const size = `abs((${value} #>> '{}')::numeric)`;
          const plain = `${size} = 0 OR (${size} >= ${REGEX_NUMBER_RANGE.min} AND ${size} < ${REGEX_NUMBER_RANGE.max})`;
          subject = `CASE WHEN jsonb_typeof(${value}) <> 'number' THEN ${text} WHEN ${plain} THEN ${text} END`;
        }
        // The fixed strings first: the trigram index finds the candidates.
        const like = regex.ignoreCase ? 'ILIKE' : 'LIKE';
        const prefilter =
          field === 'message' ? regex.literals.map((l) => `message ${like} ${bind(`%${escapeIlike(l)}%`)}`) : [];
        const match = `${subject} ~ ${bind(toPostgres(regex))}`;
        return prefilter.length === 0 ? match : `(${[...prefilter, match].join(' AND ')})`;
      }
    }
  };

  return { condition: compile(expression), values, nextIdx: idx };
}
