// The boolean part of a parsed log query as one MongoDB clause. Query clauses
// are two-valued, so `$nor` is the plain negation.

import type { Document } from 'mongodb';
import { REGEX_NUMBER_RANGE } from '@logtide/shared';
import { toPcre } from '../../core/regex-dialect.js';
import type { CompiledNode } from '../../core/types.js';
import { compileJsonFilters, resolvedValueExpr, scalarTextExpr } from './json-path.js';
import { compileTerm, escapeRegex } from './text-query.js';

const PATHS = {
  level: 'level',
  service: 'service',
  hostname: 'metadata.hostname',
  traceId: 'trace_id',
  sessionId: 'session_id',
  spanId: 'span_id',
} as const;

/** The text of a value for a regex: numbers only where every engine writes them alike. */
function plainText(value: Document): Document {
  const size = { $abs: '$$v' };
  const odd = {
    $and: [
      { $in: [{ $type: '$$v' }, ['int', 'long', 'double', 'decimal']] },
      { $ne: ['$$v', 0] },
      {
        $not: [{ $and: [{ $gte: [size, REGEX_NUMBER_RANGE.min] }, { $lt: [size, REGEX_NUMBER_RANGE.max] }] }],
      },
    ],
  };
  // `$abs` refuses anything but a number, so it is only reached for one.
  const isNumber = { $in: [{ $type: '$$v' }, ['int', 'long', 'double', 'decimal']] };
  return {
    $let: {
      vars: { v: value },
      in: { $cond: [{ $cond: [isNumber, odd, false] }, null, scalarTextExpr('$$v' as unknown as Document)] },
    },
  };
}

/** `$regexMatch` is false for null: a log without a text value never matches. */
const regexOn = (input: Document, regex: string): Document => ({ $expr: { $regexMatch: { input, regex } } });

export function compileExpression(node: CompiledNode): Document {
  switch (node.kind) {
    case 'and':
      return { $and: node.nodes.map(compileExpression) };
    case 'or':
      return { $or: node.nodes.map(compileExpression) };
    case 'not':
      return { $nor: [compileExpression(node.node)] };
    case 'text':
      return compileTerm(node.term);
    case 'builtin':
      // A list is not a value: `$in` alone would look inside it.
      return { [PATHS[node.field]]: { $in: node.values, $not: { $type: 'array' } } };
    case 'metadata':
      return compileJsonFilters([node.filter], 'metadata')[0];
    case 'regex': {
      const { field, regex } = node;
      const pattern = toPcre(regex);
      if (field === 'message') {
        // Cheap literal matches first, so fewer values reach the regex.
        const prefilter = regex.literals.map((l) => ({
          message: { $regex: escapeRegex(l), ...(regex.ignoreCase ? { $options: 'i' } : {}) },
        }));
        const match = { message: { $regex: pattern } };
        return prefilter.length === 0 ? match : { $and: [...prefilter, match] };
      }
      if ('builtin' in field) {
        // Typed fields are strings; anything else under the path (a numeric hostname) is none.
        const path = `$${PATHS[field.builtin]}`;
        return regexOn({ $cond: [{ $eq: [{ $type: path }, 'string'] }, path, null] }, pattern);
      }
      return regexOn(plainText(resolvedValueExpr('metadata', field.metadata)), pattern);
    }
  }
}
