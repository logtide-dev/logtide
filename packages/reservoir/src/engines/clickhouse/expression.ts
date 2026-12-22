// The boolean part of a parsed log query as one ClickHouse predicate. AND and
// OR keep NULL meaning "no match"; only NOT has to turn it into false first.

import { REGEX_NUMBER_RANGE } from '@logtide/shared';
import { toRe2, usesHyperscan } from '../../core/regex-dialect.js';
import type { CompiledNode } from '../../core/types.js';
import { bindJsonKey, chJsonRawExpr, chJsonScalarExpr, compileJsonFilters } from './json-path.js';
import { compileTerm, phraseLikePattern } from './text-query.js';

const COLUMNS = {
  level: 'level',
  service: 'service',
  hostname: 'hostname',
  traceId: 'trace_id',
  sessionId: 'session_id',
  spanId: 'span_id',
} as const;

/** A hostname is a string: the materialized column is '' both for none and for a number or a list. */
const IS_HOSTNAME = "JSONType(metadata, 'hostname') = 'String'";

/** What a regex reads of a typed field: NULL when the log has none. */
const SUBJECTS = {
  level: 'toString(level)',
  service: 'toString(service)',
  hostname: `if(${IS_HOSTNAME}, toString(hostname), NULL)`,
  traceId: 'trace_id',
  sessionId: 'session_id',
  spanId: 'span_id',
} as const;

export function compileExpression(expression: CompiledNode, queryParams: Record<string, unknown>): string {
  let next = 0;
  const param = (value: unknown, type = 'String'): string => {
    const name = `p_xp${next++}`;
    queryParams[name] = value;
    return `{${name}:${type}}`;
  };

  const compile = (node: CompiledNode): string => {
    switch (node.kind) {
      case 'and':
      case 'or':
        return `(${node.nodes.map(compile).join(node.kind === 'and' ? ' AND ' : ' OR ')})`;
      case 'not':
        return `NOT ifNull(${compile(node.node)}, 0)`;
      case 'text':
        return compileTerm(node.term, queryParams);
      case 'builtin':
        return node.field === 'hostname'
          ? `(hostname IN ${param(node.values, 'Array(String)')} AND ${IS_HOSTNAME})`
          : `${COLUMNS[node.field]} IN ${param(node.values, 'Array(String)')}`;
      case 'metadata':
        return compileJsonFilters([node.filter], 'metadata', queryParams, `p_xm${next++}_`)[0];
      case 'regex': {
        const { field, regex } = node;
        let subject: string;
        if (field === 'message') subject = 'message';
        else if ('builtin' in field) subject = SUBJECTS[field.builtin];
        else {
          const key = bindJsonKey(field.metadata, `p_xk${next++}`, queryParams);
          const raw = chJsonRawExpr('metadata', key);
          const size = `abs(toFloat64OrZero(${raw}))`;
          const odd = `match(${raw}, '^-?[0-9]') AND ${size} != 0 AND NOT (${size} >= ${REGEX_NUMBER_RANGE.min} AND ${size} < ${REGEX_NUMBER_RANGE.max})`;
          subject = `if(${odd}, NULL, ${chJsonScalarExpr('metadata', key)})`;
        }
        // The fixed strings first: the lowercase ngram index skips granules.
        const prefilter =
          field === 'message'
            ? regex.literals.map((l) => `lowerUTF8(message) LIKE ${param(phraseLikePattern(l))}`)
            : [];
        const pattern = param(toRe2(regex));
        const match = usesHyperscan(regex)
          ? `(isNotNull(${subject}) AND multiMatchAny(ifNull(${subject}, ''), [${pattern}]))`
          : `ifNull(match(${subject}, ${pattern}), 0)`;
        return prefilter.length === 0 ? match : `(${[...prefilter, match].join(' AND ')})`;
      }
    }
  };

  return compile(expression);
}
