import { describe, it, expect } from 'vitest';
import type { SpanAlertConfig } from '@logtide/shared';
import type { OperationRow } from '$lib/api/traces';
import type { TraceUrlFilters } from '$lib/utils/trace-filters';
import {
  currentForSeed,
  formatSpanAlertValue,
  spanAlertFromOperation,
  spanAlertFromTrace,
  spanAlertFromTraceList,
  spanAlertFromView,
  suggestSpanThreshold,
  summarizeSpanRule,
  validateSpanAlert,
  type SpanAlertDraft,
} from './span-alert-model';

const EM = String.fromCharCode(0x2014);
const EN = String.fromCharCode(0x2013);

describe('spanAlertFromTraceList', () => {
  it('watches how slow the entry spans are', () => {
    const seed = spanAlertFromTraceList(filters({ services: ['api'], rootOperation: 'GET /a' }), 'p1');
    expect(seed.config).toEqual({ measure: 'p95Ms', groupBy: [], filters: { service: ['api'], operation: 'GET /a', kind: ['SERVER', 'CONSUMER'] } });
  });

  it('counts when the list is filtered by errors or by duration', () => {
    expect(spanAlertFromTraceList(filters({ status: 'errors' }), 'p1').config).toMatchObject({ measure: 'count', filters: { status: ['ERROR'] } });
    expect(spanAlertFromTraceList(filters({ minDuration: 500 }), 'p1').config).toMatchObject({ measure: 'count', filters: { minDurationMs: 500 } });
  });

  it('does not limit an attribute filter to the entry spans, and says what differs', () => {
    const seed = spanAlertFromTraceList(filters({ attr: 'db.system.name:redis' }), 'p1');
    expect(seed.config.filters).toEqual({ attr: 'db.system.name:redis' });
    expect(seed.notes.join(' ')).toContain('any of its spans');
  });
});

function filters(over: Partial<TraceUrlFilters> = {}): TraceUrlFilters {
  return {
    services: [],
    touches: [],
    sortBy: 'start_time',
    sortOrder: 'desc',
    page: 1,
    tab: 'analyze',
    pageSize: 50,
    groupBy: [],
    measure: 'count',
    viz: 'series',
    kinds: [],
    spansOpen: false,
    spanStatuses: [],
    ...over,
  };
}

function draft(over: Partial<SpanAlertDraft['config']> = {}, top: Partial<SpanAlertDraft> = {}): SpanAlertDraft {
  return {
    name: 'Slow checkout',
    projectId: 'p1',
    config: {
      measure: 'p95Ms',
      filters: {},
      groupBy: [],
      condition: 'above',
      threshold: 500,
      window: '5m',
      forEvaluations: 2,
      severity: 'high',
      minSpans: 10,
      ...over,
    },
    ...top,
  };
}

describe('suggestSpanThreshold (FM01)', () => {
  it('scales the current value and rounds to two significant digits', () => {
    expect(suggestSpanThreshold('p95Ms', 'above', 420)).toBe(630);
    expect(suggestSpanThreshold('errorRate', 'above', 2)).toBe(3);
    expect(suggestSpanThreshold('count', 'above', 1234)).toBe(1900);
    expect(suggestSpanThreshold('count', 'below', 1234)).toBe(620);
  });

  it('falls back to the defaults without a current value', () => {
    expect(suggestSpanThreshold('p95Ms', 'above', null)).toBe(500);
    expect(suggestSpanThreshold('p95Ms', 'above', 0)).toBe(500);
    expect(suggestSpanThreshold('count', 'above', null)).toBe(100);
    expect(suggestSpanThreshold('throughput', 'above', null)).toBe(10);
    expect(suggestSpanThreshold('errorRate', 'above', null)).toBe(5);
    expect(suggestSpanThreshold('avgMs', 'below', Number.NaN)).toBe(500);
  });

  it('keeps counts whole, at least 1, and an error rate within 100', () => {
    expect(suggestSpanThreshold('count', 'below', 1)).toBe(1);
    expect(suggestSpanThreshold('errorRate', 'above', 90)).toBe(100);
  });
});

describe('currentForSeed', () => {
  const group = { count: 2880, errorRate: 0.04, avgMs: 20, p50Ms: 30, p95Ms: 400, p99Ms: 900 };
  it('scales a count to the default 5 minute window and an error rate to percent', () => {
    // 2880 spans over 24 hours is 10 per 5 minutes
    expect(currentForSeed(group, 'count', 24 * 3600_000)).toBe(10);
    expect(currentForSeed(group, 'errorRate', 3600_000)).toBe(4);
    expect(currentForSeed(group, 'p95', 3600_000)).toBe(400);
  });
  it('is null without a group or a range', () => {
    expect(currentForSeed(null, 'p95', 1000)).toBeNull();
    expect(currentForSeed(group, 'count', 0)).toBeNull();
  });
});

