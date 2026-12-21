import { describe, it, expect } from 'vitest';
import { legacySearchToTextQuery, isEmptyTextQuery } from './text-query.js';
import {
  normalizeLogFilter,
  normalizeHistogramParams,
  normalizeFacetsParams,
  normalizeDiscoverParams,
  normalizeOperationStatsParams,
  normalizeSpanQueryParams,
  normalizeSpanTimeseriesParams,
  normalizeTraceQueryParams,
  normalizeTraceFacetParams,
  normalizeTraceVolumeParams,
  normalizeTraceStatsParams,
  traceFacetScopes,
  normalizeListSessionsParams,
  normalizeSpanFilterParams,
  normalizeSpanAggregateParams,
  normalizeSpanConversationsParams,
  normalizeSpanConversationTurnsParams,
  normalizeSpanHeatmapParams,
  normalizeSpanDurationRankParams,
  normalizeProjectScope,
  normalizeSpanAttributeKeysParams,
  normalizeSpanRecord,
} from './normalize.js';
import { SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS, SPAN_ANALYTICS_MAX_BUCKETS, SPAN_ANALYTICS_MAX_RANGE_MS } from './constants.js';
import { encodeSessionCursor } from './aggregation-helpers.js';
import type { SpanRecord, TextQuery } from './types.js';

const base = { projectId: 'p', from: new Date(0), to: new Date(3_600_000) };
const w = (value: string) => ({ kind: 'word' as const, value });
const ph = (value: string) => ({ kind: 'phrase' as const, value });

describe('legacySearchToTextQuery', () => {
  it.each([
    ['Connection Refused', undefined, { all: [{ kind: 'word', value: 'connection' }, { kind: 'word', value: 'refused' }], anyOf: [], none: [] }],
    ['/var/lib', 'fulltext', { all: [{ kind: 'word', value: 'var' }, { kind: 'word', value: 'lib' }], anyOf: [], none: [] }],
    ['::', 'fulltext', { all: [{ kind: 'phrase', value: '::' }], anyOf: [], none: [] }],
    ['  conn ref ', 'substring', { all: [{ kind: 'phrase', value: '  conn ref ' }], anyOf: [], none: [] }],
    ['   ', undefined, undefined],
  ])('legacySearchToTextQuery(%j, %j)', (s, mode, expected) => expect(legacySearchToTextQuery(s, mode as any)).toEqual(expected));

  it.each([
    [undefined, undefined, undefined],
    ['', 'substring', undefined],
    ['  ', 'substring', undefined],
    ['  :: ', 'fulltext', { all: [ph('::')], anyOf: [], none: [] }],
    ['service:api OR "x"', undefined, { all: [w('service'), w('api'), w('or'), w('x')], anyOf: [], none: [] }],
    ['ÉCHOUÉ 東京', 'fulltext', { all: [w('échoué'), w('東京')], anyOf: [], none: [] }],
  ])('edge: legacySearchToTextQuery(%j, %j) never parses the grammar', (s, mode, expected) =>
    expect(legacySearchToTextQuery(s as any, mode as any)).toEqual(expected));

  it('isEmptyTextQuery', () => {
    expect(isEmptyTextQuery({ all: [], anyOf: [], none: [] })).toBe(true);
    expect(isEmptyTextQuery({ all: [], anyOf: [], none: [w('x')] })).toBe(false);
    expect(isEmptyTextQuery({ all: [], anyOf: [[w('a'), w('b')]], none: [] })).toBe(false);
  });
});

describe('normalizeSpanAggregateParams: order direction, minStored and onlyGroups', () => {
  const groupBy = [{ field: 'service' as const }, { attribute: 'region' }];
  const run = (extra: Record<string, unknown>) => normalizeSpanAggregateParams({ ...base, groupBy, ...extra } as never);

  it('keeps what is set, copies the groups, adds nothing otherwise', () => {
    const onlyGroups = [['api', null], ['web', 'eu']];
    const out = run({ orderDirection: 'asc', minStored: 10, onlyGroups });
    expect(out).toMatchObject({ orderDirection: 'asc', minStored: 10, onlyGroups });
    expect(out.onlyGroups).not.toBe(onlyGroups);
    expect(out.onlyGroups![0]).not.toBe(onlyGroups[0]);
    const plain = run({});
    expect(plain.orderDirection).toBe('desc');
    expect(plain).not.toHaveProperty('minStored');
    expect(plain).not.toHaveProperty('onlyGroups');
  });

  it.each([
    ['minStored 0', { minStored: 0 }],
    ['minStored 1.5', { minStored: 1.5 }],
    ['minStored above 1,000,000', { minStored: 1_000_001 }],
    ['minStored as text', { minStored: '3' }],
    ['an unknown direction', { orderDirection: 'up' }],
    ['101 groups', { onlyGroups: Array.from({ length: 101 }, (_, i) => [`s${i}`, null]) }],
    ['no group', { onlyGroups: [] }],
    ['a group of the wrong length', { onlyGroups: [['api', null], ['web']] }],
    ['a group value that is no text', { onlyGroups: [['api', 5]] }],
    ['groups that are no list', { onlyGroups: 'api' }],
    ['onlyGroups without groupBy', { groupBy: undefined, onlyGroups: [[]] }],
  ])('refuses %s', (_label, extra) => {
    expect(() => run(extra)).toThrow(RangeError);
  });

  it('accepts the limits themselves', () => {
    expect(run({ minStored: 1_000_000 }).minStored).toBe(1_000_000);
    expect(run({ onlyGroups: Array.from({ length: 100 }, (_, i) => [`s${i}`, null]) }).onlyGroups).toHaveLength(100);
  });
});

describe('normalizeSpanRecord', () => {
  const span: SpanRecord = {
    time: new Date(0), spanId: 's', traceId: 't', projectId: 'p', serviceName: 'api', operationName: 'op',
    startTime: new Date(0), endTime: new Date(1), durationMs: 1,
  };

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, '4'])('refuses the sample weight %s', (sampleWeight) => {
    expect(() => normalizeSpanRecord({ ...span, sampleWeight: sampleWeight as number }))
      .toThrow(new RangeError(`sampleWeight must be a positive finite number (got ${String(sampleWeight)})`));
  });

  it.each([undefined, 1, 4, 2.5, 0.5])('keeps the sample weight %s', (sampleWeight) => {
    const input = { ...span, ...(sampleWeight !== undefined ? { sampleWeight } : {}) };
    expect(normalizeSpanRecord(input)).toEqual(input);
  });
});

