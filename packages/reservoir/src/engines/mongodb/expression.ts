// The boolean part of a parsed log query as one MongoDB clause. Query clauses
// are two-valued, so `$nor` is the plain negation.

import type { Document } from 'mongodb';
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
      return { [PATHS[node.field]]: { $in: node.values } };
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
      const path = 'builtin' in field ? PATHS[field.builtin] : null;
      const value: Document | string = path ? `$${path}` : resolvedValueExpr('metadata', (field as { metadata: string }).metadata);
      return regexOn(scalarTextExpr(value as Document), pattern);
    }
  }
}
