import type { ExceptionCondition } from '@logtide/shared';

const VERBS: Record<ExceptionCondition['operator'], string> = {
  equals: 'equals',
  contains: 'contains',
  in: 'in',
  cidr: 'is in range',
};

/** One condition of an exception, in words. */
export function describeCondition(c: ExceptionCondition): string {
  return `${c.field} ${VERBS[c.operator] ?? c.operator} ${c.values.join(', ')}`;
}
