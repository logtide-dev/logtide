// Numeric comparison conformance: gt, gte, lt and lte on log metadata, span
// attributes and `resource.` attributes, and duration / span count
// comparisons on spans and traces. A stored value takes part when it is a JSON
// number, or a string that is a plain finite decimal; it is compared as a
// double. Everything else (missing, null, booleans, objects, arrays, text,
// huge exponents) never matches and never fails the read.

import { describe, expect, it } from 'vitest';
import { DECIMAL_NUMBER_PATTERN, metadataValueText, resolveMetadataPath } from '@logtide/shared';
import type { LogSearchQuery } from '@logtide/shared';
import { compileLogSearch } from '../../core/log-search.js';
import type {
  MetadataFilter, NumericComparison, QueryParams, SpanQueryParams, SpanRecord, TraceQueryParams, TraceRecord,
} from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { ReferenceEngine } from '../reference-engine.js';

const HOUR = 3_600_000;
const BASE = Date.UTC(2026, 2, 2, 0, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000fa${String(n).padStart(3, '0')}`;
const ATTRS = project(1);
const ATTRS_OTHER = project(2);
const LOGS = project(3);
const DURATIONS = project(4);
const TRACES = project(5);

type Doc = Record<string, unknown>;

const DOCS: Doc[] = [
  { n: 5 }, // 0
  { n: '5' },
  { n: 5.5 },
  { n: '5.5' },
  { n: -3 },
  { n: '-3' }, // 5
  { n: '1e2' },
  { n: 2500 },
  { n: '12ms' },
  { n: 'abc' },
  { n: true }, // 10
  { n: false },
  { n: null },
  { n: { x: 5 } },
  { n: [5] },
  {}, // 15
  { n: '' },
  { n: ' 5' },
  { n: '+5' },
  { n: '0x10' },
  { n: 'Infinity' }, // 20
  { n: 'NaN' },
  { n: '1e999' },
  { n: '-1e999' },
  { n: '1e-999' },
  { n: 0 }, // 25
  { n: '-0' },
  { n: 9007199254740992 },
  { n: '9007199254740993' },
  { n: '5.' },
  { n: '.5' }, // 30
  { n: 1.7976931348623157e308 },
  { a: { n: 5 } },
  { 'a.n': '7' },
  { a: { n: '9' }, 'a.n': 'x' },
  { n: '00012' }, // 35
  { n: '1E2' },
  { n: '-1.5e-3' },
  { n: '1e-99999999999' },
  { n: '9'.repeat(400) },
  { n: `0.${'0'.repeat(400)}1` }, // 40
  { n: 1e-7 },
  { n: '1e99999999999' },
  { n: '5 ' },
  { n: '٥' },
  { n: '5e' }, // 45
  { n: '--5' },
  { n: '0.1' },
  { n: 0.1 },
  { a: [{ n: 5 }] },
  { n: 5, other: 'x' }, // 50
  { n: '5\n' },
];

const idOf = (i: number): string => `nc-${String(i).padStart(3, '0')}`;
/** The resource attributes of document `i`: the documents in reverse. */
const resourceOf = (i: number): Doc => DOCS[DOCS.length - 1 - i];

const DECIMAL = new RegExp(DECIMAL_NUMBER_PATTERN);
/** The double a stored value stands for, or null. Written out here on purpose: the suite does not share code with the engines. */
function asNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && DECIMAL.test(value)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
const OPS = {
  gt: (a: number, b: number) => a > b,
  gte: (a: number, b: number) => a >= b,
  lt: (a: number, b: number) => a < b,
  lte: (a: number, b: number) => a <= b,
} as const;

function matches(f: MetadataFilter, i: number): boolean {
  const resource = f.key.startsWith('resource.');
  const value = resolveMetadataPath(resource ? resourceOf(i) : DOCS[i], resource ? f.key.slice('resource.'.length) : f.key);
  if (f.op in OPS) {
    const stored = asNumber(value);
    return stored !== null && OPS[f.op as keyof typeof OPS](stored, Number(f.value));
  }
  const text = (value === undefined ? undefined : metadataValueText(value)) ?? null;
  switch (f.op) {
    case 'equals': return text !== null && text === f.value;
    case 'in': return text !== null && f.values!.includes(text);
    case 'not_equals': return value === undefined ? f.include_missing === true : text !== f.value;
    case 'exists': return value !== undefined;
    case 'contains': return text !== null && text.toLowerCase().includes(f.value!.toLowerCase());
    default: throw new Error(`unexpected op ${f.op}`);
  }
}

const num = (key: string, op: MetadataFilter['op'], value: string): MetadataFilter => ({ key, op, value, include_missing: false });

const span = (projectId: string, i: number): SpanRecord => {
  const time = new Date(BASE + i * 60_000);
  return {
    time,
    startTime: time,
    endTime: new Date(time.getTime() + 10),
    durationMs: 10,
    spanId: `${projectId.slice(-3)}-${idOf(i)}`,
    traceId: idOf(i),
    projectId,
    serviceName: 'api',
    operationName: 'op',
    kind: 'SERVER',
    statusCode: 'OK',
    attributes: structuredClone(DOCS[i]),
    resourceAttributes: structuredClone(resourceOf(i)),
  };
};

const BOUNDS = ['5', '5.5', '-3', '0', '100', '1e2', '-0.0015', '12', '0.1', '1e308', '1.7976931348623157e308', '9007199254740992', '9007199254740993', '1e-400', '-1e-400'];

// Durations: [stored whole ms, stored microseconds or undefined for a row older than the column].
const DURATION_ROWS: [number, number | undefined][] = [
  [0, 400], [1, 1000], [2, 1500], [2, 2000], [2, undefined], [10, 10_001], [10, 9999], [100, 100_000], [0, 999], [5, 9000],
  [3, 3000], [3, undefined], [1, 1001], [1, 999],
  [0, 9], [0, 13], [0, 69], [1, 1001], [1, 1003], [1, 1005],
];
/** The duration in ms each row has: the microseconds when they agree with the whole ms within a millisecond. */
const REAL_MS = [0.4, 1, 1.5, 2, 2, 10.001, 9.999, 100, 0.999, 5, 3, 3, 1.001, 0.999, 0.009, 0.013, 0.069, 1.001, 1.003, 1.005];

export function describeNumericComparisonConformance(ctx: ConformanceContext): void {
  describe('numeric comparisons', () => {
    let seeded: Promise<void> | null = null;
    const seed = (): Promise<void> => {
      seeded ??= (async () => {
        const subject = ctx.subject();
        for (const projectId of [ATTRS, ATTRS_OTHER]) {
          const spans = DOCS.map((_, i) => span(projectId, i));
          expect((await subject.ingestSpans(spans)).failed).toBe(0);
          for (const s of spans) {
            await subject.upsertTrace({
              traceId: s.traceId, projectId, serviceName: 'api', rootServiceName: 'api', rootOperationName: 'op',
              startTime: s.startTime, endTime: s.endTime, durationMs: 10, spanCount: 1, error: false,
            });
          }
        }
        const logs = await subject.ingest(DOCS.map((doc, i) => ({
          time: new Date(BASE + i * 60_000), projectId: LOGS, service: 'api', level: 'info' as const, message: idOf(i), metadata: structuredClone(doc),
        })));
        expect(logs.failed).toBe(0);
      })();
      return seeded;
    };

    const range = { from: at(0), to: at(DOCS.length * 60_000) };

    /** Span list, span total, trace list, trace total and the newest page agree with the resolver. */
    const check = async (filters: MetadataFilter[]): Promise<void> => {
      const label = JSON.stringify(filters);
      const scope = { projectId: ATTRS, ...range, attributeFilters: filters, limit: 100 };
      const expected = DOCS.map((_, i) => i).filter((i) => filters.every((f) => matches(f, i))).map(idOf);
      const [spans, traces, page] = await Promise.all([
        ctx.subject().querySpans(scope),
        ctx.subject().queryTraces({ ...scope, sortBy: 'start_time', sortOrder: 'asc' }),
        ctx.subject().queryTraces({ ...scope, limit: 2, skipTotal: true }),
      ]);
      expect(spans.spans.map((s) => s.traceId), `spans ${label}`).toEqual(expected);
      expect(spans.total, label).toBe(expected.length);
      expect(traces.traces.map((t) => t.traceId), `traces ${label}`).toEqual(expected);
      expect(traces.total, label).toBe(expected.length);
      expect(page.traces.map((t) => t.traceId), `newest ${label}`).toEqual([...expected].reverse().slice(0, 2));
    };

    const checkEach = async (filters: MetadataFilter[][]): Promise<void> => {
      await seed();
      for (let i = 0; i < filters.length; i += 6) await Promise.all(filters.slice(i, i + 6).map(check));
    };

    const ops = Object.keys(OPS) as (keyof typeof OPS)[];

    it('NC01 hand-checked answers on a plain key', async () => {
      await seed();
      const ids = async (op: MetadataFilter['op'], value: string, key = 'n'): Promise<number[]> =>
        (await ctx.subject().querySpans({ projectId: ATTRS, ...range, attributeFilters: [num(key, op, value)], limit: 100 }))
          .spans.map((s) => Number(s.traceId.slice(3))).sort((a, b) => a - b);
      // Numbers and plain decimal strings, whatever their form: 5, '5', 5.5, '5.5', 100, 2500, 12, 100, 1.7976931348623157e308, 9007199254740992 (twice), '5' key next to it.
      expect(await ids('gt', '5')).toEqual([2, 3, 6, 7, 27, 28, 31, 35, 36]);
      expect(await ids('gte', '5')).toEqual([0, 1, 2, 3, 6, 7, 27, 28, 31, 35, 36, 50]);
      expect(await ids('lt', '0')).toEqual([4, 5, 37]);
      expect(await ids('lte', '0')).toEqual([4, 5, 24, 25, 26, 37, 38, 40]);
      // Text, booleans, null, objects, arrays, missing keys and non-finite numbers never match.
      for (const i of [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 29, 30, 39, 42, 43, 44, 45, 46]) {
        for (const op of ops) expect(await ids(op, '-1e300'), `${op} ${i}`).not.toContain(i);
      }
    }, 120_000);

    it('NC02 every operator on plain, dotted and resource keys', async () => {
      await checkEach([
        ...ops.flatMap((op) => BOUNDS.flatMap((bound) => ['n', 'resource.n'].map((key) => [num(key, op, bound)]))),
        ...ops.flatMap((op) => ['5', '7', '9', '0'].map((bound) => [num('a.n', op, bound)])),
        ...ops.flatMap((op) => ['5', '7'].map((bound) => [num('resource.a.n', op, bound)])),
      ]);
    }, 240_000);

    it('NC03 several filters hold together, with other operators', async () => {
      await checkEach([
        [num('n', 'gte', '5'), num('n', 'lt', '6')],
        [num('n', 'gt', '5'), num('n', 'lt', '5')],
        [num('n', 'gte', '0'), { key: 'n', op: 'not_equals', value: '5', include_missing: true }],
        [num('n', 'gte', '5'), { key: 'other', op: 'exists', include_missing: false }],
        [num('n', 'gt', '-1'), num('resource.n', 'lt', '100')],
        [num('n', 'lte', '100'), { key: 'n', op: 'contains', value: '1', include_missing: false }],
        [num('n', 'gt', '1'), { key: 'n', op: 'in', values: ['5', '5.5'], include_missing: false }],
      ]);
    }, 120_000);

    it('NC04 a value that is not a plain number is refused, not ignored', async () => {
      await seed();
      for (const value of ['abc', '', ' 5', '1e999', 'Infinity', 'NaN', '0x10', '+5', '5.', undefined]) {
        const attributeFilters = [{ key: 'n', op: 'gt', ...(value === undefined ? {} : { value }) } as MetadataFilter];
        await expect(ctx.subject().querySpans({ projectId: ATTRS, ...range, attributeFilters }), String(value)).rejects.toThrow();
        await expect(ctx.subject().query({ projectId: LOGS, ...range, metadataFilters: attributeFilters } as QueryParams), String(value)).rejects.toThrow();
      }
    });

    it('NC05 logs: metadata filters and field clauses', async () => {
      await seed();
      const read = async (filters: MetadataFilter[]): Promise<string[]> => {
        const params = { projectId: LOGS, ...range, metadataFilters: filters } as QueryParams;
        const result = await ctx.subject().query({ ...params, limit: 1000, sortOrder: 'asc' });
        const { count } = await ctx.subject().count(params);
        expect(count, JSON.stringify(filters)).toBe(result.logs.length);
        return result.logs.map((l) => l.message);
      };
      const all: MetadataFilter[][] = [
        ...ops.flatMap((op) => BOUNDS.map((bound) => [num('n', op, bound)])),
        ...ops.flatMap((op) => ['5', '7', '9'].map((bound) => [num('a.n', op, bound)])),
        [num('n', 'gte', '5'), num('n', 'lte', '5.5')],
      ];
      for (let i = 0; i < all.length; i += 8) {
        await Promise.all(all.slice(i, i + 8).map(async (filters) => {
          const expected = DOCS.map((_, d) => d).filter((d) => filters.every((f) => matches(f, d))).map(idOf);
          expect(await read(filters), JSON.stringify(filters)).toEqual(expected);
        }));
      }
      const query: LogSearchQuery = {
        text: { all: [], anyOf: [], none: [] },
        fields: [{ field: { metadata: 'n' }, op: 'gte', value: '5.5' }, { field: { metadata: 'n' }, op: 'lt', value: '1e3' }],
      };
      const compiled = compileLogSearch(query);
      expect(compiled.metadataFilters?.map((f) => [f.key, f.op, f.value])).toEqual([['n', 'gte', '5.5'], ['n', 'lt', '1e3']]);
      const viaClauses = await read(compiled.metadataFilters!);
      expect(viaClauses).toEqual(DOCS.map((_, d) => d).filter((d) => [num('n', 'gte', '5.5'), num('n', 'lt', '1e3')].every((f) => matches(f, d))).map(idOf));
      expect(() => compileLogSearch({ ...query, fields: [{ field: { metadata: 'n' }, op: 'gt', value: 'abc' }] })).toThrow(RangeError);
      expect(() => compileLogSearch({ ...query, fields: [{ field: { builtin: 'level' }, op: 'gt', value: '1' }] })).toThrow(RangeError);
    }, 120_000);

    describe('durations, trace durations and span counts', () => {
      const reference = new ReferenceEngine();
      const rangeOf = (from: number, to: number) => ({ from: at(from), to: at(to) });
      const WIDE = rangeOf(-HOUR, 40 * HOUR);
      const spansOf = (): SpanRecord[] => Array.from({ length: 280 }, (_, i) => {
        const [ms, us] = DURATION_ROWS[i % DURATION_ROWS.length];
        const time = at(Math.floor(i / 10) * HOUR + (i % 10) * 60_000 + (i % 3 === 0 ? 0 : 7));
        return {
          time, startTime: time, endTime: new Date(time.getTime() + ms), durationMs: ms, ...(us !== undefined ? { durationUs: us } : {}),
          spanId: `nd-${i}`, traceId: `nd-t${Math.floor(i / 4)}`, projectId: DURATIONS, serviceName: i % 2 ? 'api' : 'worker',
          operationName: `op ${i % 3}`, kind: 'SERVER' as const, statusCode: i % 5 === 0 ? 'ERROR' as const : 'OK' as const,
          attributes: { region: i % 2 ? 'eu' : 'us', lat: i % 2 ? '1.5' : 3 },
        };
      });
      const TRACE_DURATIONS = [0, 1, 2, 5, 10, 100, 1500, 1500, 2, 0];
      const tracesOf = (): TraceRecord[] => Array.from({ length: 140 }, (_, i) => {
        const start = at(Math.floor(i / 5) * HOUR + (i % 5) * 120_000);
        const durationMs = TRACE_DURATIONS[i % TRACE_DURATIONS.length];
        return {
          traceId: `nt-${i}`, projectId: TRACES, serviceName: i % 2 ? 'api' : 'worker', rootServiceName: i % 2 ? 'api' : 'worker',
          rootOperationName: `op ${i % 3}`, startTime: start, endTime: new Date(start.getTime() + durationMs), durationMs,
          spanCount: 1 + (i % 7) * (i % 4), error: i % 6 === 0,
        };
      });

      let ready: Promise<void> | null = null;
      const prepare = (): Promise<void> => {
        ready ??= (async () => {
          const spans = spansOf();
          expect((await ctx.subject().ingestSpans(spans)).failed).toBe(0);
          await reference.ingestSpans(spans);
          const traces = tracesOf();
          for (const t of traces) {
            await ctx.subject().upsertTrace(t);
            await reference.upsertTrace(t);
          }
          for (let i = 0; i < 2000; i++) if (await ctx.subject().refreshSpanTotals()) break;
        })();
        return ready;
      };

      const cmp = (op: NumericComparison['op'], value: number): NumericComparison => ({ op, value });
      const SPAN_CASES: [string, NumericComparison[]][] = [
        ['gt 1', [cmp('gt', 1)]],
        ['gte 1', [cmp('gte', 1)]],
        ['lt 1', [cmp('lt', 1)]],
        ['lte 1', [cmp('lte', 1)]],
        ['gt 0.999', [cmp('gt', 0.999)]],
        ['gte 0.999 and lte 1.001', [cmp('gte', 0.999), cmp('lte', 1.001)]],
        ['gt 10', [cmp('gt', 10)]],
        ['gte 10.001', [cmp('gte', 10.001)]],
        ['lt 10.001', [cmp('lt', 10.001)]],
        ['gt 1.5', [cmp('gt', 1.5)]],
        ['lte 1.5', [cmp('lte', 1.5)]],
        ['gte 0.4 and lt 0.5', [cmp('gte', 0.4), cmp('lt', 0.5)]],
        ['gt 2 and lt 2', [cmp('gt', 2), cmp('lt', 2)]],
        ['gt -1', [cmp('gt', -1)]],
        ['lt 0', [cmp('lt', 0)]],
        ['lte 1e9', [cmp('lte', 1e9)]],
        ['gte 5 and lt 100', [cmp('gte', 5), cmp('lt', 100)]],
        // Exact microseconds: the bound is compared with us / 1000, never scaled up to microseconds.
        ...[0.009, 0.013, 0.069, 1.001, 1.003, 1.005].flatMap((value): [string, NumericComparison[]][] =>
          (['gt', 'gte', 'lt', 'lte'] as const).map((op) => [`${op} ${value}`, [cmp(op, value)]])),
      ];
      const ranges: [string, ReturnType<typeof rangeOf>][] = [
        ['wide', WIDE], ['whole hours', rangeOf(2 * HOUR, 20 * HOUR - 1)], ['cut hours', rangeOf(2 * HOUR + 1_234_567, 19 * HOUR + 2_345_678)], ['short', rangeOf(0, 3 * HOUR)],
      ];

      it('NC06 the real duration decides, in microseconds when stored', async () => {
        await prepare();
        const scope = { projectId: DURATIONS, ...WIDE, limit: 1000 };
        const all = spansOf();
        for (const [name, durationComparisons] of SPAN_CASES) {
          const expected = all.map((s, i) => [s, REAL_MS[i % REAL_MS.length]] as const)
            .filter(([, ms]) => durationComparisons.every((c) => OPS[c.op](ms, c.value))).map(([s]) => s.spanId).sort();
          const got = await ctx.subject().querySpans({ ...scope, durationComparisons });
          expect(got.spans.map((s) => s.spanId).sort(), name).toEqual(expected);
          expect(got.total, name).toBe(expected.length);
        }
        // With the old bounds: all of them hold.
        const both = await ctx.subject().querySpans({ ...scope, minDurationMs: 2, durationComparisons: [cmp('lt', 10)] });
        expect(both.total).toBe(all.filter((s, i) => s.durationMs >= 2 && REAL_MS[i % REAL_MS.length] < 10).length);
      }, 120_000);

      it('NC07 aggregate, heatmap and the list agree with the reference, also over the totals', async () => {
        await prepare();
        for (const [rangeName, window] of ranges) {
          for (const [name, durationComparisons] of SPAN_CASES) {
            for (const extra of [{}, { serviceName: 'api' }, { attributeFilters: [num('lat', 'gte', '2')] }, { minDurationMs: 1 }]) {
              const label = `${rangeName}, ${name}, ${JSON.stringify(extra)}`;
              const p = { projectId: DURATIONS, ...window, durationComparisons, ...extra };
              const [got, want] = [await ctx.subject().aggregateSpans(p), await reference.aggregateSpans(p)];
              expect(got.totalGroups, label).toBe(want.totalGroups);
              const [g, w] = [got.groups[0], want.groups[0]];
              expect(g?.stored, label).toBe(w?.stored);
              expect(g?.count ?? 0, label).toBeCloseTo(w?.count ?? 0, 6);
              expect(g?.sumMs ?? 0, label).toBeCloseTo(w?.sumMs ?? 0, 6);
              expect(g?.errorCount ?? 0, label).toBeCloseTo(w?.errorCount ?? 0, 6);
            }
            const p = { projectId: DURATIONS, ...window, durationComparisons, bucketSeconds: 3600 };
            const [got, want] = [await ctx.subject().getSpanHeatmap(p), await reference.getSpanHeatmap(p)];
            expect(got.cells.map((c) => [c.time.getTime(), c.bucket, c.count]), `${rangeName}, ${name} heatmap`)
              .toEqual(want.cells.map((c) => [c.time.getTime(), c.bucket, c.count]));
            const grouped = { ...p, groupBy: [{ field: 'service' as const }], bucketSeconds: 7200 };
            const [gotG, wantG] = [await ctx.subject().aggregateSpans(grouped), await reference.aggregateSpans(grouped)];
            expect(gotG.groups.map((x) => [x.values, x.stored, x.series?.map((s) => [s.time.getTime(), s.stored])]), `${rangeName}, ${name} grouped`)
              .toEqual(wantG.groups.map((x) => [x.values, x.stored, x.series?.map((s) => [s.time.getTime(), s.stored])]));
            const list: SpanQueryParams = { projectId: DURATIONS, ...window, durationComparisons, limit: 1000 };
            expect((await ctx.subject().querySpans(list)).total, `${rangeName}, ${name} list`).toBe((await reference.querySpans(list)).total);
          }
        }
      }, 600_000);

      it('NC08 span matching traces honour span filters and trace comparisons together', async () => {
        await prepare();
        const p: TraceQueryParams = { projectId: TRACES, ...WIDE, limit: 1000, sortBy: 'start_time', sortOrder: 'asc' };
        const mixed = { ...p, attributeFilters: [num('n', 'gt', '0')], durationComparisons: [cmp('gt', 1)] };
        expect((await ctx.subject().queryTraces(mixed)).total).toBe((await reference.queryTraces(mixed)).total);
      });

      it('NC09 trace durations and span counts: list, stats, facets and volume agree with the reference', async () => {
        await prepare();
        const CASES: [string, Partial<TraceQueryParams>][] = [
          ['duration gt 1', { durationComparisons: [cmp('gt', 1)] }],
          ['duration gte 1', { durationComparisons: [cmp('gte', 1)] }],
          ['duration lt 2', { durationComparisons: [cmp('lt', 2)] }],
          ['duration lte 0', { durationComparisons: [cmp('lte', 0)] }],
          ['duration 1.5 to 100', { durationComparisons: [cmp('gt', 1.5), cmp('lte', 100)] }],
          ['duration gte 1500', { durationComparisons: [cmp('gte', 1500)] }],
          ['spans gt 1', { spanCountComparisons: [cmp('gt', 1)] }],
          ['spans gte 1', { spanCountComparisons: [cmp('gte', 1)] }],
          ['spans lt 4', { spanCountComparisons: [cmp('lt', 4)] }],
          ['spans lte 2.5', { spanCountComparisons: [cmp('lte', 2.5)] }],
          ['spans 3 to 7', { spanCountComparisons: [cmp('gte', 3), cmp('lte', 7)] }],
          ['both', { durationComparisons: [cmp('gte', 2)], spanCountComparisons: [cmp('gt', 1)] }],
          ['with a min bound and a service', { minDurationMs: 1, durationComparisons: [cmp('lt', 1500)], serviceName: 'api' }],
          ['with errors', { error: true, spanCountComparisons: [cmp('gte', 1)] }],
          ['with a root service', { rootServiceName: 'worker', durationComparisons: [cmp('gt', 0)] }],
        ];
        for (const [rangeName, window] of ranges) {
          for (const [name, extra] of CASES) {
            const label = `${rangeName}, ${name}`;
            const p: TraceQueryParams = { projectId: TRACES, ...window, ...extra, limit: 1000, sortBy: 'start_time', sortOrder: 'asc' };
            const [got, want] = [await ctx.subject().queryTraces(p), await reference.queryTraces(p)];
            expect(got.traces.map((t) => t.traceId), label).toEqual(want.traces.map((t) => t.traceId));
            expect(got.total, label).toBe(want.total);
            const { limit: _l, sortBy: _s, sortOrder: _o, ...filters } = p;
            const stats = await ctx.subject().getTraceStats(filters);
            const wantStats = await reference.getTraceStats(filters);
            expect(stats.total, `${label} stats`).toBe(wantStats.total);
            expect(stats.errorCount, `${label} stats`).toBe(wantStats.errorCount);
            expect(stats.spanCount, `${label} stats`).toBe(wantStats.spanCount);
            expect(stats.maxDurationMs, `${label} stats`).toBeCloseTo(wantStats.maxDurationMs, 6);
            expect(stats.avgDurationMs, `${label} stats`).toBeCloseTo(wantStats.avgDurationMs, 6);
            const facets = await ctx.subject().getTraceFacets(filters);
            expect(facets, `${label} facets`).toEqual(await reference.getTraceFacets(filters));
            const volume = await ctx.subject().getTraceVolume({ ...filters, bucketSeconds: 3600 });
            expect(volume.map((b) => [b.time.getTime(), b.total, b.errors]), `${label} volume`)
              .toEqual((await reference.getTraceVolume({ ...filters, bucketSeconds: 3600 })).map((b) => [b.time.getTime(), b.total, b.errors]));
          }
        }
      }, 600_000);

      it('NC10 comparisons that are not numbers are refused', async () => {
        await prepare();
        const bad = [[{ op: 'gt', value: Number.NaN }], [{ op: 'gt', value: Infinity }], [{ op: 'equals', value: 1 }], [{ op: 'gt', value: '1' }]] as unknown as NumericComparison[][];
        for (const durationComparisons of bad) {
          await expect(ctx.subject().querySpans({ projectId: DURATIONS, ...WIDE, durationComparisons })).rejects.toThrow(RangeError);
          await expect(ctx.subject().queryTraces({ projectId: TRACES, ...WIDE, durationComparisons })).rejects.toThrow(RangeError);
          await expect(ctx.subject().queryTraces({ projectId: TRACES, ...WIDE, spanCountComparisons: durationComparisons })).rejects.toThrow(RangeError);
        }
      });
    });
  });
}
