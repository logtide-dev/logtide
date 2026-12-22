import { describe, it, expect, afterEach, vi } from 'vitest';
import { reservoir } from '../../../database/reservoir.js';
import { webVitalsService, MAX_VITAL_SAMPLES, PROJECT_READ_CONCURRENCY, normalizeRoute } from '../../../modules/web-vitals/service.js';
import { percentile } from '../../../modules/web-vitals/percentile.js';

const FROM = new Date('2025-01-01T00:00:00Z');
const TO = new Date('2025-01-02T00:00:00Z');

function vital(metric: unknown, value: unknown, extra: Record<string, unknown> = {}) {
    return {
        id: 'id',
        time: FROM,
        service: 'web',
        level: 'info',
        message: 'web vital',
        metadata: { performance: { metric, value }, ...extra },
    };
}

function mockLogs(logs: any[], hasMore = false) {
    return vi.spyOn(reservoir, 'query').mockResolvedValue({
        logs, total: logs.length, hasMore, limit: MAX_VITAL_SAMPLES, offset: 0,
    } as any);
}

const summary = () => webVitalsService.getSummary({ projectId: 'p1', from: FROM, to: TO });

describe('percentile', () => {
    it('interpolates linearly and handles edges', () => {
        expect(percentile([], 0.75)).toBeNull();
        expect(percentile([7], 0.75)).toBe(7);
        expect(percentile([1, 2, 3, 4], 0.75)).toBeCloseTo(3.25);
        expect(percentile([10, 20], 0.5)).toBe(15);
        expect(percentile([1, 2, 3], 1)).toBe(3);
        expect(percentile([1, 2, 3], 0)).toBe(1);
    });
});

describe('normalizeRoute', () => {
    it('strips origin, query and hash and collapses the trailing slash', () => {
        expect(normalizeRoute('https://app.example.com/pricing/?a=1#x')).toBe('/pricing');
        expect(normalizeRoute('/')).toBe('/');
        expect(normalizeRoute('https://app.example.com')).toBe('/');
        expect(normalizeRoute('/a/b/')).toBe('/a/b');
        expect(normalizeRoute('')).toBe('(unknown)');
        expect(normalizeRoute(42)).toBe('(unknown)');
        expect(normalizeRoute('/' + 'x'.repeat(300)).length).toBe(200);
    });
});