describe('normalizeLogFilter', () => {
  it('normalizeLogFilter keeps search, adds textQuery, does not mutate', () => {
    const input = { ...base, search: 'timeout redis' }; const copy = structuredClone(input);
    const out = normalizeLogFilter(input);
    expect(input).toEqual(copy); expect(out.search).toBe('timeout redis'); expect(out.textQuery?.all).toHaveLength(2);
  });

  it('caller textQuery wins over search', () => {
    const tq = { all: [], anyOf: [[{ kind: 'word' as const, value: 'a' }]], none: [] };
    expect(normalizeLogFilter({ ...base, search: 'x', textQuery: tq }).textQuery).toEqual(tq);
  });

  it('drops empty textQuery and exclude, rejects empty terms', () => {
    const out = normalizeLogFilter({ ...base, textQuery: { all: [], anyOf: [], none: [] }, exclude: { level: [], service: [] } });
    expect(out.textQuery).toBeUndefined(); expect(out.exclude).toBeUndefined();
    expect(() => normalizeLogFilter({ ...base, textQuery: { all: [{ kind: 'word', value: '' }], anyOf: [], none: [] } })).toThrow(RangeError);
    expect(() => normalizeLogFilter({ ...base, textQuery: { all: [], anyOf: [[]], none: [] } })).toThrow(RangeError);
  });

  it('substring search becomes one phrase', () => {
    expect(normalizeLogFilter({ ...base, search: 'conn ref', searchMode: 'substring' }).textQuery).toEqual({ all: [ph('conn ref')], anyOf: [], none: [] });
  });

  it('adds no textQuery key without a search', () => {
    expect(normalizeLogFilter({ ...base })).not.toHaveProperty('textQuery');
    expect(normalizeLogFilter({ ...base, search: '   ' })).not.toHaveProperty('textQuery');
  });

  it('returns a new object and keeps the caller exclude untouched', () => {
    const exclude = { level: [] as never[], service: ['x'] };
    const input = { ...base, exclude };
    const out = normalizeLogFilter(input);
    expect(out).not.toBe(input);
    expect(out.exclude).toEqual({ service: ['x'] });
    expect(exclude).toEqual({ level: [], service: ['x'] });
    expect(input.exclude).toBe(exclude);
  });

  it.each<[string, TextQuery]>([
    ['empty phrase in none', { all: [], anyOf: [], none: [ph('')] }],
    ['empty term in a group', { all: [], anyOf: [[w('a'), ph('')]], none: [] }],
    ['word with spaces', { all: [w('a b')], anyOf: [], none: [] }],
    ['word with punctuation', { all: [w('10.0.0.1')], anyOf: [], none: [] }],
    ['unknown kind', { all: [{ kind: 'regex', value: 'x' } as any], anyOf: [], none: [] }],
    ['non string value', { all: [{ kind: 'phrase', value: 1 } as any], anyOf: [], none: [] }],
    ['missing arrays', { all: [w('a')] } as any],
  ])('rejects a textQuery with %s', (_label, textQuery) => {
    expect(() => normalizeLogFilter({ ...base, textQuery })).toThrow(RangeError);
  });

  it('accepts words in any script and phrases with anything', () => {
    const tq = { all: [w('ÉCHOUÉ'), w('user_id'), ph('10.0.0.1'), ph(' a ')], anyOf: [], none: [w('東京')] };
    expect(normalizeLogFilter({ ...base, textQuery: tq }).textQuery).toEqual(tq);
  });

  it('keeps matchNothing for the client to answer', () => {
    expect(normalizeLogFilter({ ...base, matchNothing: true }).matchNothing).toBe(true);
  });
});

describe('normalizeHistogramParams', () => {
  it('histogram limits', () => {
    for (const b of [0, -1, 1.5, Number.NaN]) expect(() => normalizeHistogramParams({ ...base, bucketSeconds: b })).toThrow(RangeError);
    expect(() => normalizeHistogramParams({ ...base, to: new Date(7_200_000), bucketSeconds: 1 })).toThrow(RangeError);
    expect(() => normalizeHistogramParams({ ...base, from: new Date(10), to: new Date(0), bucketSeconds: 60 })).toThrow(RangeError);
  });

  it('allows exactly 1,000 buckets', () => {
    expect(normalizeHistogramParams({ ...base, to: new Date(999_000), bucketSeconds: 1 }).bucketSeconds).toBe(1);
    expect(() => normalizeHistogramParams({ ...base, to: new Date(1_000_000), bucketSeconds: 1 })).toThrow('at most 1,000 buckets');
    expect(normalizeHistogramParams({ ...base, to: new Date(1_000_000), toExclusive: true, bucketSeconds: 1 }).bucketSeconds).toBe(1);
  });

  it('also normalizes the filter part', () => {
    expect(normalizeHistogramParams({ ...base, bucketSeconds: 60, search: 'a' }).textQuery).toEqual({ all: [w('a')], anyOf: [], none: [] });
  });

  it('rejects invalid dates', () => {
    expect(() => normalizeHistogramParams({ ...base, from: new Date(Number.NaN), bucketSeconds: 60 })).toThrow(RangeError);
  });
});

