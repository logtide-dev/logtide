import { describe, it, expect } from 'vitest';
import { parseLogQuery } from '@logtide/shared';
import { addCondition, changeText, countText, summaryText } from './patterns-model';

describe('addCondition', () => {
  const clause = 'service:api ~("^job .* done$")';

  it.each([
    ['', clause],
    ['level:error', `level:error ${clause}`],
    ['a OR b c', `(a OR b c) ${clause}`],
    ['(level:error) OR (service:db)', `((level:error) OR (service:db)) ${clause}`],
  ])('adds to "%s" a condition on the whole query', (q, expected) => {
    expect(addCondition(q, clause)).toBe(expected);
    expect(parseLogQuery(expected).ok).toBe(true);
  });

  it.each(['service:api', 'service:api level:error', 'service:(api OR worker)', 'service:ap*', '-service:db'])(
    'adds to "%s", which already filters by service',
    (q) => {
      for (const add of [clause, `-(${clause})`]) {
        const next = addCondition(q, add);
        expect(next).not.toBeNull();
        expect(next!.endsWith(add)).toBe(true);
        expect(parseLogQuery(next!).ok).toBe(true);
      }
    },
  );

  it('gives null when the result would not parse', () => {
    const five = Array.from({ length: 5 }, (_, i) => `~("x${i}")`).join(' ');
    expect(addCondition(five, clause)).toBeNull();
    expect(addCondition('(level:error', clause)).toBeNull();
  });
});

describe('texts', () => {
  it('marks estimates with a tilde', () => {
    expect(countText(1234, true)).toBe('1,234');
    expect(countText(456_000, false)).toBe('~456K');
    expect(countText(2100, false)).toBe('~2.1K');
    expect(countText(108_345_000, false)).toBe('~108M');
  });

  it('writes the change, and nothing when there is no basis', () => {
    expect(changeText({ kind: 'new', ratio: null })).toBe('New');
    expect(changeText({ kind: 'gone', ratio: null })).toBe('Gone');
    expect(changeText({ kind: 'up', ratio: 4.4 })).toBe('+340%');
    expect(changeText({ kind: 'down', ratio: 0.3 })).toBe('-70%');
    expect(changeText({ kind: 'steady', ratio: 0.88 })).toBe('-12%');
    expect(changeText({ kind: 'steady', ratio: 1 })).toBe('0%');
    expect(changeText(undefined)).toBeNull();
  });

  it('says what was read', () => {
    expect(summaryText({ sampled: 1234, total: 1234, exact: true, totalEstimated: false })).toBe('1,234 logs, all read');
    expect(summaryText({ sampled: 1, total: 1, exact: true, totalEstimated: false })).toBe('1 log, all read');
    expect(summaryText({ sampled: 20_000, total: 1_200_000, exact: false, totalEstimated: false })).toBe(
      '20,000 of 1.2M logs sampled',
    );
    expect(summaryText({ sampled: 20_000, total: 1_200_000, exact: false, totalEstimated: true })).toBe(
      '20,000 of ~1.2M logs sampled',
    );
  });
});
