// The boolean part of a parsed log query as one PostgreSQL condition. AND and
// OR keep NULL meaning "no match"; only NOT has to turn it into false first.

import { toPostgres } from '../../core/regex-dialect.js';
import type { CompiledNode } from '../../core/types.js';
import { bindJsonKey, compileJsonFilters } from './json-path.js';
import { compileTerm, escapeIlike } from './text-query.js';

const HOSTNAME = "metadata->>'hostname'";

/** A regex reads a hostname only when it is a string. */
const HOSTNAME_STRING = `CASE WHEN jsonb_typeof(metadata->'hostname') = 'string' THEN ${HOSTNAME} END`;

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
        return `${COLUMNS[node.field]} = ANY(${bind(node.values)})`;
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
          subject = bound.key.text;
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