describe('WebVitalsService.getSummary', () => {
    afterEach(() => vi.restoreAllMocks());

    it('queries the reservoir for performance.metric records, newest first, bounded', async () => {
        const spy = mockLogs([]);
        await summary();
        const args = spy.mock.calls[0][0] as any;
        expect(args).toMatchObject({
            projectId: 'p1', from: FROM, to: TO, sortBy: 'time', sortOrder: 'desc', limit: MAX_VITAL_SAMPLES,
        });
        expect(args.metadataFilters).toMatchObject([{ key: 'performance.metric', op: 'exists' }]);
    });

    it('computes p75 per metric with linear interpolation', async () => {
        mockLogs([1000, 2000, 3000, 4000].map((v) => vital('LCP', v)));
        const result = await summary();
        const lcp = result.metrics.find((m) => m.name === 'LCP')!;
        expect(lcp.p75).toBeCloseTo(3250);
        expect(lcp.samples).toBe(4);
        expect(lcp.rating).toBe('needs-improvement');
        expect(result.sampleCount).toBe(4);
        expect(result.projectId).toBe('p1');
        expect(result.from).toBe(FROM.toISOString());
    });

    it('splits good needs-improvement poor from thresholds not from sdk rating', async () => {
        mockLogs([
            { ...vital('LCP', 2500), metadata: { performance: { metric: 'LCP', value: 2500, rating: 'poor' } } },
            vital('LCP', 3000),
            vital('LCP', 4000),
            vital('LCP', 4001),
            vital('LCP', 9000),
        ]);
        const lcp = (await summary()).metrics.find((m) => m.name === 'LCP')!;
        expect(lcp.distribution).toEqual({ good: 1, needsImprovement: 2, poor: 2 });
    });

    it('skips malformed records and counts them', async () => {
        mockLogs([
            vital('LCP', 1000),
            vital('LCP', undefined),
            vital('LCP', 'NaN'),
            vital('LCP', NaN),
            vital('LCP', -5),
            vital('LCP', Infinity),
            vital('FID', 100),
            vital('lcp', 100),
            vital('INP', { v: 1 }),
            vital(7, 100),
            { ...vital('LCP', 1), metadata: undefined },
        ]);
        const result = await summary();
        expect(result.sampleCount).toBe(1);
        expect(result.skipped).toBe(10);
        expect(result.metrics.find((m) => m.name === 'LCP')!.p75).toBe(1000);
        expect(result.metrics.find((m) => m.name === 'INP')!.samples).toBe(0);
    });

    it('single sample p75 equals the value', async () => {
        mockLogs([vital('CLS', 0.07)]);
        const cls = (await summary()).metrics.find((m) => m.name === 'CLS')!;
        expect(cls.p75).toBe(0.07);
        expect(cls.rating).toBe('good');
    });

    it('no samples returns null p75 and zero samples for all five metrics', async () => {
        mockLogs([]);
        const result = await summary();
        expect(result.metrics.map((m) => m.name)).toEqual(['LCP', 'INP', 'CLS', 'FCP', 'TTFB']);
        for (const m of result.metrics) {
            expect(m.p75).toBeNull();
            expect(m.rating).toBeNull();
            expect(m.samples).toBe(0);
            expect(m.distribution).toEqual({ good: 0, needsImprovement: 0, poor: 0 });
        }
        expect(result.sampleCount).toBe(0);
        expect(result.routes).toEqual([]);
        expect(result.truncated).toBe(false);
    });

    it('does not flag exactly 10000 samples as truncated when nothing is left', async () => {
        mockLogs(Array.from({ length: MAX_VITAL_SAMPLES }, () => vital('TTFB', 100)), false);
        const result = await summary();
        expect(result.truncated).toBe(false);
    });

    it('flags truncated at 10000', async () => {
        mockLogs(Array.from({ length: MAX_VITAL_SAMPLES }, () => vital('TTFB', 100)), true);
        const result = await summary();
        expect(result.truncated).toBe(true);
        expect(result.sampleCount).toBe(MAX_VITAL_SAMPLES);
    });

    it('groups routes by normalised pathname', async () => {
        mockLogs([
            vital('LCP', 1000, { page: { pathname: '/pricing/' } }),
            vital('LCP', 3000, { page: { url: 'https://x.io/pricing?utm=1' } }),
            vital('INP', 150, { page: { pathname: '/pricing' } }),
            vital('LCP', 5000, { 'http.route': '/home' }),
        ]);
        const result = await summary();
        const pricing = result.routes.find((r) => r.route === '/pricing')!;
        expect(pricing.samples).toBe(3);
        expect(pricing.metrics.LCP).toMatchObject({ p75: 2500, rating: 'good', samples: 2 });
        expect(pricing.metrics.INP).toMatchObject({ p75: 150, samples: 1 });
        expect(pricing.metrics.CLS).toBeUndefined();
        expect(result.routes.find((r) => r.route === '/home')!.metrics.LCP!.rating).toBe('poor');
        expect(result.routes[0].route).toBe('/pricing');
    });

    it('groups ids under one route, without merging different pages', async () => {
        mockLogs([
            vital('LCP', 1000, { page: { pathname: '/orders/8123' } }),
            vital('LCP', 1000, { page: { pathname: '/orders/8124/' } }),
            vital('LCP', 1000, { page: { pathname: '/orders/3f2b9a10-1c2d-4e5f-8a9b-0c1d2e3f4a5b/items' } }),
            vital('LCP', 1000, { page: { pathname: '/404' } }),
            vital('LCP', 1000, { page: { pathname: '/500' } }),
            vital('LCP', 1000, { page: { pathname: '/docs/v2' } }),
            vital('LCP', 1000, { 'http.route': '/users/{id}', page: { pathname: '/users/7' } }),
        ]);
        const result = await summary();
        expect(result.routes.map((r) => r.route).sort()).toEqual(
            ['/404', '/500', '/docs/v2', '/orders/:id', '/orders/:id/items', '/users/{id}'].sort(),
        );
        expect(result.routes[0]).toMatchObject({ route: '/orders/:id', samples: 2 });
        expect(result.totalRoutes).toBe(6);
    });

    it('routes capped at 500 ordered by samples then route', async () => {
        const logs: any[] = [];
        for (let i = 0; i < 505; i++) {
            const route = `/r${String(i).padStart(3, '0')}`;
            logs.push(vital('LCP', 100, { page: { pathname: route } }));
        }
        logs.push(vital('LCP', 100, { page: { pathname: '/r504' } }));
        mockLogs(logs);
        const out = await summary();
        expect(out.routes.length).toBe(500);
        expect(out.totalRoutes).toBe(505);
        expect(out.routes[0]).toMatchObject({ route: '/r504', samples: 2 });
        expect(out.routes[1].route).toBe('/r000');
        expect(out.routes[499].route).toBe('/r498');
    });

    it('uses (unknown) when no route attribute', async () => {
        mockLogs([vital('LCP', 1000), vital('LCP', 1200, { page: { pathname: '   ' } })]);
        const result = await summary();
        expect(result.routes).toHaveLength(1);
        expect(result.routes[0].route).toBe('(unknown)');
        expect(result.routes[0].samples).toBe(2);
    });
});