describe('normalizeFacetsParams', () => {
  it('facets defaults and validation', () => {
    expect(normalizeFacetsParams({ ...base, fields: [{ builtin: 'level' }] }).limit).toBe(10);
    expect(normalizeFacetsParams({ ...base, fields: [{ builtin: 'level' }], limit: 500 }).limit).toBe(50);
    for (const fields of [[], [{ metadata: 'bad key' }], [{ builtin: 'level' }, { builtin: 'level' }]])
      expect(() => normalizeFacetsParams({ ...base, fields: fields as any })).toThrow(RangeError);
  });

  it('clamps small limits and rejects non-numbers', () => {
    expect(normalizeFacetsParams({ ...base, fields: [{ builtin: 'service' }], limit: 0 }).limit).toBe(1);
    expect(normalizeFacetsParams({ ...base, fields: [{ builtin: 'service' }], limit: 7.9 }).limit).toBe(7);
    expect(() => normalizeFacetsParams({ ...base, fields: [{ builtin: 'service' }], limit: Number.NaN })).toThrow(RangeError);
  });

  it.each([
    ['too many fields', Array.from({ length: 21 }, (_, i) => ({ metadata: `k${i}` }))],
    ['unknown built-in', [{ builtin: 'message' }]],
    ['duplicate metadata key', [{ metadata: 'env' }, { metadata: 'env' }]],
    ['not a field', ['level']],
    ['dotted key with ..', [{ metadata: 'a..b' }]],
  ])('rejects %s', (_label, fields) => {
    expect(() => normalizeFacetsParams({ ...base, fields: fields as any })).toThrow(RangeError);
  });

  it('accepts 20 fields, dotted keys and a metadata key named like a built-in', () => {
    const fields = [{ builtin: 'level' as const }, { metadata: 'level' }, { metadata: 'user.id' },
      ...Array.from({ length: 17 }, (_, i) => ({ metadata: `k${i}` }))];
    expect(normalizeFacetsParams({ ...base, fields }).fields).toHaveLength(20);
  });

  it('rejects a reversed range', () => {
    expect(() => normalizeFacetsParams({ ...base, from: new Date(5), to: new Date(1), fields: [{ builtin: 'level' }] })).toThrow(RangeError);
  });
});

