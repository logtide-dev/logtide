// Attribute search conformance: engines answer equality on a span attribute
// from an index, so every operator is checked against the shared resolver
// (`resolveMetadataPath` + `metadataValueText`) over values and keys an index
// could get wrong: numbers and booleans next to their texts, nested objects
// next to literal dotted keys, values without text, unicode, long values and
// keys with special characters. Span list, trace list and trace count of one
// filter must agree.

import { describe, expect, it } from 'vitest';
import { metadataValueText, resolveMetadataPath } from '@logtide/shared';
import type { MetadataFilter, SpanRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { slow } from '../../test-time.js';

const BASE = Date.UTC(2026, 0, 13, 23, 30, 0);
const P1 = '00000000-0000-4000-8000-0000000f0801';
const P2 = '00000000-0000-4000-8000-0000000f0802';
// Half an hour before midnight to an hour after: the spans cover two days.
const RANGE = { from: new Date(BASE), to: new Date(BASE + 5_400_000) };

const LONG = 'long '.repeat(3000);
type Attributes = Record<string, unknown>;

const DOCS: Attributes[] = [
  {},
  { 'user.id': '123' },
  { 'user.id': 123 },
  { 'user.id': '0123' },
  { 'user.id': '123.0' },
  { 'user.id': ' 123' },
  { 'user.id': '123 ' },
  { 'user.id': 'U-123' },
  { 'user.id': 'u-123' },
  { 'user.id': 123.5 },
  { 'user.id': '123.5' },
  { 'user.id': -7 },
  { 'user.id': 0 },
  { 'user.id': '' },
  { 'user.id': true },
  { 'user.id': 'true' },
  { 'user.id': false },
  { 'user.id': null },
  { 'user.id': 'null' },
  { 'user.id': ['123'] },
  { 'user.id': [123, 'true'] },
  { 'user.id': { id: '123' } },
  { 'user.id': '{"id":"123"}' },
  { 'user.id': 9007199254740991 },
  { 'user.id': '9007199254740991' },
  { user: { id: '123' } },
  { user: { id: 123 } },
  { user: { id: true } },
  { user: { id: ['123'] } },
  { user: { id: { id: '123' } } },
  { user: [{ id: '123' }] },
  { user: 'id' },
  // The literal key decides alone, whatever its value.
  { 'user.id': 'other', user: { id: '123' } },
  { 'user.id': null, user: { id: '123' } },
  { 'user.id': '123', user: { id: 'other' } },
  { 'http.response.status_code': 500 },
  { 'http.response.status_code': '500' },
  { 'http.response.status_code': 200, http: { response: { status_code: 500 } } },
  { http: { response: { status_code: 500 } } },
  { http: { 'response.status_code': '500' } },
  { 'http.response': { status_code: 500 } },
  { 'http.response': { status_code: 404 }, http: { response: { status_code: 500 } } },
  { plain: 'x', number: 1.5, flag: false },
  { plain: 'X', number: '1.5', flag: 'false' },
  { plain: { nested: 'x' } },
  { 'città': 'Perù', '名前': '値', emoji: '\u{1F600}\u{1F1EE}\u{1F1F9}' },
  { 'città': 'Peru\u0300' },
  { body: LONG },
  { body: `${LONG}!` },
  { "q'uote\"": `it's "quoted"`, 'back\\slash': 'a\\b', 'tab\tkey': 'line\nbreak\ttab\r', '%_*': '100%_*' },
  { 'a=b': 'c', a: 'b=c', 'a:b': 'c|d', 'sp ace': 'two  spaces' },
  { $dollar: 'x', 'mon$go': 'y', 'x.$y': 'z' },
  { '': 'empty key', '.': 'dot', 'a..b': 'dots', 'a.': 'end' },
  { resource: { 'service.name': 'inner' } },
];

/** Resource attributes of the same spans: the documents in reverse. */
const resourceOf = (i: number): Attributes => DOCS[DOCS.length - 1 - i];
const idOf = (i: number): string => `as-${String(i).padStart(3, '0')}`;

const span = (projectId: string, i: number): SpanRecord => {
  const time = new Date(BASE + i * 90_000);
  return {
    time,
    startTime: time,
    endTime: new Date(time.getTime() + 10),
    durationMs: 10,
    spanId: `${projectId.slice(-2)}-${idOf(i)}`,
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

const SEARCHES: [key: string, values: string[]][] = [
  ['user.id', ['123', '0123', '123.0', ' 123', 'u-123', 'U-123', '123.5', '-7', '0', '-0', '', 'true', 'false', 'null', '1e2', '{"id":"123"}', '9007199254740991', 'nobody']],
  ['user', ['id', '123']],
  ['http.response.status_code', ['500', '200', '404', '500.0']],
  ['plain', ['x', 'X']],
  ['number', ['1.5', '1.50']],
  ['flag', ['false']],
  ['città', ['Perù', 'Peru\u0300', 'peru']],
  ['名前', ['値']],
  ['emoji', ['\u{1F600}\u{1F1EE}\u{1F1F9}', '\u{1F600}']],
  ['body', [LONG, `${LONG}!`, 'long']],
  ["q'uote\"", [`it's "quoted"`]],
  ['back\\slash', ['a\\b', 'a\\\\b']],
  ['tab\tkey', ['line\nbreak\ttab\r']],
  ['%_*', ['100%_*', '100%']],
  ['a=b', ['c']],
  ['a', ['b=c']],
  ['a:b', ['c|d']],
  ['sp ace', ['two  spaces', 'two spaces']],
  ['$dollar', ['x']],
  ['mon$go', ['y']],
  ['x.$y', ['z']],
  ['.', ['dot']],
  ['a..b', ['dots']],
  ['a.', ['end']],
  ['resource.service.name', ['inner']],
  ['missing', ['x']],
  ['missing.key.of.many.segments.that.is.not.there', ['x']],
];

function matches(f: MetadataFilter, i: number): boolean {
  const isResource = f.key.startsWith('resource.') && f.key.length > 'resource.'.length;
  const value = resolveMetadataPath(isResource ? resourceOf(i) : DOCS[i], isResource ? f.key.slice('resource.'.length) : f.key);
  const text = (value === undefined ? undefined : metadataValueText(value)) ?? null;
  switch (f.op) {
    case 'equals': return text !== null && text === f.value;
    case 'in': return text !== null && f.values!.includes(text);
    case 'not_equals': return value === undefined ? f.include_missing : text !== f.value;
    case 'not_in': return value === undefined ? f.include_missing : text === null || !f.values!.includes(text);
    case 'exists': return value !== undefined;
    case 'not_exists': return value === undefined;
    case 'contains': return text !== null && text.toLowerCase().includes(f.value!.toLowerCase());
    default: return false;
  }
}

export function describeAttributeSearchConformance(ctx: ConformanceContext): void {
  describe('attribute search', () => {
    let seeded: Promise<void> | null = null;
    const seed = (): Promise<void> => {
      seeded ??= (async () => {
        const spans = DOCS.map((_, i) => span(P1, i));
        // The same trace ids and attributes in another project.
        const others = DOCS.map((_, i) => span(P2, i));
        for (const list of [spans, others]) {
          const result = await ctx.subject().ingestSpans(list);
          expect(result.failed).toBe(0);
          for (const s of list) {
            await ctx.subject().upsertTrace({
              traceId: s.traceId, projectId: s.projectId, serviceName: 'api', rootServiceName: 'api', rootOperationName: 'op',
              startTime: s.startTime, endTime: s.endTime, durationMs: 10, spanCount: 1, error: false,
            });
          }
        }
      })();
      return seeded;
    };

    /** The filters answered by span list, trace list and trace page alike, as the resolver answers them. */
    const check = async (filters: MetadataFilter[]): Promise<void> => {
      await seed();
      const label = JSON.stringify(filters).slice(0, 200);
      const scope = { projectId: P1, ...RANGE, attributeFilters: filters, limit: 100 };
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
      expect(page.hasMore, label).toBe(expected.length > 2);
    };

    const both = (key: string): string[] => (key.startsWith('resource.') ? [key] : [key, `resource.${key}`]);

    /** One check per filter, some at a time: hundreds of reads, slow one by one on a busy server. */
    const checkEach = async (filters: MetadataFilter[]): Promise<void> => {
      await seed();
      for (let i = 0; i < filters.length; i += 6) await Promise.all(filters.slice(i, i + 6).map((f) => check([f])));
    };

    it('AS01 equals', async () => {
      await checkEach(SEARCHES.flatMap(([key, values]) => both(key).flatMap((k) =>
        values.map((value): MetadataFilter => ({ key: k, op: 'equals', value, include_missing: false })))));
    }, slow(120_000));

    it('AS02 in', async () => {
      await checkEach([
        ...SEARCHES.flatMap(([key, values]) => both(key).map((k): MetadataFilter => ({ key: k, op: 'in', values: [...values, 'x'], include_missing: false }))),
        { key: 'user.id', op: 'in', values: [...Array.from({ length: 300 }, (_, i) => `v${i}`), '123'], include_missing: false },
      ]);
    }, slow(120_000));

    it('AS03 not_equals, not_in, exists, not_exists', async () => {
      await checkEach(SEARCHES.flatMap(([key, values]) => both(key).flatMap((k): MetadataFilter[] => [
        ...[true, false].flatMap((include_missing): MetadataFilter[] => [
          { key: k, op: 'not_equals', value: values[0], include_missing },
          { key: k, op: 'not_in', values, include_missing },
        ]),
        { key: k, op: 'exists', include_missing: false },
        { key: k, op: 'not_exists', include_missing: true },
      ])));
    }, slow(120_000));

    it('AS04 contains', async () => {
      const searches = [['user.id', '12'], ['user.id', 'u-'], ['user.id', 'RU'], ['http.response.status_code', '0'], ['body', 'LONG LONG'], ['%_*', '%_'], ['名前', '値']];
      await checkEach(searches.flatMap(([key, value]) => both(key).map((k): MetadataFilter => ({ key: k, op: 'contains', value, include_missing: false }))));
    }, slow(60_000));

    it('AS05 several filters apply to one span', async () => {
      const eq = (key: string, value: string): MetadataFilter => ({ key, op: 'equals', value, include_missing: false });
      await check([eq('plain', 'x'), eq('number', '1.5')]);
      await check([eq('plain', 'x'), eq('number', '1.6')]);
      await check([eq('user.id', '123'), { key: 'user', op: 'not_exists', include_missing: true }]);
      await check([eq('user.id', '123'), { key: 'resource.user.id', op: 'exists', include_missing: false }]);
      await check([eq('user.id', '123'), { key: 'user.id', op: 'in', values: ['123', 'x'], include_missing: false }]);
    });

    it('AS06 a range that cuts the days, and project lists', async () => {
      await seed();
      const attributeFilters: MetadataFilter[] = [{ key: 'user.id', op: 'equals', value: '123', include_missing: false }];
      const hits = DOCS.map((_, i) => i).filter((i) => matches(attributeFilters[0], i));
      for (const [fromIndex, toIndex] of [[0, 1], [1, 1], [2, 25], [26, 34], [34, 60]]) {
        const range = { from: new Date(BASE + fromIndex * 90_000), to: new Date(BASE + toIndex * 90_000) };
        const inRange = hits.filter((i) => i >= fromIndex && i <= toIndex);
        const one = await ctx.subject().querySpans({ projectId: P1, ...range, attributeFilters, limit: 100 });
        expect(one.spans.map((s) => s.traceId)).toEqual(inRange.map(idOf));
        const two = await ctx.subject().queryTraces({ projectId: [P1, P2], ...range, attributeFilters, limit: 100 });
        expect(two.total).toBe(inRange.length * 2);
      }
    });
  });
}
