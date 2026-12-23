import { describe, it, expect } from 'vitest';
import type { Severity } from '@logtide/shared';
import { opensIncident } from '../../../../modules/siem/grouping/thresholds.js';

const at = (minute: number, severity: Severity, ruleId = 'r1', placed = false) => ({
  time: new Date(Date.UTC(2026, 11, 22, 10, minute)),
  severity,
  ruleId,
  placed,
});
const many = (n: number, severity: Severity, every = 1) => Array.from({ length: n }, (_, i) => at(i * every, severity));

describe('opensIncident', () => {
  it.each<[string, ReturnType<typeof at>[], boolean]>([
    ['one critical', [at(0, 'critical')], true],
    ['one high', [at(0, 'high')], false],
    ['two high of one rule', many(2, 'high'), false],
    ['three high', many(3, 'high'), true],
    ['three high over more than an hour', many(3, 'high', 31), false],
    ['two high rules', [at(0, 'high'), at(1, 'high', 'r2')], true],
    ['a high and a medium rule', [at(0, 'high'), at(1, 'medium', 'r2')], false],
    ['four medium', many(4, 'medium'), false],
    ['five medium', many(5, 'medium'), true],
    ['five medium over more than an hour', many(5, 'medium', 16), false],
    ['two high and three medium', [...many(2, 'high'), ...many(3, 'medium')], true],
    ['any number of low', [...many(50, 'low'), ...many(50, 'informational')], false],
    ['an attack across two clock hours', [at(50, 'high'), at(59, 'high'), at(70, 'high')], true],
    ['three high, then a quiet day', [...many(3, 'high'), at(60 * 24, 'low')], true],
    ['only what already sits in a campaign', [at(0, 'critical', 'r1', true), ...many(1, 'medium')], false],
    ['another high rule besides the campaign', [at(0, 'high', 'r1', true), at(1, 'high', 'r2')], true],
  ])('%s', (_name, detections, expected) => expect(opensIncident(detections)).toBe(expected));
});

describe('file integrity detections', () => {
  const at = (n: number, extra: object = {}) =>
    Array.from({ length: n }, (_, i) => ({
      time: new Date(2026, 0, 1, 10, i),
      severity: 'medium' as const,
      ruleId: 'fim',
      placed: false,
      passive: true,
      ...extra,
    }));

  it('open nothing alone, however many', () => {
    expect(opensIncident(at(50))).toBe(false);
  });

  it('count with a detection of another kind', () => {
    expect(opensIncident([...at(4), ...at(1, { passive: false, ruleId: 'other' })])).toBe(true);
  });
});

