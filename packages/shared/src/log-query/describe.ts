// The reading of a parsed query written back in the query language, with the
// grouping the grammar implies made explicit.

import { quoteFieldValue } from './edit.js';
import { BUILTIN_FIELD_KEYS, type FieldClause, type FieldRef, type LogQueryNode, type LogSearchQuery, type TextTerm } from './types.js';

const quoted = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** In a list, a bare OR or AND is the operator, not a value. */
const listValue = (value: string): string => (value === 'OR' || value === 'AND' ? quoted(value) : quoteFieldValue(value));

const keyOf = (field: FieldRef): string => ('builtin' in field ? BUILTIN_FIELD_KEYS[field.builtin] : field.metadata);

function describeTerm(term: TextTerm): string {
  return term.kind === 'word' ? term.value : quoted(term.value);
}

function describeClause(clause: FieldClause): string {
  const key = keyOf(clause.field);
  switch (clause.op) {
    case 'in':
    case 'not_in':
      return `${clause.op === 'not_in' ? '-' : ''}${key}:(${clause.values.map(listValue).join(' OR ')})`;
    case 'exists':
      return `${key}:*`;
    case 'not_exists':
      return `-${key}:*`;
    case 'contains':
      return `${key}:*${clause.value}*`;
    case 'equals':
    case 'not_equals':
      return `${clause.op === 'not_equals' ? '-' : ''}${key}:${quoteFieldValue(clause.value!)}`;
    case 'gt':
      return `${key}:>${clause.value}`;
    case 'gte':
      return `${key}:>=${clause.value}`;
    case 'lt':
      return `${key}:<${clause.value}`;
    case 'lte':
      return `${key}:<=${clause.value}`;
  }
}

/** What OR may join without parentheses: message terms, or conditions of one field. */
function orFamily(node: LogQueryNode): string | null {
  if (node.kind === 'text') return 'message';
  if (node.kind === 'regex') return node.field === 'message' ? 'message' : `field:${keyOf(node.field)}`;
  if (node.kind === 'field' && (node.clause.op === 'equals' || node.clause.op === 'in')) {
    return `field:${keyOf(node.clause.field)}`;
  }
  return null;
}

function describeNode(node: LogQueryNode): string {
  switch (node.kind) {
    case 'text':
      return describeTerm(node.term);
    case 'field':
      return describeClause(node.clause);
    case 'regex': {
      const literal = `~${node.regex.ignoreCase ? 'i' : ''}("${node.regex.source.replace(/"/g, '\\"')}")`;
      return node.field === 'message' ? literal : `${keyOf(node.field)}:${literal}`;
    }
    case 'not':
      return node.node.kind === 'text' || node.node.kind === 'regex'
        ? `-${describeNode(node.node)}`
        : `-(${describeNode(node.node)})`;
    case 'and':
      return node.nodes.map((n) => (n.kind === 'or' ? `(${describeNode(n)})` : describeNode(n))).join(' AND ');
    case 'or': {
      const families = new Set(node.nodes.map(orFamily));
      const bare = families.size === 1 && !families.has(null);
      return node.nodes.map((n) => (bare ? describeNode(n) : `(${describeNode(n)})`)).join(' OR ');
    }
  }
}

export function describeLogQuery(query: LogSearchQuery): string {
  const nodes: LogQueryNode[] = [
    ...query.text.all.map((term): LogQueryNode => ({ kind: 'text', term })),
    ...query.text.anyOf.map((terms): LogQueryNode => ({ kind: 'or', nodes: terms.map((term) => ({ kind: 'text', term })) })),
    ...query.text.none.map((term): LogQueryNode => ({ kind: 'not', node: { kind: 'text', term } })),
    ...query.fields.map((clause): LogQueryNode => ({ kind: 'field', clause })),
  ];
  if (query.expression) {
    nodes.push(...(query.expression.kind === 'and' ? query.expression.nodes : [query.expression]));
  }
  if (nodes.length === 0) return '';
  return describeNode(nodes.length === 1 ? nodes[0] : { kind: 'and', nodes });
}