describe('discover, operation stats, spans, traces, sessions', () => {
  it('discover, operation stats, spans, traces, sessions', () => {
    expect(normalizeDiscoverParams({ ...base }).sampleSize).toBe(1000);
    expect(normalizeDiscoverParams({ ...base, sampleSize: 99999 }).sampleSize).toBe(5000);
    const ops = normalizeOperationStatsParams({ projectId: 'p', from: base.from, to: base.to });
    expect(ops.limit).toBe(100); expect(ops.kinds).toBeUndefined();
    expect(normalizeSpanQueryParams({ ...base, operation: 'GET /users', sortBy: 'duration' })).toMatchObject({ operationName: 'GET /users', sortBy: 'duration_ms' });
    expect(normalizeSpanQueryParams({ ...base, operation: 'GET /users' })).not.toHaveProperty('operation');
    expect(() => normalizeSpanQueryParams({ ...base, operation: 'a', operationName: 'b' })).toThrow(RangeError);
    expect(() => normalizeTraceQueryParams({ ...base, sortBy: 'duration_ms' as any })).toThrow(RangeError);
    const s = { projectId: 'p', from: base.from, to: base.to };
    expect(normalizeListSessionsParams({ ...s, limit: 999 }).limit).toBe(200);
    expect(() => normalizeListSessionsParams({ ...s, limit: 0 })).toThrow(RangeError);
    expect(() => normalizeListSessionsParams({ ...s, limit: 5, cursor: 'garbage' })).toThrow(RangeError);
  });

  it('discover clamps small sample sizes and checks the range', () => {
    expect(normalizeDiscoverParams({ ...base, sampleSize: 0 }).sampleSize).toBe(1);
    expect(() => normalizeDiscoverParams({ ...base, from: new Date(9), to: new Date(1) })).toThrow(RangeError);
  });

  it('operation stats limits and kinds', () => {
    const p = { projectId: 'p', from: base.from, to: base.to };
    expect(normalizeOperationStatsParams({ ...p, limit: 9999 }).limit).toBe(500);
    expect(normalizeOperationStatsParams({ ...p, limit: -1 }).limit).toBe(1);
    expect(normalizeOperationStatsParams({ ...p, kinds: ['CLIENT'] }).kinds).toEqual(['CLIENT']);
    expect(() => normalizeOperationStatsParams({ ...p, kinds: [] })).toThrow(RangeError);
    expect(() => normalizeOperationStatsParams({ ...p, kinds: ['BOGUS' as any] })).toThrow(RangeError);
    expect(() => normalizeOperationStatsParams({ ...p, from: new Date(9), to: new Date(1) })).toThrow(RangeError);
  });

  it('operation stats operationExact bounds', () => {
    const p = { projectId: 'p', from: base.from, to: base.to };
    expect(normalizeOperationStatsParams({ ...p, operationExact: 'GET /a' }).operationExact).toBe('GET /a');
    expect(normalizeOperationStatsParams({ ...p, operationExact: 'x'.repeat(500) }).operationExact).toHaveLength(500);
    expect(() => normalizeOperationStatsParams({ ...p, operationExact: 'x'.repeat(501) })).toThrow(RangeError);
    expect(() => normalizeOperationStatsParams({ ...p, operationExact: '' })).toThrow(RangeError);
  });

  it('span operation alias and sorts', () => {
    expect(normalizeSpanQueryParams({ ...base, operation: 'a', operationName: 'a' })).toEqual({ ...base, operationName: 'a' });
    expect(normalizeSpanQueryParams({ ...base, operation: 'a', operationName: ['a'] })).toEqual({ ...base, operationName: ['a'] });
    expect(() => normalizeSpanQueryParams({ ...base, operation: 'a', operationName: ['a', 'b'] })).toThrow(RangeError);
    expect(normalizeSpanQueryParams({ ...base, sortBy: 'duration_ms' }).sortBy).toBe('duration_ms');
    expect(normalizeSpanQueryParams({ ...base, sortBy: 'start_time' }).sortBy).toBe('start_time');
    expect(() => normalizeSpanQueryParams({ ...base, sortBy: 'startTime' as any })).toThrow(RangeError);
    expect(normalizeSpanQueryParams({ ...base })).toEqual(base);
  });

  it('span normalization does not mutate the caller params', () => {
    const input = { ...base, operation: 'GET /users', sortBy: 'duration' as const };
    const copy = structuredClone(input);
    normalizeSpanQueryParams(input);
    expect(input).toEqual(copy);
  });

  it('trace sorts', () => {
    expect(normalizeTraceQueryParams({ ...base, sortBy: 'duration', sortOrder: 'asc' })).toMatchObject({ sortBy: 'duration', sortOrder: 'asc' });
    expect(normalizeTraceQueryParams({ ...base })).toEqual(base);
    expect(() => normalizeTraceQueryParams({ ...base, sortOrder: 'up' as any })).toThrow(RangeError);
  });

  it('trace root filters', () => {
    expect(normalizeTraceQueryParams({ ...base, operationExact: 'GET /a' }).operationExact).toBe('GET /a');
    expect(normalizeTraceQueryParams({ ...base, operationExact: 'x'.repeat(500) }).operationExact).toHaveLength(500);
    expect(() => normalizeTraceQueryParams({ ...base, operationExact: 'x'.repeat(501) })).toThrow(RangeError);
    expect(() => normalizeTraceQueryParams({ ...base, operationExact: '' })).toThrow(RangeError);
    expect(() => normalizeTraceQueryParams({ ...base, operationExact: 7 as any })).toThrow(RangeError);
    expect(normalizeTraceQueryParams({ ...base, rootServiceName: '' })).toEqual(base);
    expect(normalizeTraceQueryParams({ ...base, rootServiceName: [] })).toEqual(base);
    expect(normalizeTraceQueryParams({ ...base, rootServiceName: 'a,b' }).rootServiceName).toBe('a,b');
    const list = ['web', 'worker'];
    const out = normalizeTraceQueryParams({ ...base, rootServiceName: list });
    expect(out.rootServiceName).toEqual(list);
    expect(out.rootServiceName).not.toBe(list);
    expect(() => normalizeTraceQueryParams({ ...base, rootServiceName: [1] as any })).toThrow(RangeError);
  });

  it('trace facets limit, range and root filters', () => {
    expect(normalizeTraceFacetParams({ ...base }).limit).toBe(20);
    expect(normalizeTraceFacetParams({ ...base, limit: 100_000 }).limit).toBe(100);
    expect(normalizeTraceFacetParams({ ...base, limit: 0 }).limit).toBe(1);
    expect(normalizeTraceFacetParams({ ...base, limit: 7.9 }).limit).toBe(7);
    expect(() => normalizeTraceFacetParams({ ...base, limit: Number.NaN })).toThrow(RangeError);
    expect(() => normalizeTraceFacetParams({ ...base, from: new Date(9), to: new Date(1) })).toThrow(RangeError);
    expect(() => normalizeTraceFacetParams({ ...base, operationExact: 'x'.repeat(501) })).toThrow(RangeError);
    expect(normalizeTraceFacetParams({ ...base, rootServiceName: '' })).not.toHaveProperty('rootServiceName');
    const input = { ...base, rootServiceName: ['a'], limit: 5 };
    const copy = structuredClone(input);
    normalizeTraceFacetParams(input);
    expect(input).toEqual(copy);
  });

  it('trace volume needs an integer bucketSeconds from 60 to 86,400', () => {
    expect(normalizeTraceVolumeParams({ ...base, bucketSeconds: 60 }).bucketSeconds).toBe(60);
    expect(normalizeTraceVolumeParams({ ...base, bucketSeconds: 86_400 }).bucketSeconds).toBe(86_400);
    for (const bucketSeconds of [59, 86_401, 90.5, Number.NaN, undefined as never]) {
      expect(() => normalizeTraceVolumeParams({ ...base, bucketSeconds }), String(bucketSeconds)).toThrow(RangeError);
    }
    expect(() => normalizeTraceVolumeParams({ ...base, bucketSeconds: 30 })).toThrow('bucketSeconds must be an integer from 60 to 86,400 (got 30)');
    expect(() => normalizeTraceVolumeParams({ ...base, bucketSeconds: undefined as never })).toThrow('(got undefined)');
  });

  it('trace volume checks the range and the root filters like the trace query', () => {
    expect(() => normalizeTraceVolumeParams({ ...base, from: new Date(9), to: new Date(1), bucketSeconds: 60 })).toThrow(RangeError);
    expect(() => normalizeTraceVolumeParams({ ...base, bucketSeconds: 60, operationExact: '' })).toThrow(RangeError);
    expect(normalizeTraceVolumeParams({ ...base, bucketSeconds: 60, rootServiceName: '' })).not.toHaveProperty('rootServiceName');
    const input = { ...base, bucketSeconds: 60, rootServiceName: ['a'] };
    const copy = structuredClone(input);
    expect(normalizeTraceVolumeParams(input).rootServiceName).not.toBe(input.rootServiceName);
    expect(input).toEqual(copy);
  });

  it('trace facet scopes drop only the facet\'s own filter', () => {
    const params = {
      ...base,
      limit: 5,
      error: true,
      serviceName: 'api',
      rootServiceName: ['api'],
      operationExact: 'GET /a',
      operation: 'db.query',
      minDurationMs: 10,
    };
    const scopes = traceFacetScopes(params);
    const { limit: _limit, ...all } = params;
    const { error: _e, ...status } = all;
    const { serviceName: _s, rootServiceName: _r, ...services } = all;
    const { operationExact: _o, ...operations } = all;
    expect(scopes).toEqual({ status, services, operations });
  });

  it('sessions limit, cursor and range', () => {
    const s = { projectId: 'p', from: base.from, to: base.to };
    expect(normalizeListSessionsParams({ ...s, limit: 50 }).limit).toBe(50);
    expect(() => normalizeListSessionsParams({ ...s, limit: 1.5 })).toThrow(RangeError);
    expect(() => normalizeListSessionsParams({ ...s, limit: Number.NaN })).toThrow(RangeError);
    const cursor = encodeSessionCursor(new Date(1000), 'abc', 'p');
    expect(normalizeListSessionsParams({ ...s, limit: 5, cursor }).cursor).toBe(cursor);
    expect(() => normalizeListSessionsParams({ ...s, from: new Date(9), to: new Date(1), limit: 5 })).toThrow(RangeError);
    // A cursor without its project (issued before sessions were grouped by project) is refused.
    const legacy = Buffer.from(JSON.stringify({ t: new Date(1000).toISOString(), s: 'abc' }), 'utf8').toString('base64url');
    expect(() => normalizeListSessionsParams({ ...s, limit: 5, cursor: legacy })).toThrow(RangeError);
  });

  it('sessions projects: a list is deduplicated, a list of one is the plain id, an empty one is refused', () => {
    const s = { from: base.from, to: base.to, limit: 5 };
    expect(normalizeListSessionsParams({ ...s, projectId: 'p' }).projectId).toBe('p');
    expect(normalizeListSessionsParams({ ...s, projectId: ['p'] }).projectId).toBe('p');
    expect(normalizeListSessionsParams({ ...s, projectId: ['p', 'q', 'p'] }).projectId).toEqual(['p', 'q']);
    expect(() => normalizeListSessionsParams({ ...s, projectId: [] })).toThrow(RangeError);
    expect(() => normalizeListSessionsParams({ ...s, projectId: ['p', ''] })).toThrow(RangeError);
    expect(() => normalizeListSessionsParams({ ...s, projectId: '' })).toThrow(RangeError);
  });
});