describe('WebVitalsService.getSummary with several projects', () => {
    afterEach(() => vi.restoreAllMocks());

    const page = (logs: any[], hasMore = false) => ({ logs, total: logs.length, hasMore, limit: 0, offset: 0 }) as any;

    it('reads each project on its own with its share of the budget and merges the samples', async () => {
        const spy = vi.spyOn(reservoir, 'query').mockImplementation(async (q: any) =>
            q.projectId === 'a' ? page([vital('LCP', 1000), vital('LCP', 1000)]) : page([vital('LCP', 5000)]));
        const result = await webVitalsService.getSummary({ projectId: ['a', 'b'], from: FROM, to: TO });

        expect(spy).toHaveBeenCalledTimes(2);
        for (const call of spy.mock.calls) {
            expect(typeof (call[0] as any).projectId).toBe('string');
            expect((call[0] as any).limit).toBe(MAX_VITAL_SAMPLES / 2);
        }
        expect(result.sampleCount).toBe(3);
        expect(result.projectId).toBe('a');
        expect(result.projectIds).toEqual(['a', 'b']);
    });

    it('a busy project does not push a quiet one out', async () => {
        vi.spyOn(reservoir, 'query').mockImplementation(async (q: any) =>
            q.projectId === 'busy'
                ? page(Array.from({ length: q.limit }, () => vital('LCP', 100)), true)
                : page([vital('LCP', 9000)]));
        const result = await webVitalsService.getSummary({ projectId: ['busy', 'quiet'], from: FROM, to: TO });
        const lcp = result.metrics.find((m) => m.name === 'LCP')!;
        expect(lcp.samples).toBe(MAX_VITAL_SAMPLES / 2 + 1);
        expect(lcp.distribution.poor).toBe(1);
        expect(result.truncated).toBe(true);
    });

    it('is not truncated when no project has more', async () => {
        vi.spyOn(reservoir, 'query').mockResolvedValue(page([vital('LCP', 100)]));
        const result = await webVitalsService.getSummary({ projectId: ['a', 'b'], from: FROM, to: TO });
        expect(result.truncated).toBe(false);
    });

    it('a list with one id behaves as before', async () => {
        const spy = vi.spyOn(reservoir, 'query').mockResolvedValue(page([]));
        await webVitalsService.getSummary({ projectId: ['p1'], from: FROM, to: TO });
        expect(spy).toHaveBeenCalledTimes(1);
        expect((spy.mock.calls[0][0] as any)).toMatchObject({ projectId: 'p1', limit: MAX_VITAL_SAMPLES });
    });
});

describe('WebVitalsService.getSummary concurrency', () => {
    afterEach(() => vi.restoreAllMocks());

    it('reads at most PROJECT_READ_CONCURRENCY projects at once and still reads them all', async () => {
        let inFlight = 0;
        let peak = 0;
        const ids = Array.from({ length: 30 }, (_, i) => `p${i}`);
        const spy = vi.spyOn(reservoir, 'query').mockImplementation(async () => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 2));
            inFlight--;
            return { logs: [], total: 0, hasMore: false, limit: 1, offset: 0 } as any;
        });
        await webVitalsService.getSummary({ projectId: ids, from: FROM, to: TO });
        expect(spy).toHaveBeenCalledTimes(30);
        expect(peak).toBeLessThanOrEqual(PROJECT_READ_CONCURRENCY);
        expect(peak).toBeGreaterThan(1);
    });
});
