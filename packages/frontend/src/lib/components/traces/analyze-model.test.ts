import { describe, it, expect } from 'vitest';
import {
  MEASURES,
  parseGroupBy,
  groupByParam,
  groupLabel,
  measureValue,
  formatMeasure,
  groupFilterPatch,
  appendClause,
  groupKey,
  groupName,
  canExpressGroup,
} from './analyze-model';
import type { GroupDim } from './analyze-model';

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

describe('appendClause', () => {
  it('joins with one space and trims', () => {
    expect(appendClause(undefined, 'a:b')).toBe('a:b');
    expect(appendClause('', 'a:b')).toBe('a:b');
    expect(appendClause('x:y  ', 'a:b')).toBe('x:y a:b');
  });
});

describe('group names and keys', () => {
  it('names a group by its values and shows null as (not set), distinct from an empty string', () => {
    expect(groupName(['api', 'GET /a'])).toBe('api / GET /a');
    expect(groupName([null])).toBe('(not set)');
    expect(groupName([''])).toBe('(empty)');
    expect(groupKey(['a', null])).not.toBe(groupKey(['a', '']));
    expect(groupKey([null])).not.toBe(groupKey(['null']));
  });
});

describe('groupFilterPatch', () => {
  const base = { attr: undefined } as { attr?: string };
  const patch = (dims: GroupDim[], values: Array<string | null>, mode: 'filter' | 'exclude', attr?: string) =>
    groupFilterPatch({ ...base, attr } as never, dims, values, mode);

  it('service sets services and cannot exclude', () => {
    expect(patch([{ field: 'service' }], ['api'], 'filter')).toEqual({ services: ['api'] });
    expect(patch([{ field: 'service' }], ['api'], 'exclude')).toBeNull();
  });

  it('operation sets operation, filter only', () => {
    expect(patch([{ field: 'operation' }], ['GET /a'], 'filter')).toEqual({ operation: 'GET /a' });
    expect(patch([{ field: 'operation' }], ['GET /a'], 'exclude')).toBeNull();
  });

  it('kind sets kinds', () => {
    expect(patch([{ field: 'kind' }], ['SERVER'], 'filter')).toEqual({ kinds: ['SERVER'] });
  });

  it('status maps ERROR and OK and refuses the rest', () => {
    expect(patch([{ field: 'status' }], ['ERROR'], 'filter')).toEqual({ status: 'errors' });
    expect(patch([{ field: 'status' }], ['OK'], 'filter')).toEqual({ status: 'ok' });
    expect(patch([{ field: 'status' }], ['UNSET'], 'filter')).toBeNull();
  });

  it('an attribute dimension appends key:value, negated for exclude', () => {
    expect(patch([{ attribute: 'http.route' }], ['/users'], 'filter')).toEqual({ attr: 'http.route:/users' });
    expect(patch([{ attribute: 'http.route' }], ['/users'], 'exclude', 'a:b')).toEqual({
      attr: 'a:b -http.route:/users',
    });
  });

  it('a resource key keeps its prefix', () => {
    expect(patch([{ attribute: 'resource.deployment.environment' }], ['prod'], 'filter')).toEqual({
      attr: 'resource.deployment.environment:prod',
    });
  });

  it('quotes values that need it', () => {
    expect(patch([{ attribute: 'http.route' }], ['a b'], 'filter')).toEqual({ attr: 'http.route:"a b"' });
  });

  it('a null attribute value appends the exists clause', () => {
    expect(patch([{ attribute: 'http.route' }], [null], 'filter')).toEqual({ attr: '-http.route:*' });
    expect(patch([{ attribute: 'http.route' }], [null], 'exclude', 'x:y')).toEqual({ attr: 'x:y http.route:*' });
  });

  it('a null value on a built-in dimension returns null', () => {
    expect(patch([{ field: 'service' }], [null], 'filter')).toBeNull();
    expect(patch([{ field: 'kind' }], [null], 'filter')).toBeNull();
  });

  it('two dimensions merge into one patch', () => {
    expect(patch([{ field: 'service' }, { attribute: 'http.route' }], ['api', '/users'], 'filter')).toEqual({
      services: ['api'],
      attr: 'http.route:/users',
    });
    expect(patch([{ attribute: 'a.b' }, { attribute: 'c.d' }], ['1', '2'], 'filter')).toEqual({
      attr: 'a.b:1 c.d:2',
    });
  });

  it('one inexpressible dimension makes the whole patch null', () => {
    expect(patch([{ field: 'service' }, { attribute: 'http.route' }], ['api', '/users'], 'exclude')).toBeNull();
    expect(patch([{ field: 'status' }, { attribute: 'k' }], ['UNSET', 'v'], 'filter')).toBeNull();
  });

  it('returns null for an invalid attribute key', () => {
    expect(patch([{ attribute: 'bad key' }], ['v'], 'filter')).toBeNull();
    expect(patch([{ attribute: 'bad key' }], [null], 'filter')).toBeNull();
  });

  it('canExpressGroup mirrors the patch', () => {
    expect(canExpressGroup([{ field: 'service' }], ['api'], 'filter')).toBe(true);
    expect(canExpressGroup([{ field: 'service' }], ['api'], 'exclude')).toBe(false);
    expect(canExpressGroup([{ attribute: 'a.b' }], ['x'], 'exclude')).toBe(true);
  });
});
