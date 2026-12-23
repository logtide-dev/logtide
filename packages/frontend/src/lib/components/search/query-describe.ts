// Human-readable readings of a parsed query (export summary, query bar).

import {
  describeLogQuery,
  type BuiltinField,
  type FieldClause,
  type LogSearchQuery,
  type QueryToken,
  type TextTerm,
} from '@logtide/shared';

const BUILTIN_LABELS: Record<BuiltinField, string> = {
  level: 'Level',
  service: 'Service',
  hostname: 'Host',
  traceId: 'Trace',
  sessionId: 'Session',
  spanId: 'Span',
};

function fieldLabel(field: FieldClause['field']): string {
  return 'builtin' in field ? BUILTIN_LABELS[field.builtin] : `Metadata ${field.metadata}`;
}

function quoted(term: TextTerm): string {
  return `"${term.value}"`;
}

function describeField(clause: FieldClause): string {
  const label = fieldLabel(clause.field);
  switch (clause.op) {
    case 'equals':
      return `${label} is ${clause.value ?? ''}`;
    case 'not_equals':
      return `${label} is not ${clause.value ?? ''}`;
    case 'in':
      return `${label} is one of ${clause.values.join(', ')}`;
    case 'not_in':
      return `${label} is none of ${clause.values.join(', ')}`;
    case 'exists':
      return `${label} exists`;
    case 'not_exists':
      return `${label} does not exist`;
    case 'contains':
      return `${label} contains ${clause.value ?? ''}`;
    case 'gt':
      return `${label} is greater than ${clause.value ?? ''}`;
    case 'gte':
      return `${label} is at least ${clause.value ?? ''}`;
    case 'lt':
      return `${label} is less than ${clause.value ?? ''}`;
    case 'lte':
      return `${label} is at most ${clause.value ?? ''}`;
  }
}

/** One line per clause: free text (all, any-of, none) first, then field clauses in order, then groups and regex. */
export function describeQuery(query: LogSearchQuery): string[] {
  const lines: string[] = [];
  for (const term of query.text.all) {
    lines.push(term.kind === 'word' ? `Message contains the word ${quoted(term)}` : `Message contains ${quoted(term)}`);
  }
  for (const group of query.text.anyOf) {
    lines.push(`Message contains any of ${group.map(quoted).join(', ')}`);
  }
  for (const term of query.text.none) {
    lines.push(`Message does not contain ${quoted(term)}`);
  }
  for (const clause of query.fields) lines.push(describeField(clause));
  const { expression } = query;
  if (expression) {
    for (const node of expression.kind === 'and' ? expression.nodes : [expression]) {
      lines.push(`Matches ${describeLogQuery({ text: { all: [], anyOf: [], none: [] }, fields: [], expression: node })}`);
    }
  }
  return lines;
}

/** True when some level of parentheses has both an OR and an AND (written or implied). */
function mixesAndOr(input: string, tokens: QueryToken[]): boolean {
  const levels = [{ operands: 0, ors: 0 }];
  let mixed = false;
  const close = (): void => {
    const level = levels.pop()!;
    if (level.ors > 0 && level.operands - level.ors > 1) mixed = true;
  };
  for (const token of tokens) {
    const level = levels[levels.length - 1];
    if (token.kind === 'negation') continue;
    if (token.kind === 'operator') {
      if (input.slice(token.start, token.end) === 'OR') level.ors++;
    } else if (token.kind !== 'paren') {
      level.operands++;
    } else if (input[token.start] === '(') {
      level.operands++;
      levels.push({ operands: 0, ors: 0 });
    } else if (levels.length > 1) {
      close();
    }
  }
  while (levels.length > 0) close();
  return mixed;
}

/** The query written with its implied parentheses, when it mixes AND and OR without them; else null. */
export function queryReading(input: string, tokens: QueryToken[], query: LogSearchQuery): string | null {
  return mixesAndOr(input, tokens) ? describeLogQuery(query) : null;
}
