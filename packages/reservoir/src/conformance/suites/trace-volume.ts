// Trace volume conformance (1.9 trace list). getTraceVolume counts traces per
// time bucket with the number of errors: traces are selected on `start_time`
// inside `[from, to]` (both ends inclusive) and every trace filter applies
// together. Bucket starts are multiples of `bucketSeconds` since the Unix
// epoch (UTC), a trace belongs to the half-open interval
// `[start, start + bucketSeconds)`, so a trace exactly on a boundary opens the
// next bucket. Only non-empty buckets are returned, ascending. Projects are
// this suite's own; the seed is written once, lazily, by the first case.

import { describe, expect, it } from 'vitest';
import type { SpanRecord, TraceRecord, TraceVolumeBucket, TraceVolumeParams } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const DAY = Date.UTC(2026, 0, 9, 0, 0, 0);
/** `hh:mm:ss.mmm` of the seeded day, in UTC. */
const t = (h: number, m = 0, s = 0, ms = 0): Date => new Date(DAY + ((h * 60 + m) * 60 + s) * 1000 + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(200 + n).padStart(4, '0')}`;

const P1 = project(1);
const P2 = project(2);
const P3 = project(3);
const ORG = '00000000-0000-4000-8000-0000000f0f11';
const OTHER_ORG = '00000000-0000-4000-8000-0000000f0f12';

const SPECIAL_OP = 'GET /a?b=c&d#e,f "q" 100%_';

function trace(
  projectId: string,
  traceId: string,
  start: Date,
  service: string,
  operation: string,
  error: boolean,
  durationMs: number,
): TraceRecord {
  return {
    traceId,
    organizationId: ORG,
    projectId,
    serviceName: service,
    rootServiceName: service,
    rootOperationName: operation,
    startTime: start,
    endTime: new Date(start.getTime() + durationMs),
    durationMs,
    spanCount: 1,
    error,
  };
}

const P1_TRACES: TraceRecord[] = [
  trace(P1, 'tvo-a1', t(10, 0, 0, 0), 'api', 'GET /users', false, 100),
  trace(P1, 'tvo-a2', t(10, 20), 'api', 'GET /users', true, 300),
  trace(P1, 'tvo-a3', t(10, 59, 59, 999), 'worker', 'job run', false, 50),
  trace(P1, 'tvo-a4', t(11, 0, 0, 0), 'api', 'POST /orders', true, 2000),
  trace(P1, 'tvo-a5', t(11, 7), 'web', 'GET /users', false, 10),
  trace(P1, 'tvo-a6', t(13, 30), 'worker', 'job run', true, 20),
  trace(P1, 'tvo-a7', t(10, 3, 30), 'api', 'GET /users', false, 5),
];

const P2_TRACES: TraceRecord[] = [
  trace(P2, 'tvo-b1', t(10, 10), 'api', 'GET /users', true, 40),
  trace(P2, 'tvo-b2', t(11, 30), 'api', 'GET /users', false, 40),
];

const P3_TRACES: TraceRecord[] = [
  trace(P3, 'tvo-c1', t(10, 1), 'api', SPECIAL_OP, false, 10),
  trace(P3, 'tvo-c2', t(10, 2), 'api', 'GET /a', false, 10),
  trace(P3, 'tvo-c3', t(10, 3), 'api', 'GET /ab', false, 10),
];

const dbSpan = (traceId: string, start: Date): SpanRecord => ({
  time: start,
  spanId: `${traceId}-db`,
  traceId,
  projectId: P1,
  organizationId: ORG,
  serviceName: 'api',
  operationName: 'db.query',
  startTime: start,
  endTime: new Date(start.getTime() + 5),
  durationMs: 5,
  kind: 'CLIENT',
  statusCode: 'OK',
  parentSpanId: `${traceId}-root`,
});

const bucket = (time: Date, total: number, errors: number): TraceVolumeBucket => ({ time, total, errors });
const HOUR = 3600;

export function describeTraceVolumeConformance(ctx: ConformanceContext): void {
  describe('trace volume', () => {
    let seeded: Promise<void> | null = null;
    const seed = (): Promise<void> => {
      seeded ??= (async () => {
        await ctx.subject().upsertTraces(structuredClone([...P1_TRACES, ...P2_TRACES, ...P3_TRACES]));
        const spans = await ctx
          .subject()
          .ingestSpans([dbSpan('tvo-a2', P1_TRACES[1].startTime), dbSpan('tvo-a5', P1_TRACES[4].startTime)]);
        if (spans.failed > 0) throw new Error(`Seeding trace volume spans failed: ${JSON.stringify(spans.errors ?? [])}`);
      })();
      return seeded;
    };

    const volume = async (params: Partial<TraceVolumeParams> = {}): Promise<TraceVolumeBucket[]> => {
      await seed();
      return ctx.subject().getTraceVolume({
        projectId: P1,
        from: t(10),
        to: t(14),
        bucketSeconds: HOUR,
        ...params,
      } as TraceVolumeParams);
    };

    it('TVO01 a 3600 s bucket counts traces and errors per hour', async () => {
      expect(await volume()).toEqual([bucket(t(10), 4, 1), bucket(t(11), 2, 1), bucket(t(13), 1, 1)]);
      expect(await volume({ bucketSeconds: 86_400, from: t(0), to: t(23, 59, 59) })).toEqual([bucket(t(0), 7, 3)]);
    });

    it('TVO02 buckets start at epoch multiples, not at from, and empty buckets are left out', async () => {
      // from is inside the 10:00 bucket: a7 (10:03:30) lands in the bucket that starts before from.
      expect(await volume({ bucketSeconds: 300, from: t(10, 3), to: t(11, 10) })).toEqual([
        bucket(t(10, 0), 1, 0),
        bucket(t(10, 20), 1, 1),
        bucket(t(10, 55), 1, 0),
        bucket(t(11, 0), 1, 1),
        bucket(t(11, 5), 1, 0),
      ]);
      // from at 10:30 is not on a 1 h boundary either: the hour is still the epoch hour.
      expect(await volume({ from: t(10, 30), to: t(14) })).toEqual([bucket(t(10), 1, 0), bucket(t(11), 2, 1), bucket(t(13), 1, 1)]);
      // 7 200 s buckets are aligned to the epoch, not to from.
      expect(await volume({ bucketSeconds: 7_200, from: t(10, 30), to: t(14) })).toEqual([bucket(t(10), 3, 1), bucket(t(12), 1, 1)]);
    });

    it('TVO03 every filter narrows the series and several combine with AND', async () => {
      expect(await volume({ error: true })).toEqual([bucket(t(10), 1, 1), bucket(t(11), 1, 1), bucket(t(13), 1, 1)]);
      expect(await volume({ error: false })).toEqual([bucket(t(10), 3, 0), bucket(t(11), 1, 0)]);
      expect(await volume({ rootServiceName: 'api' })).toEqual([bucket(t(10), 3, 1), bucket(t(11), 1, 1)]);
      expect(await volume({ rootServiceName: ['web', 'worker'] })).toEqual([bucket(t(10), 1, 0), bucket(t(11), 1, 0), bucket(t(13), 1, 1)]);
      expect(await volume({ operationExact: 'GET /users' })).toEqual([bucket(t(10), 3, 1), bucket(t(11), 1, 0)]);
      expect(await volume({ minDurationMs: 100 })).toEqual([bucket(t(10), 2, 1), bucket(t(11), 1, 1)]);
      expect(await volume({ maxDurationMs: 20 })).toEqual([bucket(t(10), 1, 0), bucket(t(11), 1, 0), bucket(t(13), 1, 1)]);
      expect(await volume({ operation: 'db.query' })).toEqual([bucket(t(10), 1, 1), bucket(t(11), 1, 0)]);
      expect(await volume({ operation: 'missing' })).toEqual([]);
      expect(await volume({ rootServiceName: 'api', operationExact: 'GET /users', minDurationMs: 100, error: false })).toEqual([
        bucket(t(10), 1, 0),
      ]);
      expect(await volume({ rootServiceName: 'api', operation: 'db.query', error: true })).toEqual([bucket(t(10), 1, 1)]);
    });

    it('TVO04 a trace exactly on from and one exactly on to are both counted', async () => {
      expect(await volume({ from: t(10), to: t(10) })).toEqual([bucket(t(10), 1, 0)]);
      expect(await volume({ from: t(11), to: t(11, 7) })).toEqual([bucket(t(11), 2, 1)]);
      expect(await volume({ from: t(10), to: t(10, 59, 59, 999) })).toEqual([bucket(t(10), 4, 1)]);
      // 10:59:59.999 is in the 10:00 bucket, 11:00:00.000 opens the 11:00 one.
      expect(await volume({ from: t(10, 59, 59, 999), to: t(11) })).toEqual([bucket(t(10), 1, 0), bucket(t(11), 1, 1)]);
      expect(await volume({ from: t(10, 0, 0, 1), to: t(10, 20, 0, 0) })).toEqual([bucket(t(10), 2, 1)]);
    });

    it('TVO05 projects are isolated and a project list adds up', async () => {
      expect(await volume({ projectId: P2 })).toEqual([bucket(t(10), 1, 1), bucket(t(11), 1, 0)]);
      expect(await volume({ projectId: [P1, P2] })).toEqual([bucket(t(10), 5, 2), bucket(t(11), 3, 1), bucket(t(13), 1, 1)]);
      expect(await volume({ organizationId: ORG })).toEqual([bucket(t(10), 4, 1), bucket(t(11), 2, 1), bucket(t(13), 1, 1)]);
      expect(await volume({ organizationId: OTHER_ORG })).toEqual([]);
    });

    it('TVO06 an empty range returns an empty list', async () => {
      expect(await volume({ from: t(15), to: t(16) })).toEqual([]);
      expect(await volume({ from: t(8), to: t(9) })).toEqual([]);
      expect(await volume({ projectId: '00000000-0000-4000-8000-0000000f02ff' })).toEqual([]);
    });

    it('TVO07 the root operation filter matches exactly, special characters included', async () => {
      const ops = async (operationExact: string) => volume({ projectId: P3, operationExact });
      expect(await ops(SPECIAL_OP)).toEqual([bucket(t(10), 1, 0)]);
      expect(await ops('GET /a')).toEqual([bucket(t(10), 1, 0)]);
      for (const op of ['GET /a%', 'GET /a_', 'GET /', 'GET /A']) expect(await ops(op), op).toEqual([]);
      expect(await volume({ projectId: P3 })).toEqual([bucket(t(10), 3, 0)]);
    });
  });
}