it('exports the legacy conversion from the package index', async () => {
  const r = await import('../index.js');
  expect(r.legacySearchToTextQuery('a b')).toEqual({ all: [w('a'), w('b')], anyOf: [], none: [] });
  expect(r.isEmptyTextQuery({ all: [], anyOf: [], none: [] })).toBe(true);
});

describe('normalizeSpanFilterParams', () => {
  const DAY = 86_400_000;
  const sf = { projectId: 'p', from: new Date(0), to: new Date(3_600_000) };

  it('keeps valid duration bounds, including equal ones and zero', () => {
    expect(normalizeSpanFilterParams({ ...sf, minDurationMs: 0, maxDurationMs: 0 })).toMatchObject({ minDurationMs: 0, maxDurationMs: 0 });
    expect(normalizeSpanFilterParams({ ...sf, minDurationMs: 12.5 })).toMatchObject({ minDurationMs: 12.5 });
  });

  it.each([
    ['minDurationMs', -1],
    ['minDurationMs', NaN],
    ['minDurationMs', Infinity],
    ['minDurationMs', '5'],
    ['maxDurationMs', -1],
    ['maxDurationMs', NaN],
    ['maxDurationMs', Infinity],
    ['maxDurationMs', '5'],
  ])('%s %j throws RangeError', (key, value) => {
    expect(() => normalizeSpanFilterParams({ ...sf, [key]: value } as never)).toThrow(RangeError);
  });

  it('min above max throws RangeError', () => {
    expect(() => normalizeSpanFilterParams({ ...sf, minDurationMs: 101, maxDurationMs: 100 })).toThrow(RangeError);
  });

  it('from after to throws RangeError', () => {
    expect(() => normalizeSpanFilterParams({ ...sf, from: new Date(2), to: new Date(1) })).toThrow(RangeError);
  });

  it('a range over 31 days throws RangeError naming the cap; exactly 31 days passes', () => {
    expect(() => normalizeSpanFilterParams({ ...sf, to: new Date(32 * DAY) })).toThrow(RangeError);
    expect(() => normalizeSpanFilterParams({ ...sf, to: new Date(32 * DAY) })).toThrow(/31 days/);
    expect(() => normalizeSpanFilterParams({ ...sf, to: new Date(SPAN_ANALYTICS_MAX_RANGE_MS) })).not.toThrow();
  });

  it('drops an empty serviceName list, an empty string and empty attribute filters', () => {
    const out = normalizeSpanFilterParams({ ...sf, serviceName: [], attributeFilters: [] });
    expect(out).not.toHaveProperty('serviceName');
    expect(out).not.toHaveProperty('attributeFilters');
    expect(normalizeSpanFilterParams({ ...sf, serviceName: '' })).not.toHaveProperty('serviceName');
    expect(normalizeSpanFilterParams({ ...sf, operationName: [] })).not.toHaveProperty('operationName');
  });

  it('copies lists and never mutates its input', () => {
    const input = { ...sf, serviceName: ['api'] };
    const out = normalizeSpanFilterParams(input);
    expect(out).not.toBe(input);
    expect(out.serviceName).toEqual(['api']);
    expect(out.serviceName).not.toBe(input.serviceName);
  });

  it('exports the limits', () => {
    expect(SPAN_ANALYTICS_MAX_RANGE_MS).toBe(31 * DAY);
    expect(SPAN_ANALYTICS_ATTRIBUTE_MAX_RANGE_MS).toBe(7 * DAY);
    expect(SPAN_ANALYTICS_MAX_BUCKETS).toBe(1000);
  });
});

