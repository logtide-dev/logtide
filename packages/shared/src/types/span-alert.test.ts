import { describe, it, expect } from 'vitest';
import {
  SPAN_ALERT_MEASURES,
  SPAN_ALERT_MEASURE_LABELS,
  spanAlertAnalyzeQuery,
  spanAlertUnit,
  type SpanAlertConfig,
} from './span-alert.js';
import { alertResolvedDataSchema, alertTriggeredDataSchema } from '../schemas/webhook-events.js';

function config(overrides: Partial<SpanAlertConfig> = {}): SpanAlertConfig {
  return {
    measure: 'count',
    filters: {},
    groupBy: [],
    condition: 'above',
    threshold: 10,
    window: '5m',
    forEvaluations: 1,
    severity: 'high',
    minSpans: 10,
    ...overrides,
  };
}

const range = { from: new Date('2026-12-16T10:01:00.000Z'), to: new Date('2026-12-16T10:06:00.000Z') };

describe('spanAlertAnalyzeQuery', () => {
  it('carries comparison filters as the rule has them', () => {
    const attr = 'duration:>=1.5s http.response.status_code:>=500 http.response.status_code:<600';
    const params = new URLSearchParams(
      spanAlertAnalyzeQuery(config({ measure: 'count', filters: { attr }, groupBy: [] }), 'p1', range)
    );
    expect(params.get('attr')).toBe(attr);
  });

  it('SL01 writes the full query in order', () => {
    const query = spanAlertAnalyzeQuery(
      config({
        measure: 'p95Ms',
        filters: {
          service: ['api'],
          operation: 'GET /users',
          kind: ['SERVER'],
          status: ['ERROR'],
          attr: 'http.status_code:500',
          minDurationMs: 100,
        },
        groupBy: ['operation'],
      }),
      'p1',
      range
    );
    expect(query).toBe(
      'project=p1&from=2026-12-16T10%3A01%3A00.000Z&to=2026-12-16T10%3A06%3A00.000Z&service=api&operation=GET+%2Fusers&kind=SERVER&spanStatus=ERROR&attr=http.status_code%3A500&minDuration=100&gb=operation&measure=p95&viz=table'
    );
  });

  it('SL02 throughput writes measure=count and unset filters are omitted', () => {
    const query = spanAlertAnalyzeQuery(config({ measure: 'throughput' }), 'p1', range);
    expect(query).toBe(
      'project=p1&from=2026-12-16T10%3A01%3A00.000Z&to=2026-12-16T10%3A06%3A00.000Z&measure=count&viz=table'
    );
  });

  it('repeats multi value keys and maps the other measures', () => {
    const query = spanAlertAnalyzeQuery(
      config({
        measure: 'avgMs',
        filters: { service: ['a', 'b'], kind: ['SERVER', 'CLIENT'], status: ['OK', 'ERROR'], maxDurationMs: 0 },
        groupBy: ['service', 'attr:http.route'],
      }),
      'p1',
      range
    );
    const params = new URLSearchParams(query);
    expect(params.getAll('service')).toEqual(['a', 'b']);
    expect(params.getAll('kind')).toEqual(['SERVER', 'CLIENT']);
    expect(params.getAll('spanStatus')).toEqual(['OK', 'ERROR']);
    expect(params.getAll('gb')).toEqual(['service', 'attr:http.route']);
    expect(params.get('maxDuration')).toBe('0');
    expect(params.get('measure')).toBe('avg');
    const mapped = (m: SpanAlertConfig['measure']) =>
      new URLSearchParams(spanAlertAnalyzeQuery(config({ measure: m }), 'p', range)).get('measure');
    expect(mapped('errorRate')).toBe('errorRate');
    expect(mapped('p50Ms')).toBe('p50');
    expect(mapped('p99Ms')).toBe('p99');
    expect(mapped('count')).toBe('count');
  });
});

describe('spanAlertUnit and labels', () => {
  it('SL03 gives the unit per measure', () => {
    expect(spanAlertUnit('count')).toBe('spans');
    expect(spanAlertUnit('throughput')).toBe('spans/min');
    expect(spanAlertUnit('errorRate')).toBe('%');
    for (const m of ['avgMs', 'p50Ms', 'p95Ms', 'p99Ms'] as const) expect(spanAlertUnit(m)).toBe('ms');
  });

  it('has a label for every measure', () => {
    for (const m of SPAN_ALERT_MEASURES) expect(SPAN_ALERT_MEASURE_LABELS[m].length).toBeGreaterThan(0);
  });
});

describe('webhook schemas with span rules', () => {
  const metric = {
    query_id: 'p95Ms',
    source: 'p95 duration',
    condition: 'above',
    threshold: 500,
    value: 730.5,
    unit: 'ms',
    window: '5m',
    for_evaluations: 2,
    labels: { operation: 'GET /users' },
    group_key: 'operation=GET /users',
    span: {
      measure: 'p95Ms',
      stored: 120,
      estimated: false,
      groups_capped: false,
      window_from: '2026-12-16T10:01:00.000Z',
      window_to: '2026-12-16T10:06:00.000Z',
      analyze_query: 'project=p1',
    },
  };

  it('SL04 accepts alert_type span with a metric payload carrying span', () => {
    const parsed = alertTriggeredDataSchema.parse({
      alert_name: 'Slow users',
      log_count: 0,
      threshold: 500,
      time_window: 5,
      baseline_metadata: null,
      link: 'https://example.com',
      alert_type: 'span',
      metric,
    });
    expect(parsed.metric?.span?.stored).toBe(120);

    const resolved = alertResolvedDataSchema.parse({
      alert_rule_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      alert_name: 'Slow users',
      alert_type: 'span',
      title: 't',
      message: 'm',
      log_count: 0,
      threshold: 500,
      time_window: 5,
      firing_since: '2026-12-16T10:00:00.000Z',
      resolved_at: '2026-12-16T10:05:00.000Z',
      duration_seconds: 300,
      incident_id: null,
      link: 'l',
      metric,
    });
    expect(resolved.alert_type).toBe('span');
  });

  it('rejects a span context with an unknown measure', () => {
    expect(() =>
      alertTriggeredDataSchema.parse({
        alert_name: 'x',
        log_count: 0,
        threshold: 1,
        time_window: 5,
        baseline_metadata: null,
        link: 'l',
        metric: { ...metric, span: { ...metric.span, measure: 'p90Ms' } },
      })
    ).toThrow();
  });
});