describe('spanAlertFromView (FM02)', () => {
  it('carries every filter, the group-by and the measure', () => {
    const seed = spanAlertFromView({
      filters: filters({
        services: ['api'],
        spanStatuses: ['ERROR'],
        kinds: ['SERVER'],
        minDuration: 100,
        attr: 'http.route:/x',
      }),
      dims: [{ field: 'operation' }, { attribute: 'tenant' }],
      measure: 'p99',
      projectId: 'p1',
    });
    expect(seed.projectId).toBe('p1');
    expect(seed.config).toEqual({
      measure: 'p99Ms',
      filters: {
        service: ['api'],
        kind: ['SERVER'],
        status: ['ERROR'],
        attr: 'http.route:/x',
        minDurationMs: 100,
      },
      groupBy: ['operation', 'attr:tenant'],
    });
  });

  it('maps the coarse status filters and the operation like the Analyze queries do', () => {
    const errors = spanAlertFromView({ filters: filters({ status: 'errors', operation: 'GET /a', maxDuration: 900 }), dims: [], measure: 'count', projectId: 'p' });
    expect(errors.config.filters).toEqual({ status: ['ERROR'], operation: 'GET /a', maxDurationMs: 900 });
    const ok = spanAlertFromView({ filters: filters({ status: 'ok' }), dims: [], measure: 'avg', projectId: 'p' });
    expect(ok.config.filters).toEqual({ status: ['OK', 'UNSET'] });
    expect(ok.config.measure).toBe('avgMs');
    // an exact span status wins over the coarse one, as in the span queries
    const both = spanAlertFromView({ filters: filters({ status: 'ok', spanStatuses: ['ERROR'] }), dims: [], measure: 'errorRate', projectId: 'p' });
    expect(both.config.filters).toEqual({ status: ['ERROR'] });
    expect(both.config.measure).toBe('errorRate');
  });

  it('says that the rule watches a sliding window, not the selected range', () => {
    const seed = spanAlertFromView({ filters: filters(), dims: [], measure: 'p50', projectId: 'p' });
    expect(seed.config.measure).toBe('p50Ms');
    expect(seed.notes.join(' ')).toMatch(/selected time range/);
  });

  it('says it when a kind is not a span kind instead of dropping it silently', () => {
    const seed = spanAlertFromView({ filters: filters({ kinds: ['SERVER', 'WEIRD'] }), dims: [], measure: 'count', projectId: 'p' });
    expect(seed.config.filters?.kind).toEqual(['SERVER']);
    expect(seed.notes.join(' ')).toContain('WEIRD');
  });
});

describe('spanAlertFromOperation and spanAlertFromTrace (FM03)', () => {
  const row: OperationRow = {
    service: 'shop',
    operation: 'POST /api/checkout',
    count: 10,
    errorCount: 0,
    errorRate: 0,
    avgMs: 1,
    p50Ms: 1,
    p95Ms: 1,
    p99Ms: 1,
    throughputPerMin: 1,
  };

  it('watches the entry kinds of the Operations tab with p95', () => {
    const seed = spanAlertFromOperation(row, 'p1');
    expect(seed.projectId).toBe('p1');
    expect(seed.config).toEqual({
      measure: 'p95Ms',
      filters: { service: ['shop'], operation: 'POST /api/checkout', kind: ['SERVER', 'CONSUMER'] },
      groupBy: [],
    });
    expect(seed.notes.join(' ')).toMatch(/server and consumer/i);
  });

  it('uses the root service and operation of a trace', () => {
    const seed = spanAlertFromTrace({ root_service_name: 'shop', root_operation_name: 'GET /' }, 'p1');
    expect(seed.config.measure).toBe('p95Ms');
    expect(seed.config.filters).toEqual({ service: ['shop'], operation: 'GET /' });
    expect(seed.notes.join(' ')).toMatch(/not this single trace/);
  });

  it('says what a trace without a root service or operation cannot give', () => {
    const noOp = spanAlertFromTrace({ root_service_name: 'shop', root_operation_name: null }, 'p1');
    expect(noOp.config.filters).toEqual({ service: ['shop'] });
    expect(noOp.notes.join(' ')).toMatch(/no root operation/);
    const none = spanAlertFromTrace({ root_service_name: null, root_operation_name: null }, 'p1');
    expect(none.config.filters).toEqual({});
    expect(none.notes.join(' ')).toMatch(/every span of the project/);
  });
});

