import { describe, it, expect } from 'vitest';
import type { ExceptionCondition } from '@logtide/shared';
import { exceptionSentence } from './exception-text';

const c = (field: string, operator: ExceptionCondition['operator'], ...values: string[]): ExceptionCondition => ({ field, operator, values });

describe('exceptionSentence', () => {
  it('says what is ignored and where', () => {
    expect(exceptionSentence({ conditions: [c('entity.user', 'equals', 'backup')], ruleTitle: 'SSH: wrong password' })).toBe(
      'Ignores user backup in SSH: wrong password',
    );
  });

  it('joins values with or, conditions with and', () => {
    expect(exceptionSentence({ conditions: [c('entity.host', 'in', 'a', 'b', 'c'), c('entity.ip', 'cidr', '10.0.0.0/8')] })).toBe(
      'Ignores host a, b or c and addresses in 10.0.0.0/8',
    );
  });

  it('keeps the name of a field it does not know', () => {
    expect(exceptionSentence({ conditions: [c('c-uri', 'equals', '/health'), c('message', 'contains', 'probe')] })).toBe(
      'Ignores c-uri is /health and message with "probe"',
    );
  });
});