describe('normalizeSpanAggregateParams', () => {
  const DAY = 86_400_000;
  const sa = { projectId: 'p', from: new Date(0), to: new Date(3_600_000) };

  it('defaults: no dimension, count, limit 20', () => {
    const out = normalizeSpanAggregateParams(sa);
    expect(out.groupBy).toEqual([]);
    expect(out.orderBy).toBe('count');
    expect(out.limit).toBe(20);
  });

  it('clamps the limit to 1..100', () => {
    expect(normalizeSpanAggregateParams({ ...sa, limit: 0 }).limit).toBe(1);
    expect(normalizeSpanAggregateParams({ ...sa, limit: 100_000 }).limit).toBe(100);
    expect(normalizeSpanAggregateParams({ ...sa, limit: 7.9 }).limit).toBe(7);
  });

  it('keeps one or two valid dimensions, copied', () => {
    const groupBy = [{ field: 'service' as const }, { attribute: 'http.route' }];
    const out = normalizeSpanAggregateParams({ ...sa, groupBy });
    expect(out.groupBy).toEqual(groupBy);
    expect(out.groupBy).not.toBe(groupBy);
  });

  it.each([
    ['three dimensions', { groupBy: [{ field: 'service' }, { field: 'kind' }, { field: 'status' }] }],
    ['an unknown field', { groupBy: [{ field: 'duration' }] }],
    ['an empty attribute key', { groupBy: [{ attribute: '' }] }],
    ['a key over 200 characters', { groupBy: [{ attribute: 'k'.repeat(201) }] }],
    ['duplicate fields', { groupBy: [{ field: 'service' }, { field: 'service' }] }],
    ['duplicate attributes', { groupBy: [{ attribute: 'a' }, { attribute: 'a' }] }],
    ['a dimension that is neither', { groupBy: [{}] }],
    ['an unknown orderBy', { orderBy: 'latency' }],
    ['a groupBy that is not a list', { groupBy: { field: 'service' } }],
  ])('%s throws RangeError', (_label, extra) => {
    expect(() => normalizeSpanAggregateParams({ ...sa, ...(extra as object) } as never)).toThrow(RangeError);
  });

  it('a 200 character key is fine', () => {
    expect(() => normalizeSpanAggregateParams({ ...sa, groupBy: [{ attribute: 'k'.repeat(200) }] })).not.toThrow();
  });

  it('an attribute dimension allows at most 7 days, a field dimension 31', () => {
    const eight = { ...sa, to: new Date(8 * DAY) };
    expect(() => normalizeSpanAggregateParams({ ...eight, groupBy: [{ attribute: 'http.route' }] })).toThrow(RangeError);
    expect(() => normalizeSpanAggregateParams({ ...eight, groupBy: [{ attribute: 'http.route' }] })).toThrow(/7 days/);
    expect(() => normalizeSpanAggregateParams({ ...eight, groupBy: [{ field: 'service' }] })).not.toThrow();
    expect(() => normalizeSpanAggregateParams({ ...sa, to: new Date(7 * DAY), groupBy: [{ attribute: 'a' }] })).not.toThrow();
  });

  it('applies the span filter rules', () => {
    expect(() => normalizeSpanAggregateParams({ ...sa, minDurationMs: -1 })).toThrow(RangeError);
    expect(() => normalizeSpanAggregateParams({ ...sa, to: new Date(32 * DAY) })).toThrow(/31 days/);
    expect(normalizeSpanAggregateParams({ ...sa, serviceName: [] })).not.toHaveProperty('serviceName');
  });

  it.each([59, 86_401, 90.5, 0, -60, NaN, '3600'])('bucketSeconds %j throws RangeError', (bucketSeconds) => {
    expect(() => normalizeSpanAggregateParams({ ...sa, bucketSeconds } as never)).toThrow(RangeError);
  });

  it('keeps a valid bucketSeconds, leaves it out when unset', () => {
    expect(normalizeSpanAggregateParams({ ...sa, bucketSeconds: 60 }).bucketSeconds).toBe(60);
    expect(normalizeSpanAggregateParams({ ...sa, bucketSeconds: 86_400 }).bucketSeconds).toBe(86_400);
    expect(normalizeSpanAggregateParams(sa)).not.toHaveProperty('bucketSeconds');
  });

  it('at most 1,000 buckets over the range', () => {
    const size = 60;
    // floor(to / size) - floor(from / size) + 1 buckets.
    const from = new Date(30_000);
    const exact = new Date(999 * size * 1000 + 59_999);
    expect(() => normalizeSpanAggregateParams({ ...sa, from, to: exact, bucketSeconds: size })).not.toThrow();
    const over = new Date(1000 * size * 1000);
    expect(() => normalizeSpanAggregateParams({ ...sa, from, to: over, bucketSeconds: size })).toThrow(RangeError);
    expect(() => normalizeSpanAggregateParams({ ...sa, from, to: over, bucketSeconds: size })).toThrow(/1,000/);
    expect(() => normalizeSpanAggregateParams({ ...sa, to: new Date(31 * DAY), bucketSeconds: 60 })).toThrow(RangeError);
    expect(() => normalizeSpanAggregateParams({ ...sa, to: new Date(31 * DAY), bucketSeconds: 3600 })).not.toThrow();
  });

  it('accepts every order key', () => {
    for (const orderBy of ['count', 'errorCount', 'errorRate', 'avgMs', 'p50Ms', 'p95Ms', 'p99Ms', 'sumMs'] as const) {
      expect(normalizeSpanAggregateParams({ ...sa, orderBy }).orderBy).toBe(orderBy);
    }
  });
});

describe('span analytics params are copied field by field', () => {
  const range = { projectId: 'p', from: new Date(0), to: new Date(3_600_000) };
  const filters = { ...range, serviceName: 's', operationName: 'o', kind: 'SERVER' as const, statusCode: 'ERROR' as const, minDurationMs: 1, maxDurationMs: 2 };
  // Span query fields the analytics methods do not document; engines would apply them silently.
  const stray = { traceId: 't', operation: 'x', fromExclusive: true, toExclusive: true, offset: 3, organizationId: 'org', sortBy: 'duration' };

  it('only the documented fields reach the engine', () => {
    expect(normalizeSpanFilterParams({ ...filters, ...stray } as never)).toEqual(filters);
    expect(normalizeSpanHeatmapParams({ ...filters, ...stray, bucketSeconds: 60 } as never)).toEqual({ ...filters, bucketSeconds: 60 });
    expect(normalizeSpanAggregateParams({ ...filters, ...stray } as never)).toEqual({ ...filters, groupBy: [], orderBy: 'count', orderDirection: 'desc', limit: 20 });
    const rank = { ...range, serviceName: 's', operationName: 'o', durationMs: 5 };
    expect(normalizeSpanDurationRankParams({ ...rank, ...stray, kind: 'SERVER' } as never)).toEqual(rank);
  });
});

describe('normalizeSpanHeatmapParams', () => {
  const DAY = 86_400_000;
  const sh = { projectId: 'p', from: new Date(0), to: new Date(3_600_000), bucketSeconds: 60 };

  it('keeps valid params and applies the span filter rules', () => {
    expect(normalizeSpanHeatmapParams(sh)).toMatchObject({ bucketSeconds: 60, projectId: 'p' });
    expect(normalizeSpanHeatmapParams({ ...sh, serviceName: [] })).not.toHaveProperty('serviceName');
    expect(() => normalizeSpanHeatmapParams({ ...sh, minDurationMs: -1 })).toThrow(RangeError);
    expect(() => normalizeSpanHeatmapParams({ ...sh, to: new Date(32 * DAY), bucketSeconds: 86_400 })).toThrow(/31 days/);
  });

  it.each([undefined, 59, 86_401, 90.5])('bucketSeconds %j throws RangeError', (bucketSeconds) => {
    expect(() => normalizeSpanHeatmapParams({ ...sh, bucketSeconds } as never)).toThrow(RangeError);
  });

  it('at most 1,000 buckets', () => {
    expect(() => normalizeSpanHeatmapParams({ ...sh, to: new Date(999 * 60_000), bucketSeconds: 60 })).not.toThrow();
    expect(() => normalizeSpanHeatmapParams({ ...sh, to: new Date(1000 * 60_000), bucketSeconds: 60 })).toThrow(/1,000/);
  });
});

