// Trace root filters and trace facets conformance (1.9 trace list).
// `rootServiceName` matches the root service of the trace summary, or the
// trace's own service while the root span was not seen; `operationExact`
// matches the root operation of the summary exactly (never a pattern, never
// a list split). getTraceFacets counts status, root services and root
// operations, each over the traces matching every filter except its own,
// ordered by count desc then byte order and cut to `limit` (default 20,
// clamped to 1..100). Projects are this suite's own; the seed is written
// once, lazily, by the first case that runs.

import { describe, expect, it } from 'vitest';
import type { SpanRecord, TraceFacetParams, TraceFacets, TraceQueryParams, TraceRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';

const BASE = Date.UTC(2026, 0, 9, 10, 0, 0);
const at = (ms: number): Date => new Date(BASE + ms);
const project = (n: number): string => `00000000-0000-4000-8000-0000000f${String(100 + n).padStart(4, '0')}`;

const P1 = project(1);
const P2 = project(2);
const P3 = project(3);
const P4 = project(4);
const P5 = project(5);
const ORG = '00000000-0000-4000-8000-0000000f0f01';
const OTHER_ORG = '00000000-0000-4000-8000-0000000f0f02';

/** Every seeded trace starts inside this 2 hour window. */
const WINDOW = { from: at(0), to: at(2 * 3_600_000) };

const SPECIAL_OP = 'GET /a?b=c&d#e,f "q" 100%_';
const UNICODE_SERVICE = 'données 服务';
const UNICODE_OP = 'GET /café/✓';

let minute = 0;
function trace(
  projectId: string,
  traceId: string,
  serviceName: string,
  root: { service?: string; operation?: string },
  error: boolean,
  durationMs: number,
): TraceRecord {
  const start = at(++minute * 30_000);
  return {
    traceId,
    organizationId: ORG,
    projectId,
    serviceName,
    ...(root.service !== undefined ? { rootServiceName: root.service } : {}),
    ...(root.operation !== undefined ? { rootOperationName: root.operation } : {}),
    startTime: start,
    endTime: new Date(start.getTime() + durationMs),
    durationMs,
    spanCount: 1,
    error,
  };
}

const P1_TRACES: TraceRecord[] = [
  trace(P1, 'tfa-a1', 'api', { service: 'api', operation: 'GET /users' }, false, 100),
  trace(P1, 'tfa-a2', 'api', { service: 'api', operation: 'GET /users' }, true, 300),
  trace(P1, 'tfa-a3', 'api', { service: 'api', operation: 'POST /orders' }, false, 50),
  trace(P1, 'tfa-a4', 'worker', { service: 'worker', operation: 'job run' }, true, 2000),
  trace(P1, 'tfa-a5', 'worker', { service: 'worker', operation: 'job run' }, false, 20),
  trace(P1, 'tfa-a6', 'web', { service: 'web', operation: 'GET /users' }, false, 10),
  trace(P1, 'tfa-a7', 'api', {}, false, 5),
  trace(P1, 'tfa-a8', 'worker', { service: 'api', operation: 'GET /users' }, false, 70),
];

const P2_TRACES: TraceRecord[] = [trace(P2, 'tfa-b1', 'api', { service: 'api', operation: 'GET /users' }, false, 40)];

const P3_TRACES: TraceRecord[] = Array.from({ length: 120 }, (_, i) => {
  const n = String(i + 1).padStart(3, '0');
  return trace(P3, `tfa-c${n}`, 'api', { service: 'api', operation: `op-${n}` }, false, 10);
});

const P4_TRACES: TraceRecord[] = [
  trace(P4, 'tfa-d1', 'api', { service: 'api', operation: SPECIAL_OP }, false, 10),
  trace(P4, 'tfa-d2', 'a,b', { service: 'a,b', operation: 'x' }, false, 10),
  trace(P4, 'tfa-d3', UNICODE_SERVICE, { service: UNICODE_SERVICE, operation: UNICODE_OP }, false, 10),
  trace(P4, 'tfa-d4', 'GET /a', { service: 'a', operation: 'GET /a' }, false, 10),
];

/** Equal counts whose byte order differs from a locale order. */
const P5_TRACES: TraceRecord[] = [
  trace(P5, 'tfa-e1', 'alpha', { service: 'alpha', operation: 'beta' }, false, 10),
  trace(P5, 'tfa-e2', 'Zeta', { service: 'Zeta', operation: 'Beta' }, false, 10),
  trace(P5, 'tfa-e3', 'école', { service: 'école', operation: '_beta' }, false, 10),
];

const A1_SPAN: SpanRecord = {
  time: P1_TRACES[0].startTime,
  spanId: 'tfa-a1-db',
  traceId: 'tfa-a1',
  projectId: P1,
  organizationId: ORG,
  serviceName: 'api',
  operationName: 'db.query',
  startTime: P1_TRACES[0].startTime,
  endTime: new Date(P1_TRACES[0].startTime.getTime() + 20),
  durationMs: 20,
  kind: 'CLIENT',
  statusCode: 'OK',
  parentSpanId: 'tfa-a1-root',
};

const v = (value: string, count: number) => ({ value, count });

export function describeTraceFacetsConformance(ctx: ConformanceContext): void {
  describe('trace root filters and facets', () => {
    let seeded: Promise<void> | null = null;
    const seed = (): Promise<void> => {
      seeded ??= (async () => {
        await ctx.subject().upsertTraces(structuredClone([...P1_TRACES, ...P2_TRACES, ...P3_TRACES, ...P4_TRACES, ...P5_TRACES]));
        const spans = await ctx.subject().ingestSpans([structuredClone(A1_SPAN)]);
        if (spans.failed > 0) throw new Error(`Seeding trace facet spans failed: ${JSON.stringify(spans.errors ?? [])}`);
      })();
      return seeded;
    };

    const ids = async (params: Partial<TraceQueryParams>): Promise<string[]> => {
      await seed();
      const result = await ctx.subject().queryTraces({ projectId: P1, ...WINDOW, limit: 1000, ...params } as TraceQueryParams);
      expect(result.total, 'total equals the number of returned traces').toBe(result.traces.length);
      return result.traces.map((t) => t.traceId).sort();
    };

    const facets = async (params: Partial<TraceFacetParams> = {}): Promise<TraceFacets> => {
      await seed();
      return ctx.subject().getTraceFacets({ projectId: P1, ...WINDOW, ...params } as TraceFacetParams);
    };

    const P1_FACETS: TraceFacets = {
      status: { error: 2, ok: 6 },
      services: [v('api', 5), v('worker', 2), v('web', 1)],
      operations: [v('GET /users', 4), v('job run', 2), v('POST /orders', 1)],
    };

    it('TFA01 rootServiceName matches the root service, or the own service when the root is unknown', async () => {
      expect(await ids({ rootServiceName: 'api' })).toEqual(['tfa-a1', 'tfa-a2', 'tfa-a3', 'tfa-a7', 'tfa-a8']);
      expect(await ids({ rootServiceName: ['web', 'worker'] })).toEqual(['tfa-a4', 'tfa-a5', 'tfa-a6']);
      expect(await ids({ rootServiceName: 'worker', serviceName: 'worker' })).toEqual(['tfa-a4', 'tfa-a5']);
      expect(await ids({ rootServiceName: 'missing' })).toEqual([]);
    });

    it('TFA02 operationExact matches the root operation exactly, special characters included', async () => {
      expect(await ids({ operationExact: 'GET /users' })).toEqual(['tfa-a1', 'tfa-a2', 'tfa-a6', 'tfa-a8']);
      for (const op of ['GET /user', 'GET /users%', 'GET', 'GET /USERS', 'db.query']) {
        expect(await ids({ operationExact: op }), op).toEqual([]);
      }
      expect(await ids({ projectId: P4, operationExact: SPECIAL_OP })).toEqual(['tfa-d1']);
      expect(await ids({ projectId: P4, operationExact: 'GET /a%' })).toEqual([]);
      expect(await ids({ projectId: P4, operationExact: 'GET /a_' })).toEqual([]);
      expect(await ids({ projectId: P4, operationExact: 'GET /a' })).toEqual(['tfa-d4']);
      expect(await ids({ projectId: P4, operationExact: UNICODE_OP })).toEqual(['tfa-d3']);
      expect(await ids({ projectId: P4, rootServiceName: 'a,b' })).toEqual(['tfa-d2']);
      expect(await ids({ projectId: P4, rootServiceName: ['a', 'b'] })).toEqual(['tfa-d4']);
      expect(await ids({ projectId: P4, rootServiceName: UNICODE_SERVICE })).toEqual(['tfa-d3']);
      expect(await ids({ projectId: P4, rootServiceName: "a' OR '1'='1" })).toEqual([]);

      const p4 = await facets({ projectId: P4 });
      expect(p4.services).toEqual([v('a', 1), v('a,b', 1), v('api', 1), v(UNICODE_SERVICE, 1)]);
      expect(p4.operations).toEqual([v('GET /a', 1), v(SPECIAL_OP, 1), v(UNICODE_OP, 1), v('x', 1)]);
    });

    it('TFA03 unfiltered facets count status, root services and root operations', async () => {
      expect(await facets()).toEqual(P1_FACETS);
    });

    it('TFA04 a facet ignores its own filter and applies the others', async () => {
      expect(await facets({ rootServiceName: 'worker' })).toEqual({
        status: { error: 1, ok: 1 },
        services: P1_FACETS.services,
        operations: [v('job run', 2)],
      });
      // The legacy trace-level serviceName is also ignored by the services facet.
      expect((await facets({ serviceName: 'worker' })).services).toEqual(P1_FACETS.services);
      expect(await facets({ error: true })).toEqual({
        status: P1_FACETS.status,
        services: [v('api', 1), v('worker', 1)],
        operations: [v('GET /users', 1), v('job run', 1)],
      });
      expect(await facets({ operationExact: 'GET /users' })).toEqual({
        status: { error: 1, ok: 3 },
        services: [v('api', 3), v('web', 1)],
        operations: P1_FACETS.operations,
      });
    });

    it('TFA05 span match, durations and the time range apply to every facet', async () => {
      expect(await facets({ operation: 'db.query' })).toEqual({
        status: { error: 0, ok: 1 },
        services: [v('api', 1)],
        operations: [v('GET /users', 1)],
      });
      expect(await facets({ minDurationMs: 100 })).toEqual({
        status: { error: 2, ok: 1 },
        services: [v('api', 2), v('worker', 1)],
        operations: [v('GET /users', 2), v('job run', 1)],
      });
      expect(await facets({ maxDurationMs: 10 })).toEqual({
        status: { error: 0, ok: 2 },
        services: [v('api', 1), v('web', 1)],
        operations: [v('GET /users', 1)],
      });
    });

    it('TFA06 limit defaults to 20 and is clamped to 1..100', async () => {
      expect((await facets({ limit: 1 })).services).toEqual([v('api', 5)]);
      const opNames = (n: number) => Array.from({ length: n }, (_, i) => v(`op-${String(i + 1).padStart(3, '0')}`, 1));
      const p3 = await facets({ projectId: P3 });
      expect(p3.operations).toEqual(opNames(20));
      expect(p3.status).toEqual({ error: 0, ok: 120 });
      expect(p3.services).toEqual([v('api', 120)]);
      expect((await facets({ projectId: P3, limit: 100_000 })).operations).toEqual(opNames(100));
      expect((await facets({ projectId: P3, limit: 0 })).operations).toEqual(opNames(1));
    });

    it('TFA07 facets are scoped to the projects and the organization', async () => {
      expect(await facets({ projectId: P2 })).toEqual({
        status: { error: 0, ok: 1 },
        services: [v('api', 1)],
        operations: [v('GET /users', 1)],
      });
      expect(await facets({ projectId: [P1, P2] })).toEqual({
        status: { error: 2, ok: 7 },
        services: [v('api', 6), v('worker', 2), v('web', 1)],
        operations: [v('GET /users', 5), v('job run', 2), v('POST /orders', 1)],
      });
      expect(await facets({ organizationId: ORG })).toEqual(P1_FACETS);
      expect(await facets({ organizationId: OTHER_ORG })).toEqual({ status: { error: 0, ok: 0 }, services: [], operations: [] });
    });

    it('TFA08 an empty range gives zeros and empty lists', async () => {
      const empty = { status: { error: 0, ok: 0 }, services: [], operations: [] };
      expect(await facets({ from: at(-7_200_000), to: at(-3_600_000) })).toEqual(empty);
      expect(await facets({ projectId: '00000000-0000-4000-8000-0000000f01ff' })).toEqual(empty);
    });

    it('TFA10 limit cuts the value lists, never the status counts', async () => {
      expect(await facets({ limit: 1 })).toEqual({ status: { error: 2, ok: 6 }, services: [v('api', 5)], operations: [v('GET /users', 4)] });
    });

    it('TFA09 equal counts are ordered by byte order, not locale order', async () => {
      const p5 = await facets({ projectId: P5 });
      expect(p5.services).toEqual([v('Zeta', 1), v('alpha', 1), v('école', 1)]);
      expect(p5.operations).toEqual([v('Beta', 1), v('_beta', 1), v('beta', 1)]);
    });
  });
}
