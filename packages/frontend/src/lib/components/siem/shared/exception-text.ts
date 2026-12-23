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

/** Fields that have a plain name. Any other is called by its own. */
const NAMES: Record<string, { one: string; many: string }> = {
  'entity.ip': { one: 'address', many: 'addresses' },
  'entity.user': { one: 'user', many: 'users' },
  'entity.host': { one: 'host', many: 'hosts' },
  hostname: { one: 'host', many: 'hosts' },
  service: { one: 'service', many: 'services' },
  message: { one: 'message', many: 'messages' },
  level: { one: 'level', many: 'levels' },
};

const either = (values: string[]) =>
  values.length < 2 ? (values[0] ?? '') : `${values.slice(0, -1).join(', ')} or ${values[values.length - 1]}`;

function plainCondition(c: ExceptionCondition): string {
  const known = NAMES[c.field];
  const one = known?.one ?? c.field;
  switch (c.operator) {
    case 'equals':
    case 'in':
      return known ? `${one} ${either(c.values)}` : `${one} is ${either(c.values)}`;
    case 'cidr':
      return known ? `${known.many} in ${either(c.values)}` : `${one} in ${either(c.values)}`;
    case 'contains':
      return `${one} with "${either(c.values)}"`;
    default:
      return describeCondition(c);
  }
}

/** "Ignores user backup and host db-01 in SSH: wrong password". The page adds until when. */
export function exceptionSentence(e: { conditions: ExceptionCondition[]; ruleTitle?: string }): string {
  return `Ignores ${e.conditions.map(plainCondition).join(' and ')}${e.ruleTitle ? ` in ${e.ruleTitle}` : ''}`;
}