describe('normalizeSpanDurationRankParams', () => {
  const DAY = 86_400_000;
  const sr = { projectId: 'p', serviceName: 's', operationName: 'o', from: new Date(0), to: new Date(3_600_000), durationMs: 20 };

  it('keeps valid params, a zero and a fractional duration included, without mutating them', () => {
    const copy = structuredClone(sr);
    expect(normalizeSpanDurationRankParams(sr)).toEqual(sr);
    expect(sr).toEqual(copy);
    expect(normalizeSpanDurationRankParams({ ...sr, durationMs: 0 }).durationMs).toBe(0);
    expect(normalizeSpanDurationRankParams({ ...sr, durationMs: 1.5 }).durationMs).toBe(1.5);
  });

  it('takes a project list: repeats dropped, a list of one id read as that id', () => {
    expect(normalizeSpanDurationRankParams({ ...sr, projectId: ['p', 'q', 'p'] }).projectId).toEqual(['p', 'q']);
    expect(normalizeSpanDurationRankParams({ ...sr, projectId: ['p'] })).toEqual(sr);
  });

  it.each([
    ['empty projectId', { projectId: '' }],
    ['an empty project list', { projectId: [] }],
    ['a project list with an empty id', { projectId: ['p', ''] }],
    ['empty serviceName', { serviceName: '' }],
    ['a serviceName list', { serviceName: ['s'] }],
    ['missing serviceName', { serviceName: undefined }],
    ['empty operationName', { operationName: '' }],
    ['durationMs -1', { durationMs: -1 }],
    ['durationMs NaN', { durationMs: Number.NaN }],
    ['durationMs Infinity', { durationMs: Number.POSITIVE_INFINITY }],
    ['a 32 day range', { to: new Date(32 * DAY) }],
    ['from after to', { from: new Date(2), to: new Date(1) }],
  ])('%s throws RangeError', (_name, extra) => {
    expect(() => normalizeSpanDurationRankParams({ ...sr, ...extra } as never)).toThrow(RangeError);
  });
});

describe('normalizeSpanAttributeKeysParams', () => {
  const DAY = 86_400_000;
  const sk = { projectId: 'p', from: new Date(0), to: new Date(3_600_000) };

  it('limit defaults to 200 and is clamped to 1..200', () => {
    expect(normalizeSpanAttributeKeysParams(sk)).toEqual({ ...sk, limit: 200 });
    for (const [given, used] of [[0, 1], [-5, 1], [7, 7], [1000, 200]]) {
      expect(normalizeSpanAttributeKeysParams({ ...sk, limit: given }).limit).toBe(used);
    }
    expect(() => normalizeSpanAttributeKeysParams({ ...sk, limit: Number.NaN })).toThrow(RangeError);
  });

  it('keeps the documented fields only, an empty serviceName means no filter', () => {
    const out = normalizeSpanAttributeKeysParams({ ...sk, serviceName: '', traceId: 't', minDurationMs: 5 } as never);
    expect(out).toEqual({ ...sk, limit: 200 });
    expect(normalizeSpanAttributeKeysParams({ ...sk, serviceName: 'api' }).serviceName).toBe('api');
  });

  it.each([
    ['no project', { projectId: [] }],
    ['a 32 day range', { to: new Date(32 * DAY) }],
    ['from after to', { from: new Date(2), to: new Date(1) }],
  ])('%s throws RangeError', (_name, extra) => {
    expect(() => normalizeSpanAttributeKeysParams({ ...sk, ...extra } as never)).toThrow(RangeError);
  });
});

describe('normalizeTraceStatsParams', () => {
  it('applies the root filter rules and drops sort and paging', () => {
    const out = normalizeTraceStatsParams({ ...base, rootServiceName: [], error: false, sortBy: 'duration', sortOrder: 'asc', limit: 5, offset: 2 } as never);
    expect(out).toEqual({ ...base, error: false });
  });

  it('rejects a reversed range and an empty operationExact, accepts a range above 31 days', () => {
    expect(() => normalizeTraceStatsParams({ ...base, from: new Date(2), to: new Date(1) })).toThrow(RangeError);
    expect(() => normalizeTraceStatsParams({ ...base, operationExact: '' })).toThrow(RangeError);
    expect(() => normalizeTraceStatsParams({ ...base, to: new Date(90 * 86_400_000) })).not.toThrow();
  });
});

describe('normalizeSpanQueryParams duration bounds', () => {
  it('validates the duration fields but does not apply the 31 day cap', () => {
    expect(() => normalizeSpanQueryParams({ ...base, minDurationMs: -1 })).toThrow(RangeError);
    expect(() => normalizeSpanQueryParams({ ...base, maxDurationMs: NaN })).toThrow(RangeError);
    expect(() => normalizeSpanQueryParams({ ...base, minDurationMs: 5, maxDurationMs: 4 })).toThrow(RangeError);
    expect(() => normalizeSpanQueryParams({ ...base, to: new Date(40 * 86_400_000), minDurationMs: 5 })).not.toThrow();
    expect(normalizeSpanQueryParams({ ...base, minDurationMs: 5, maxDurationMs: 5 })).toMatchObject({ minDurationMs: 5, maxDurationMs: 5 });
  });
});

