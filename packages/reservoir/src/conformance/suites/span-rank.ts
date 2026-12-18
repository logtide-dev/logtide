// getSpanDurationRank conformance (span analytics 1.9): exact counts of the
// spans of one service and operation below and at a duration, over every kind
// and status, with an inclusive range on `time`, scoped by project. Every case
// reads its own projects.

import { describe, expect, it } from 'vitest';
import type { SpanDurationRank, SpanDurationRankParams, SpanRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const BASE = Date.UTC(2026, 0, 10, 10, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(600 + n).padStart(4, '0')}`;

const P1 = project(1);
const P2 = project(2);
const RANGE = { from: at(0), to: at(4_000) };
const SPECIAL_OP = `GET /100%_a?q='x'&r="y"\\z`;

let seq = 0;
function span(projectId: string, offsetMs: number, durationMs: number, extra: Partial<SpanRecord> = {}): SpanRecord {
  const id = `sr-${++seq}`;
  return {
    time: at(offsetMs),
    spanId: id,
    traceId: `t-${id}`,
    projectId,
    serviceName: 's',
    operationName: 'o',
    startTime: at(offsetMs),
    endTime: at(offsetMs + durationMs),
    durationMs,
    kind: 'SERVER',
    statusCode: 'OK',
    ...extra,
  };
}

const SPANS: SpanRecord[] = [
  // Exactly on `from` and `to`, with one span in between of another kind and status.
  span(P1, 0, 10),
  span(P1, 1_000, 20),
  span(P1, 2_000, 20, { kind: 'CLIENT' }),
  span(P1, 3_000, 30, { statusCode: 'ERROR' }),
  span(P1, 4_000, 40),
  span(P1, 2_000, 20, { operationName: 'other' }),
  span(P1, 2_000, 20, { serviceName: 't' }),
  // One millisecond outside each end.
  span(P1, -1, 20),
  span(P1, 4_001, 20),
  // Names a pattern match of SPECIAL_OP would also accept.
  span(P1, 1_000, 5, { operationName: SPECIAL_OP }),
  span(P1, 1_000, 6, { operationName: SPECIAL_OP.replaceAll('%', 'zz') }),
  span(P1, 1_000, 7, { operationName: SPECIAL_OP.replaceAll('_', 'b') }),
  span(P2, 1_000, 20),
  span(P2, 1_000, 50),
];

export function describeSpanRankConformance(ctx: ConformanceContext): void {
  describe('span rank', () => {
    let seeded: Promise<void> | null = null;
    const rank = async (durationMs: number, params: Partial<SpanDurationRankParams> = {}): Promise<SpanDurationRank> => {
      seeded ??= (async () => {
        const result = await ctx.subject().ingestSpans(SPANS.map((s) => structuredClone(s)));
        expect(result.failed).toBe(0);
      })();
      await seeded;
      return ctx.subject().getSpanDurationRank({ projectId: P1, serviceName: 's', operationName: 'o', ...RANGE, durationMs, ...params });
    };

    it('SR01 a tie is counted as equal', async () => {
      expect(await rank(20)).toEqual({ below: 1, equal: 2, total: 5 });
    });

    it('SR02 the minimum has nothing below', async () => {
      expect(await rank(10)).toEqual({ below: 0, equal: 1, total: 5 });
    });

    it('SR03 the maximum has every other span below', async () => {
      expect(await rank(40)).toEqual({ below: 4, equal: 1, total: 5 });
    });

    it('SR04 a duration no span has, inside, below and above the seen ones', async () => {
      expect(await rank(25)).toEqual({ below: 3, equal: 0, total: 5 });
      expect(await rank(5)).toEqual({ below: 0, equal: 0, total: 5 });
      expect(await rank(1000)).toEqual({ below: 5, equal: 0, total: 5 });
      expect(await rank(20.5)).toEqual({ below: 3, equal: 0, total: 5 });
      expect(await rank(0)).toEqual({ below: 0, equal: 0, total: 5 });
    });

    it('SR05 another operation or service never counts', async () => {
      expect(await rank(20, { operationName: 'other' })).toEqual({ below: 0, equal: 1, total: 1 });
      expect(await rank(20, { serviceName: 't' })).toEqual({ below: 0, equal: 1, total: 1 });
    });

    it('SR06 range ends are inclusive, spans outside are ignored', async () => {
      expect(await rank(20, { from: at(1), to: at(3_999) })).toEqual({ below: 0, equal: 2, total: 3 });
      expect(await rank(20, { from: at(-1), to: at(4_001) })).toEqual({ below: 1, equal: 4, total: 7 });
    });

    it('SR07 project isolation', async () => {
      expect(await rank(20, { projectId: P2 })).toEqual({ below: 0, equal: 1, total: 2 });
    });

    it('SR08 no span gives zeros', async () => {
      const zeros = { below: 0, equal: 0, total: 0 };
      expect(await rank(20, { operationName: 'missing' })).toEqual(zeros);
      expect(await rank(20, { projectId: project(99) })).toEqual(zeros);
      expect(await rank(20, { from: at(-7_200_000), to: at(-3_600_000) })).toEqual(zeros);
    });

    it('SR09 an operation name with wildcards, quotes and a backslash matches exactly', async () => {
      expect(await rank(10, { operationName: SPECIAL_OP })).toEqual({ below: 1, equal: 0, total: 1 });
      expect(await rank(10, { operationName: '%' })).toEqual({ below: 0, equal: 0, total: 0 });
      expect(await rank(10, { operationName: '_' })).toEqual({ below: 0, equal: 0, total: 0 });
    });
  });
}
