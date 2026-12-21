import { describe, it, expect } from 'vitest';
import { spanAlertConfigSchema } from '../../../modules/alerts/span-config.js';

function valid(overrides: Record<string, unknown> = {}) {
  return {
    measure: 'p95Ms',
    filters: {},
    groupBy: [],
    condition: 'above',
    threshold: 500,
    window: '5m',
    forEvaluations: 2,
    severity: 'high',
    minSpans: 10,
    ...overrides,
  };
}

function reject(overrides: Record<string, unknown>) {
  const result = spanAlertConfigSchema.safeParse(valid(overrides));
  expect(result.success).toBe(false);
  return result.success ? null : result.error;
}

describe('spanAlertConfigSchema', () => {
  it('accepts a full config and applies defaults', () => {
    const full = valid({
      filters: {
        service: ['api'],
        operation: 'GET /users',
        kind: ['SERVER'],
        status: ['ERROR'],
        attr: 'http.status_code:500',
        minDurationMs: 100,
        maxDurationMs: 5000,
      },
      groupBy: ['service', 'attr:http.route'],
    });
    expect(spanAlertConfigSchema.parse(full)).toEqual(full);

    const minimal = spanAlertConfigSchema.parse({
      measure: 'count',
      condition: 'below',
      threshold: 0,
      window: '1m',
      forEvaluations: 1,
    });
    expect(minimal.filters).toEqual({});
    expect(minimal.groupBy).toEqual([]);
    expect(minimal.severity).toBe('high');
    expect(minimal.minSpans).toBe(10);
  });

  it('rejects an unknown measure, window, condition and extra keys', () => {
    reject({ measure: 'p90Ms' });
    reject({ window: '2m' });
    reject({ condition: 'equal' });
    reject({ level: ['error'] });
    reject({ filters: { level: 'error' } });
  });

  it('rejects group-by values evaluation could not run', () => {
    reject({ groupBy: ['service', 'operation', 'kind'] });
    reject({ groupBy: ['attr:'] });
    reject({ groupBy: ['attr:' + 'k'.repeat(201)] });
    reject({ groupBy: ['host'] });
  });

  it('rejects a bad or reserved attribute filter and reports the position', () => {
    const grammar = reject({ filters: { attr: 'http.status_code:' } });
    expect(JSON.stringify(grammar?.issues)).toContain('position');
    reject({ filters: { attr: 'service:api' } });
    reject({ filters: { attr: 'free text' } });
  });

  it('rejects min duration above max duration and negative durations', () => {
    reject({ filters: { minDurationMs: 200, maxDurationMs: 100 } });
    reject({ filters: { minDurationMs: -1 } });
    expect(spanAlertConfigSchema.safeParse(valid({ filters: { minDurationMs: 100, maxDurationMs: 100 } })).success).toBe(
      true
    );
  });

  it('rejects oversized filter lists and values', () => {
    reject({ filters: { service: Array.from({ length: 101 }, (_, i) => `s${i}`) } });
    reject({ filters: { service: [''] } });
    reject({ filters: { operation: 'x'.repeat(501) } });
    reject({ filters: { kind: ['SERVER', 'WEIRD'] } });
    reject({ filters: { status: ['FAILED'] } });
  });

  it('checks the threshold range per measure', () => {
    reject({ measure: 'errorRate', threshold: 101 });
    reject({ measure: 'errorRate', threshold: -1 });
    for (const threshold of [0, 100]) {
      expect(spanAlertConfigSchema.safeParse(valid({ measure: 'errorRate', threshold })).success).toBe(true);
    }
    for (const measure of ['count', 'throughput', 'avgMs', 'p50Ms', 'p95Ms', 'p99Ms']) {
      reject({ measure, threshold: -1 });
      expect(spanAlertConfigSchema.safeParse(valid({ measure, threshold: 100000 })).success).toBe(true);
    }
    reject({ threshold: Number.NaN });
    reject({ threshold: Infinity });
  });

  it('bounds forEvaluations and minSpans', () => {
    reject({ forEvaluations: 0 });
    reject({ forEvaluations: 11 });
    reject({ forEvaluations: 1.5 });
    reject({ minSpans: 0 });
    reject({ minSpans: 100001 });
    expect(spanAlertConfigSchema.safeParse(valid({ minSpans: 100000 })).success).toBe(true);
    expect(spanAlertConfigSchema.safeParse(valid({ minSpans: 1 })).success).toBe(true);
  });
});

describe('spanAlertConfigSchema comparisons', () => {
  it('accepts comparisons and a duration with a unit', () => {
    const attr = 'duration:>500ms http.response.status_code:>=500 http.response.status_code:<600';
    expect(spanAlertConfigSchema.safeParse(valid({ filters: { attr } })).success).toBe(true);
  });

  it('rejects spans, other units and negated comparisons with a position', () => {
    for (const attr of ['spans:>3', 'http.status:>5ms', '-duration:>5', 'duration:>x']) {
      const error = reject({ filters: { attr } });
      expect(JSON.stringify(error?.issues)).toContain('position');
    }
  });

  it('builds the span query with the duration comparisons', async () => {
    const { spanAlertQuery } = await import('../../../modules/alerts/span-evaluator.js');
    const config = spanAlertConfigSchema.parse(valid({ filters: { attr: 'duration:>=1.5s k:>2' } }));
    const q = spanAlertQuery('p1', config as never);
    expect(q.durationComparisons).toEqual([{ op: 'gte', value: 1500 }]);
    expect(q.attributeFilters).toMatchObject([{ key: 'k', op: 'gt', value: '2' }]);
  });
});