describe('normalizeSpanTimeseriesParams', () => {
  const ts = { projectIds: ['p'], from: new Date(0), to: new Date(3_600_000) };

  it('keeps a calendar bucket and the legacy shape unchanged', () => {
    expect(normalizeSpanTimeseriesParams({ ...ts, bucket: 'hour', serviceName: 'api' })).toEqual({ ...ts, bucket: 'hour', serviceName: 'api' });
    expect(normalizeSpanTimeseriesParams({ ...ts, bucket: 'day' })).toEqual({ ...ts, bucket: 'day' });
  });

  it('bucketSeconds is an integer from 60 to 86,400 and overrides bucket', () => {
    expect(normalizeSpanTimeseriesParams({ ...ts, bucket: 'day', bucketSeconds: 60 })).toEqual({ ...ts, bucketSeconds: 60 });
    expect(normalizeSpanTimeseriesParams({ ...ts, bucketSeconds: 86_400 }).bucketSeconds).toBe(86_400);
    for (const bucketSeconds of [59, 86_401, 90.5, 0, -60, Number.NaN, '300' as never]) {
      expect(() => normalizeSpanTimeseriesParams({ ...ts, bucketSeconds }), String(bucketSeconds)).toThrow(RangeError);
    }
    expect(() => normalizeSpanTimeseriesParams({ ...ts, bucketSeconds: 30 })).toThrow('bucketSeconds must be an integer from 60 to 86,400 (got 30)');
  });

  it('needs bucket or bucketSeconds', () => {
    expect(() => normalizeSpanTimeseriesParams(ts)).toThrow(/bucket must be 'hour' or 'day'/);
    expect(() => normalizeSpanTimeseriesParams({ ...ts, bucket: 'week' as never })).toThrow(RangeError);
  });

  it('kinds is a non-empty list of known kinds; empty service and filters are dropped', () => {
    expect(normalizeSpanTimeseriesParams({ ...ts, bucket: 'hour', kinds: ['SERVER', 'CONSUMER'] }).kinds).toEqual(['SERVER', 'CONSUMER']);
    expect(() => normalizeSpanTimeseriesParams({ ...ts, bucket: 'hour', kinds: [] })).toThrow(RangeError);
    expect(() => normalizeSpanTimeseriesParams({ ...ts, bucket: 'hour', kinds: ['NOPE' as never] })).toThrow('Unknown span kind NOPE');
    const out = normalizeSpanTimeseriesParams({ ...ts, bucket: 'hour', serviceName: '', attributeFilters: [] });
    expect('serviceName' in out).toBe(false);
    expect('attributeFilters' in out).toBe(false);
    expect(normalizeSpanTimeseriesParams({ ...ts, bucket: 'hour', serviceName: ['a', 'b'] }).serviceName).toEqual(['a', 'b']);
  });

  it('groupByService is a boolean, false is dropped', () => {
    expect(normalizeSpanTimeseriesParams({ ...ts, bucket: 'hour', groupByService: true }).groupByService).toBe(true);
    expect('groupByService' in normalizeSpanTimeseriesParams({ ...ts, bucket: 'hour', groupByService: false })).toBe(false);
    expect(() => normalizeSpanTimeseriesParams({ ...ts, bucket: 'hour', groupByService: 'yes' as never }))
      .toThrow('groupByService must be a boolean (got yes)');
  });

  it('never mutates its input', () => {
    const input = { ...ts, bucket: 'hour' as const, bucketSeconds: 300, serviceName: '' };
    normalizeSpanTimeseriesParams(input);
    expect(input).toEqual({ ...ts, bucket: 'hour', bucketSeconds: 300, serviceName: '' });
  });
});

describe('normalizeSpanConversationsParams', () => {
  const run = (extra: Record<string, unknown> = {}) => normalizeSpanConversationsParams({ ...base, ...extra } as never);

  it('defaults the sort, the limit and the offset', () => {
    expect(run()).toEqual({ ...base, sortBy: 'lastAt', sortOrder: 'desc', limit: 50, offset: 0 });
  });

  it('turns service into a list, drops empty service and search, clamps the limit', () => {
    expect(run({ service: 'api' }).service).toEqual(['api']);
    expect(run({ service: ['a', 'b'] }).service).toEqual(['a', 'b']);
    expect(run({ service: '' })).not.toHaveProperty('service');
    expect(run({ service: [] })).not.toHaveProperty('service');
    expect(run({ search: '' })).not.toHaveProperty('search');
    expect(run({ search: 'a%' }).search).toBe('a%');
    expect(run({ limit: 0 }).limit).toBe(1);
    expect(run({ limit: 5000 }).limit).toBe(100);
  });

  it('takes several projects: deduplicated, a list of one is the plain id', () => {
    expect(run({ projectId: ['p'] }).projectId).toBe('p');
    expect(run({ projectId: ['p', 'q', 'q'] }).projectId).toEqual(['p', 'q']);
  });

  it('refuses what cannot be read', () => {
    expect(() => run({ sortBy: 'id' })).toThrow(RangeError);
    expect(() => run({ sortOrder: 'up' })).toThrow(RangeError);
    expect(() => run({ offset: -1 })).toThrow(RangeError);
    expect(() => run({ offset: 10_001 })).toThrow(RangeError);
    expect(() => run({ offset: 1.5 })).toThrow(RangeError);
    expect(() => run({ search: 'x'.repeat(501) })).toThrow(RangeError);
    expect(() => run({ search: 5 })).toThrow(RangeError);
    expect(() => run({ projectId: '' })).toThrow(RangeError);
    expect(() => run({ projectId: [] })).toThrow(RangeError);
    expect(() => run({ projectId: ['p', ''] })).toThrow(RangeError);
    expect(() => run({ from: new Date(2), to: new Date(1) })).toThrow(RangeError);
    expect(() => run({ to: new Date(SPAN_ANALYTICS_MAX_RANGE_MS + 1) })).toThrow(RangeError);
  });
});

describe('normalizeSpanConversationTurnsParams', () => {
  const run = (extra: Record<string, unknown> = {}) => normalizeSpanConversationTurnsParams({ ...base, conversationId: 'c', ...extra } as never);

  it('defaults and clamps the limit to 1,000', () => {
    expect(run()).toEqual({ ...base, conversationId: 'c', limit: 1000 });
    expect(run({ limit: 0 }).limit).toBe(1);
    expect(run({ limit: 5000 }).limit).toBe(1000);
    expect(run({ limit: 7 }).limit).toBe(7);
  });

  it('needs a conversation id of 1 to 500 characters and one project', () => {
    expect(() => run({ conversationId: '' })).toThrow(RangeError);
    expect(() => run({ conversationId: 'x'.repeat(501) })).toThrow(RangeError);
    expect(run({ conversationId: 'x'.repeat(500) }).conversationId).toHaveLength(500);
    expect(() => run({ projectId: '' })).toThrow(RangeError);
    expect(() => run({ projectId: [] })).toThrow(RangeError);
    expect(run({ projectId: ['p', 'q'] }).projectId).toEqual(['p', 'q']);
    expect(() => run({ to: new Date(SPAN_ANALYTICS_MAX_RANGE_MS + 1) })).toThrow(RangeError);
  });
});

describe('normalizeProjectScope', () => {
  it('keeps one id as it is', () => {
    expect(normalizeProjectScope('p')).toBe('p');
  });

  it('reads a list of one id, or of one id repeated, as that id', () => {
    expect(normalizeProjectScope(['p'])).toBe('p');
    expect(normalizeProjectScope(['p', 'p'])).toBe('p');
  });

  it('keeps a list of several ids in order, without repeats, as a copy', () => {
    const list = ['b', 'a', 'b'];
    const out = normalizeProjectScope(list);
    expect(out).toEqual(['b', 'a']);
    expect(out).not.toBe(list);
  });

  it.each([
    ['an empty string', ''],
    ['an empty list', []],
    ['a list with an empty id', ['p', '']],
    ['a number', 1],
    ['undefined', undefined],
  ])('refuses %s', (_name, value) => {
    expect(() => normalizeProjectScope(value)).toThrow(RangeError);
  });
});
