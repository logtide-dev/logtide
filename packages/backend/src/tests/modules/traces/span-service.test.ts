import { describe, it, expect, afterEach, vi } from 'vitest';
import { reservoir } from '../../../database/reservoir.js';
import { spansService } from '../../../modules/traces/span-service.js';
import { parseGroupByParams } from '../../../modules/traces/span-params.js';

const from = new Date('2026-01-01T00:00:00Z');
const to = new Date('2026-01-01T12:00:00Z');
const scope = { projectId: 'p1', from, to };

describe('spansService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('maps groupBy values to reservoir dimensions', () => {
    expect(parseGroupByParams(['service', 'attr:http.route'])).toEqual({
      ok: true,
      dimensions: [{ field: 'service' }, { attribute: 'http.route' }],
    });
    expect(parseGroupByParams(['attr:resource.k8s.pod'])).toEqual({
      ok: true,
      dimensions: [{ attribute: 'resource.k8s.pod' }],
    });
    expect(parseGroupByParams(undefined)).toEqual({ ok: true, dimensions: [] });
    expect(parseGroupByParams(['a', 'b', 'c']).ok).toBe(false);
    expect(parseGroupByParams(['nope']).ok).toBe(false);
    expect(parseGroupByParams(['attr:']).ok).toBe(false);
    expect(parseGroupByParams(['attr:' + 'x'.repeat(201)]).ok).toBe(false);
  });

  it('aggregate adds errorRate, formats series times and sets bucketSeconds only for series', async () => {
    const spy = vi.spyOn(reservoir, 'aggregateSpans').mockResolvedValue({
      groups: [
        {
          values: ['a'], count: 4, errorCount: 1, avgMs: 1, p50Ms: 1, p95Ms: 2, p99Ms: 3, sumMs: 4,
          series: [{ time: from, count: 4, errorCount: 1, stored: 2, avgMs: 1, p50Ms: 1, p95Ms: 2, p99Ms: 3 }],
        },
      ],
      totalGroups: 1,
      percentiles: 'exact',
    });

    const withSeries = await spansService.aggregate({ ...scope, groupBy: [{ field: 'service' }], series: true });
    expect(spy.mock.calls[0][0]).toMatchObject({ bucketSeconds: 900, projectId: 'p1' });
    expect(spy.mock.calls[0][0]).not.toHaveProperty('organizationId');
    expect(withSeries.bucketSeconds).toBe(900);
    expect(withSeries.groups[0].errorRate).toBe(0.25);
    expect(withSeries.groups[0].series).toEqual([
      { time: '2026-01-01T00:00:00.000Z', count: 4, errorCount: 1, errorRate: 0.25, stored: 2, avgMs: 1, p50Ms: 1, p95Ms: 2, p99Ms: 3 },
    ]);

    spy.mockClear();
    const without = await spansService.aggregate({ ...scope, groupBy: [] });
    expect(spy.mock.calls[0][0]).not.toHaveProperty('bucketSeconds');
    expect(without.bucketSeconds).toBeNull();
  });

  it('search drops events and links and maps filters', async () => {
    const spy = vi.spyOn(reservoir, 'querySpans').mockResolvedValue({
      spans: [
        {
          time: from, spanId: 's', traceId: 't', projectId: 'p1', serviceName: 'a', operationName: 'o',
          startTime: from, endTime: to, durationMs: 5, events: [{ name: 'e' }], links: [{ x: 1 }],
        },
      ],
      total: 1, hasMore: false, limit: 50, offset: 0,
    });
    const res = await spansService.search({
      ...scope, service: 'a', operation: 'o', kind: ['SERVER'], status: ['ERROR'], limit: 50, offset: 0, sortBy: 'duration',
    });
    expect(spy.mock.calls[0][0]).toMatchObject({
      serviceName: 'a', operationName: 'o', kind: ['SERVER'], statusCode: ['ERROR'], sortBy: 'duration', limit: 50,
    });
    // the list item has no events and links, so storage is asked not to read them
    expect(spy.mock.calls[0][0].omitEventsAndLinks).toBe(true);
    expect(res.total).toBe(1);
    expect(res.spans[0]).not.toHaveProperty('events');
    expect(res.spans[0]).not.toHaveProperty('links');
    expect(res.spans[0].span_id).toBe('s');
  });

  it('heatmap uses the shared bucket rule', async () => {
    const spy = vi.spyOn(reservoir, 'getSpanHeatmap').mockResolvedValue({
      bounds: [1], cells: [{ time: from, bucket: 0, count: 2, errorCount: 1 }], estimated: true,
    });
    const res = await spansService.heatmap(scope);
    expect(spy.mock.calls[0][0].bucketSeconds).toBe(900);
    expect(res).toEqual({
      bounds: [1],
      cells: [{ time: '2026-01-01T00:00:00.000Z', bucket: 0, count: 2, errorCount: 1 }],
      estimated: true,
      bucketSeconds: 900,
    });
  });
});
