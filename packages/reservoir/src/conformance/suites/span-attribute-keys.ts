// getSpanAttributeKeys conformance (span analytics 1.9): the attribute and
// resource keys of the newest 2,000 matching spans by `time`. A top-level key
// counts as itself unless its value is an object, whose children count as
// `parent.child`; one count per span, source and key; count desc, then key
// byte order, then `span` before `resource`, at most `limit` (200). Every case
// reads its own projects.

import { describe, expect, it } from 'vitest';
import { SPAN_ATTRIBUTE_KEYS_MAX, SPAN_ATTRIBUTE_KEYS_SAMPLE } from '../../core/constants.js';
import type { SpanAttributeKey, SpanAttributeKeysParams, SpanRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const BASE = Date.UTC(2026, 0, 11, 10, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(700 + n).padStart(4, '0')}`;

const P1 = project(1);
const P2 = project(2);
const P3 = project(3);
const P4 = project(4);
const P5 = project(5);
const RANGE = { from: at(0), to: at(3_600_000) };

function span(projectId: string, spanId: string, offsetMs: number, extra: Partial<SpanRecord>): SpanRecord {
  return {
    time: at(offsetMs),
    spanId,
    traceId: `t-${spanId}`,
    projectId,
    serviceName: 'api',
    operationName: 'GET /a',
    startTime: at(offsetMs),
    endTime: at(offsetMs + 5),
    durationMs: 5,
    kind: 'SERVER',
    statusCode: 'OK',
    ...extra,
  };
}

const keyName = (i: number): string => `k${String(i).padStart(3, '0')}`;

const SPANS: SpanRecord[] = [
  span(P1, 'k1', 1_000, {
    attributes: { 'http.route': '/a', 'http.method': 'GET', db: { system: 'pg' } },
    resourceAttributes: { 'service.version': '1' },
  }),
  span(P1, 'k2', 2_000, { attributes: { 'http.route': '/b' }, resourceAttributes: { 'service.version': '1' } }),
  span(P1, 'k3', 3_000, { serviceName: 'worker', attributes: { 'http.route': '/c', 'x.y': 1 } }),
  // 2,001 spans one millisecond apart: only the oldest has `old.key`.
  ...Array.from({ length: SPAN_ATTRIBUTE_KEYS_SAMPLE + 1 }, (_, i) =>
    span(P2, `p2-${i}`, 10_000 + i, { attributes: i === 0 ? { 'old.key': 1 } : i === 1 ? { common: 1, edge: 1 } : { common: 1 } })),
  span(P3, 'p3', 1_000, { attributes: Object.fromEntries(Array.from({ length: 250 }, (_, i) => [keyName(249 - i), i])) }),
  span(P4, 'p4-1', 1_000, {
    attributes: {
      env: 'a',
      $ref: 1,
      'a.$b.c': 2,
      // The literal key and the nested child are one key of this span.
      'dup.key': 1,
      dup: { key: 2 },
      parent: { 'child.dotted': 1, deep: { er: 1 } },
      empty: {},
      list: [{ a: 1 }],
      nothing: null,
      É: 1,
    },
    resourceAttributes: { env: 'b', host: { name: 'h' } },
  }),
  // A span without any attribute takes a slot and adds no key.
  span(P4, 'p4-2', 2_000, {}),
  // A key in both columns sorts by its own counts: more often in the resource here.
  span(P5, 'p5-1', 1_000, { attributes: { env: 'a' }, resourceAttributes: { env: 'b' } }),
  span(P5, 'p5-2', 2_000, { resourceAttributes: { env: 'b' } }),
];

const k = (key: string, source: 'span' | 'resource', count: number): SpanAttributeKey => ({ key, source, count });

export function describeSpanAttributeKeysConformance(ctx: ConformanceContext): void {
  describe('span attribute keys', () => {
    let seeded: Promise<void> | null = null;
    const keys = async (params: Partial<SpanAttributeKeysParams> = {}): Promise<SpanAttributeKey[]> => {
      seeded ??= (async () => {
        const result = await ctx.subject().ingestSpans(SPANS.map((s) => structuredClone(s)));
        expect(result.failed).toBe(0);
      })();
      await seeded;
      return ctx.subject().getSpanAttributeKeys({ projectId: P1, ...RANGE, ...params });
    };

    const P1_KEYS = [
      k('http.route', 'span', 3),
      k('service.version', 'resource', 2),
      k('db.system', 'span', 1),
      k('http.method', 'span', 1),
      k('x.y', 'span', 1),
    ];

    it('SK01 counts span and resource keys, one level of nesting', async () => {
      expect(await keys()).toEqual(P1_KEYS);
    });

    it('SK02 serviceName narrows the sample', async () => {
      expect(await keys({ serviceName: 'api' })).toEqual([
        k('http.route', 'span', 2),
        k('service.version', 'resource', 2),
        k('db.system', 'span', 1),
        k('http.method', 'span', 1),
      ]);
      expect(await keys({ serviceName: 'missing' })).toEqual([]);
    });

    it('SK03 limit cuts the list and is clamped to at least 1', async () => {
      expect(await keys({ limit: 2 })).toEqual(P1_KEYS.slice(0, 2));
      expect(await keys({ limit: 0 })).toEqual(P1_KEYS.slice(0, 1));
    });

    it('SK04 the sample is the newest 2,000 spans', async () => {
      const newest = [k('common', 'span', 2000), k('edge', 'span', 1)];
      expect(await keys({ projectId: P2 })).toEqual(newest);
      // Over several projects the newest 2,000 of all: P1 is older than every P2 span.
      expect(await keys({ projectId: [P1, P2] })).toEqual(newest);
      // The oldest span is in the sample of a range that ends earlier.
      expect(await keys({ projectId: P2, to: at(10_001) })).toEqual([
        k('common', 'span', 1), k('edge', 'span', 1), k('old.key', 'span', 1),
      ]);
    });

    it('SK05 at most 200 keys, in byte order on equal counts', async () => {
      const result = await keys({ projectId: P3 });
      expect(result).toEqual(Array.from({ length: SPAN_ATTRIBUTE_KEYS_MAX }, (_, i) => k(keyName(i), 'span', 1)));
      expect(await keys({ projectId: P3, limit: 5_000 })).toHaveLength(SPAN_ATTRIBUTE_KEYS_MAX);
    });

    it('SK06 an empty range, project isolation and a project list', async () => {
      expect(await keys({ from: at(-7_200_000), to: at(-3_600_000) })).toEqual([]);
      expect(await keys({ projectId: project(99) })).toEqual([]);
      // Both range ends are inclusive.
      expect(await keys({ from: at(2_000), to: at(3_000) })).toEqual([
        k('http.route', 'span', 2), k('service.version', 'resource', 1), k('x.y', 'span', 1),
      ]);
      expect(await keys({ projectId: [P1, P5, P1] })).toEqual([
        k('http.route', 'span', 3),
        k('env', 'resource', 2),
        k('service.version', 'resource', 2),
        k('db.system', 'span', 1),
        k('env', 'span', 1),
        k('http.method', 'span', 1),
        k('x.y', 'span', 1),
      ]);
    });

    it('SK07 dots, `$` and non-ASCII keys come back unchanged, a key of both sources appears twice', async () => {
      expect(await keys({ projectId: P4 })).toEqual([
        k('$ref', 'span', 1),
        k('a.$b.c', 'span', 1),
        k('dup.key', 'span', 1),
        k('env', 'span', 1),
        k('env', 'resource', 1),
        k('host.name', 'resource', 1),
        k('list', 'span', 1),
        k('nothing', 'span', 1),
        k('parent.child.dotted', 'span', 1),
        k('parent.deep', 'span', 1),
        k('É', 'span', 1),
      ]);
    });
  });
}
