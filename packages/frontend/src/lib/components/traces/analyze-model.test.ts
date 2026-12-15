import { describe, it, expect } from 'vitest';
import {
  MEASURES,
  parseGroupBy,
  groupByParam,
  groupLabel,
  measureValue,
  formatMeasure,
} from './analyze-model';

describe('analyze model', () => {
  it('lists the six measures with their order key', () => {
    expect(MEASURES.map((m) => [m.id, m.orderBy])).toEqual([
      ['count', 'count'],
      ['errorRate', 'errorRate'],
      ['avg', 'avgMs'],
      ['p50', 'p50Ms'],
      ['p95', 'p95Ms'],
      ['p99', 'p99Ms'],
    ]);
    expect(MEASURES.every((m) => m.label.length > 0)).toBe(true);
  });

  it('parseGroupBy keeps at most two dimensions', () => {
    expect(parseGroupBy(['service', 'attr:http.route', 'kind'])).toEqual([
      { field: 'service' },
      { attribute: 'http.route' },
    ]);
  });

  it('parseGroupBy skips unknown, empty and over long keys and duplicates', () => {
    expect(parseGroupBy(['bogus', 'attr:', 'service', 'service', 'status'])).toEqual([
      { field: 'service' },
      { field: 'status' },
    ]);
    expect(parseGroupBy([`attr:${'k'.repeat(201)}`])).toEqual([]);
    expect(parseGroupBy([`attr:${'k'.repeat(200)}`])).toHaveLength(1);
  });

  it('keeps a key with a comma and a colon', () => {
    expect(parseGroupBy(['attr:a,b:c'])).toEqual([{ attribute: 'a,b:c' }]);
  });

  it('groupByParam encodes back', () => {
    expect(groupByParam({ field: 'kind' })).toBe('kind');
    expect(groupByParam({ attribute: 'resource.deployment.environment' })).toBe(
      'attr:resource.deployment.environment'
    );
  });

  it('groupLabel names fields and keeps attribute keys as typed', () => {
    expect(groupLabel({ field: 'service' })).toBe('Service');
    expect(groupLabel({ field: 'operation' })).toBe('Operation');
    expect(groupLabel({ attribute: 'http.route' })).toBe('http.route');
  });

  it('measureValue reads the matching field', () => {
    const item = { count: 10, errorRate: 0.1, avgMs: 2, p50Ms: 3, p95Ms: 4, p99Ms: 5 };
    expect(MEASURES.map((m) => measureValue(item, m.id))).toEqual([10, 0.1, 2, 3, 4, 5]);
  });

  it('formatMeasure formats counts, rates and durations', () => {
    expect(formatMeasure(1240, 'count')).toBe('1,240');
    expect(formatMeasure(0.0714, 'errorRate')).toBe('7.1%');
    expect(formatMeasure(1500, 'p95')).toBe('1.5s');
    expect(formatMeasure(12.4, 'avg')).toBe('12ms');
  });

  it('a low but non-zero value never renders as zero', () => {
    expect(formatMeasure(0.00001, 'errorRate')).toBe('<0.1%');
    expect(formatMeasure(0, 'errorRate')).toBe('0%');
    expect(formatMeasure(1, 'errorRate')).toBe('100%');
    expect(formatMeasure(0.99999, 'errorRate')).toBe('99.9%');
    expect(formatMeasure(0.2, 'p50')).toBe('<1ms');
  });
});