describe('validateSpanAlert (FM04)', () => {
  it('accepts a valid draft', () => {
    expect(validateSpanAlert(draft())).toEqual({ ok: true });
  });

  it('rejects each invalid input with the field and a reason', () => {
    const cases: Array<[SpanAlertDraft, string]> = [
      [draft({}, { name: '   ' }), 'name'],
      [draft({}, { projectId: null }), 'projectId'],
      [draft({ threshold: null }), 'threshold'],
      [draft({ threshold: Number.NaN }), 'threshold'],
      [draft({ threshold: -1 }), 'threshold'],
      [draft({ measure: 'errorRate', threshold: 101 }), 'threshold'],
      [draft({ minSpans: 0 }), 'minSpans'],
      [draft({ minSpans: 100001 }), 'minSpans'],
      [draft({ forEvaluations: 11 }), 'forEvaluations'],
      [draft({ filters: { attr: 'http.route:' } }), 'attr'],
      [draft({ filters: { attr: 'free text' } }), 'attr'],
      [draft({ filters: { minDurationMs: 500, maxDurationMs: 100 } }), 'duration'],
      [draft({ filters: { minDurationMs: -5 } }), 'duration'],
      [draft({ groupBy: ['service', 'operation', 'kind'] }), 'groupBy'],
      [draft({ groupBy: ['attr:'] }), 'groupBy'],
      [draft({ filters: { service: Array.from({ length: 101 }, (_, i) => `s${i}`) } }), 'service'],
    ];
    for (const [d, field] of cases) {
      const r = validateSpanAlert(d);
      expect(r.ok, field).toBe(false);
      if (!r.ok) {
        expect(r.field).toBe(field);
        expect(r.message.length).toBeGreaterThan(0);
      }
    }
  });

  it('does not check minSpans for count and throughput, which do not use it', () => {
    expect(validateSpanAlert(draft({ measure: 'count', minSpans: 0 })).ok).toBe(true);
    expect(validateSpanAlert(draft({ measure: 'throughput', minSpans: 0 })).ok).toBe(true);
  });

  it('accepts a zero threshold for a below rule', () => {
    expect(validateSpanAlert(draft({ measure: 'count', condition: 'below', threshold: 0 })).ok).toBe(true);
  });
});

describe('summarizeSpanRule (FM05)', () => {
  const base: SpanAlertConfig = {
    measure: 'p95Ms',
    filters: {},
    groupBy: ['service'],
    condition: 'above',
    threshold: 500,
    window: '5m',
    forEvaluations: 2,
    severity: 'high',
    minSpans: 10,
  };

  it('reads as a sentence', () => {
    expect(summarizeSpanRule(base)).toBe('p95 duration above 500 ms for 5 minutes, grouped by service');
    expect(
      summarizeSpanRule({ ...base, measure: 'errorRate', threshold: 5, condition: 'above', window: '1h', groupBy: ['operation', 'attr:tenant'] })
    ).toBe('error rate above 5% for 1 hour, grouped by operation and tenant');
    expect(summarizeSpanRule({ ...base, measure: 'count', condition: 'below', threshold: 1200, window: '1m', groupBy: [] })).toBe(
      'span count below 1,200 spans for 1 minute'
    );
  });
});

describe('formatSpanAlertValue', () => {
  it('never shows a small non-zero value as 0 and uses en-US numbers', () => {
    expect(formatSpanAlertValue(0.02, 'errorRate')).toBe('<0.1%');
    expect(formatSpanAlertValue(0, 'errorRate')).toBe('0%');
    expect(formatSpanAlertValue(12.34, 'errorRate')).toBe('12.3%');
    expect(formatSpanAlertValue(0.02, 'throughput')).toBe('<0.1 spans/min');
    expect(formatSpanAlertValue(1234, 'count')).toBe('1,234 spans');
    expect(formatSpanAlertValue(0.4, 'p95Ms')).toBe('<1 ms');
    expect(formatSpanAlertValue(2500, 'avgMs')).toBe('2,500 ms');
  });
});

it('the model has no dash characters', async () => {
  const src = (await import('./span-alert-model.ts?raw')).default as string;
  expect(src.includes(EM) || src.includes(EN)).toBe(false);
});

describe('spanAlertFromTraceList comparisons', () => {
  it('leaves out the trace duration and span count comparisons and says so', () => {
    const seed = spanAlertFromTraceList(filters({ attr: 'duration:>500ms spans:>3 http.status:>=500' }), 'p1');
    expect(seed.config.filters).toEqual({ attr: 'http.status:>=500' });
    expect(seed.config.measure).toBe('count');
    expect(seed.notes.join(' ')).toContain('duration and spans comparisons were left out');
  });

  it('keeps attribute comparisons and the entry span default when only trace ones are given', () => {
    const seed = spanAlertFromTraceList(filters({ attr: 'spans:>3' }), 'p1');
    expect(seed.config.filters).toEqual({ kind: ['SERVER', 'CONSUMER'] });
  });
});
