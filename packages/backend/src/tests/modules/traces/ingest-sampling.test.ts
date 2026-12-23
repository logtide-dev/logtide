import { createRequire } from 'module';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { capabilities, quotaFlagCache } from '../../../capabilities/index.js';
import { aggregateTraces, type TransformedSpan } from '../../../modules/otlp/trace-transformer.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';
import { metering, meteringRecorder } from '../../../modules/metering/index.js';
import { runProjectHealthPass } from '../../../modules/project-health/evaluator.js';
import { updateProjectHealthSettings } from '../../../modules/project-health/settings.js';
import { projectsService } from '../../../modules/projects/service.js';
import { clearIngestProjectCache, setTraceSampleRate } from '../../../modules/projects/trace-sampling.js';
import { TracesService, type IngestSpansOptions } from '../../../modules/traces/service.js';
import { createTestApiKey, createTestContext } from '../../helpers/factories.js';

const require = createRequire(import.meta.url);
const $root = require('@opentelemetry/otlp-transformer/build/esm/generated/root.js');
const ExportTraceServiceRequest = $root.opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest;

/** A trace id whose randomness (its last 14 hex digits) is the given one. */
const traceId = (n: number, randomness: string) => n.toString(16).padStart(18, 'a') + randomness;

const KEPT = 'ffffffffffffff';
const DROPPED = '00000000000000';

let spanSeq = 0;
const nextSpanId = () => (++spanSeq).toString(16).padStart(16, '0');

describe('trace sampling at ingest', () => {
  const service = new TracesService();
  let app: any;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let apiKey: string;
  let base: number;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await meteringRecorder.flush();
    await db.deleteFrom('metering_events').execute();
    await db.deleteFrom('traces').execute();
    clearIngestProjectCache();
    ctx = await createTestContext();
    apiKey = (await createTestApiKey({ projectId: ctx.project.id })).plainKey;
    base = Date.now() - 60_000;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    quotaFlagCache.setOrgFlags(ctx.organization.id, {});
  });

  const span = (trace_id: string, extra: Partial<TransformedSpan> = {}): TransformedSpan => ({
    trace_id,
    span_id: nextSpanId(),
    service_name: 'api',
    operation_name: 'op',
    start_time: new Date(base).toISOString(),
    end_time: new Date(base + 100).toISOString(),
    duration_ms: 100,
    kind: 'SERVER',
    status_code: 'OK',
    attributes: {},
    resource_attributes: {},
    ...extra,
  });

  const ingest = (spans: TransformedSpan[], options?: IngestSpansOptions) =>
    service.ingestSpans(spans, aggregateTraces(spans), ctx.project.id, ctx.organization.id, options);

  const range = () => ({ projectId: ctx.project.id, from: new Date(base - 60_000), to: new Date(base + 120_000) });
  const storedSpans = async () => (await reservoir.querySpans({ ...range(), limit: 100 })).spans;
  /** The summaries once there are `count` of them: ClickHouse writes them in the background. */
  const storedTraces = (count: number) =>
    vi.waitFor(async () => {
      const { traces } = await reservoir.queryTraces({ ...range(), limit: 100 });
      expect(traces).toHaveLength(count);
      return traces;
    }, 10_000);

  const events = async (type: string) => {
    await meteringRecorder.flush();
    return db
      .selectFrom('metering_events')
      .select(['type', 'quantity', 'project_id', 'organization_id'])
      .where('type', '=', type)
      .where('project_id', '=', ctx.project.id)
      .execute();
  };

  const otlpSpan = (trace: string, extra: Record<string, unknown> = {}) => ({
    traceId: trace,
    spanId: nextSpanId(),
    name: 'op',
    kind: 2,
    startTimeUnixNano: `${base}000000`,
    endTimeUnixNano: `${base + 100}000000`,
    ...extra,
  });
  const otlpBody = (spans: Array<Record<string, unknown>>) => ({
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api' } }] },
        scopeSpans: [{ spans }],
      },
    ],
  });
  const postJson = (spans: Array<Record<string, unknown>>) =>
    app.inject({
      method: 'POST',
      url: '/v1/otlp/traces',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      payload: otlpBody(spans),
    });
  const postProtobuf = (spans: Array<Record<string, unknown>>) =>
    app.inject({
      method: 'POST',
      url: '/v1/otlp/traces',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/x-protobuf' },
      payload: Buffer.from(
        ExportTraceServiceRequest.encode(
          otlpBody(
            spans.map((s) => ({
              ...s,
              traceId: Buffer.from(s.traceId as string, 'hex'),
              spanId: Buffer.from(s.spanId as string, 'hex'),
              startTimeUnixNano: Number(s.startTimeUnixNano),
              endTimeUnixNano: Number(s.endTimeUnixNano),
            })),
          ),
        ).finish(),
      ),
    });

  it('IS01 stores everything as before at 100 percent', async () => {
    const write = vi.spyOn(reservoir, 'ingestSpans');
    const spans = [span(traceId(1, DROPPED)), span(traceId(2, KEPT), { trace_state: 'congo=t61rcWkgMzE' })];
    const traces = aggregateTraces(spans);
    const outcome = await service.ingestSpans(spans, traces, ctx.project.id, ctx.organization.id, {
      traceSampleRate: 100,
    });
    expect(outcome).toEqual({ stored: 2, maskingDropped: 0, storageRejected: 0, idTaken: 0, sampledOut: 0 });
    for (const record of write.mock.calls[0][0]) expect('sampleWeight' in record).toBe(false);
    expect((await storedSpans()).map((s) => s.sampleWeight)).toEqual([1, 1]);
    await storedTraces(2);
    expect(await events('ingestion.spans_sampled_out')).toHaveLength(0);
  });

  it('IS02 keeps the traces at or above the threshold with their weight', async () => {
    const ids = ['e6666666666667', 'e6666666666666', 'e6666666666666', KEPT, DROPPED].map((r, i) => traceId(i + 1, r));
    const spans = ids.flatMap((id) => [span(id), span(id)]);
    const outcome = await ingest(spans, { traceSampleRate: 10 });
    expect(outcome).toEqual({ stored: 4, maskingDropped: 0, storageRejected: 0, idTaken: 0, sampledOut: 6 });

    const stored = await storedSpans();
    expect(new Set(stored.map((s) => s.traceId))).toEqual(new Set([ids[0], ids[3]]));
    expect(stored.map((s) => s.sampleWeight)).toEqual([10, 10, 10, 10]);
    const counted = await events('ingestion.spans_sampled_out');
    expect(counted).toHaveLength(1);
    expect(Number(counted[0].quantity)).toBe(6);
    expect(counted[0].organization_id).toBe(ctx.organization.id);
  });

  it('IS03 writes summaries of kept spans only', async () => {
    const kept = traceId(2, KEPT);
    const dropped = traceId(1, DROPPED);
    await ingest([span(dropped), span(kept), span(dropped)], { traceSampleRate: 10 });
    const traces = await storedTraces(1);
    expect(traces[0]).toMatchObject({ traceId: kept, spanCount: 1 });
  });

  it('IS03b splits no summary when spans of one trace carry different rv', async () => {
    const id = traceId(1, KEPT);
    await ingest(
      [span(id, { duration_ms: 1 }), span(id, { trace_state: `ot=rv:${DROPPED}`, status_code: 'ERROR' })],
      { traceSampleRate: 50 },
    );
    const traces = await storedTraces(1);
    expect(traces[0]).toMatchObject({ spanCount: 1, error: false });
  });

  it('IS04 decides a trace the same way in every request, JSON and protobuf', async () => {
    await setTraceSampleRate(ctx.organization.id, ctx.project.id, 50);
    const kept = traceId(1, '80000000000000');
    const dropped = traceId(2, '7fffffffffffff');
    const responses = [
      await postJson([otlpSpan(kept), otlpSpan(dropped)]),
      await postProtobuf([otlpSpan(dropped), otlpSpan(kept)]),
      await postJson([otlpSpan(kept.toUpperCase()), otlpSpan(dropped.toUpperCase())]),
    ];
    for (const res of responses) expect(res.statusCode).toBe(200);
    expect([responses[0].json(), responses[2].json()]).toEqual(Array(2).fill({ partialSuccess: { rejectedSpans: 0 } }));
    // The protobuf export is answered in protobuf: nothing to say is an empty message.
    expect(responses[1].headers['content-type']).toBe('application/x-protobuf');
    expect(responses[1].rawPayload).toHaveLength(0);
    const stored = await storedSpans();
    expect(stored).toHaveLength(3);
    expect(stored.every((s) => s.traceId.toLowerCase() === kept && s.sampleWeight === 2)).toBe(true);
    const counted = await events('ingestion.spans_sampled_out');
    expect(counted.map((e) => Number(e.quantity))).toEqual([1, 1, 1]);
  });

  it('IS05 stores the weight of upstream sampling at 100 percent', async () => {
    const outcome = await ingest(
      [span(traceId(1, KEPT), { trace_state: 'ot=th:8' }), span(traceId(2, '80000000000000'), { trace_state: 'ot=th:8' })],
      { traceSampleRate: 100 },
    );
    expect(outcome).toMatchObject({ stored: 2, sampledOut: 0 });
    expect((await storedSpans()).map((s) => s.sampleWeight)).toEqual([2, 2]);
    const result = await reservoir.aggregateSpans({ ...range(), groupBy: [] });
    expect(result.groups[0]).toMatchObject({ count: 4, stored: 2, estimated: true });
    expect(await events('ingestion.spans_sampled_out')).toHaveLength(0);
  });

  it('IS05b adds no sampleWeight key for a malformed tracestate', async () => {
    const write = vi.spyOn(reservoir, 'ingestSpans');
    await ingest([span(traceId(1, KEPT), { trace_state: 'ot=th:8,ot=th:c' })], { traceSampleRate: 100 });
    expect('sampleWeight' in write.mock.calls[0][0][0]).toBe(false);
  });

  it('IS06 masks the kept spans only and stays fail-closed', async () => {
    const mask = vi.spyOn(piiMaskingService, 'maskSpanBatch');
    const spans = [
      span(traceId(1, DROPPED), { operation_name: 'dropped' }),
      span(traceId(2, KEPT), { operation_name: 'kept' }),
      span(traceId(3, KEPT), { operation_name: 'unmaskable' }),
    ];
    mask.mockImplementationOnce(async (records) => {
      expect(records.map((r: any) => r.operationName)).toEqual(['kept', 'unmaskable']);
      return [1];
    });
    const outcome = await ingest(spans, { traceSampleRate: 10 });
    expect(mask).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ stored: 1, maskingDropped: 1, storageRejected: 0, idTaken: 0, sampledOut: 1 });
    expect((await storedSpans()).map((s) => s.operationName)).toEqual(['kept']);
  });

  it('IS07 answers an export without rejected spans, also when all are sampled out', async () => {
    await setTraceSampleRate(ctx.organization.id, ctx.project.id, 10);
    const mask = vi.spyOn(piiMaskingService, 'maskSpanBatch');
    const upsert = vi.spyOn(reservoir, 'upsertTraces');
    const hasData = vi.spyOn(projectsService, 'markHasData');
    const res = await postJson([otlpSpan(traceId(1, DROPPED)), otlpSpan(traceId(2, DROPPED))]);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ partialSuccess: { rejectedSpans: 0 } });
    expect(mask).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    // Only the time of a project that already has traces is refreshed.
    expect(hasData.mock.calls.map((c) => c.slice(1))).toEqual([['traces', { onlyIfSet: true }]]);
    expect((await events('ingestion.spans_sampled_out')).map((e) => Number(e.quantity))).toEqual([2]);
    expect(await events('spans.ingested')).toHaveLength(0);
    expect(await events('ingestion.span_timestamp_skew')).toHaveLength(0);
    expect(await storedSpans()).toHaveLength(0);
    await storedTraces(0);
  });

  it('IS07b reports invalid ids and failed masking next to sampled out spans', async () => {
    await setTraceSampleRate(ctx.organization.id, ctx.project.id, 10);
    vi.spyOn(piiMaskingService, 'maskSpanBatch').mockResolvedValueOnce([0]);
    const res = await postJson([
      otlpSpan('0'.repeat(32)),
      otlpSpan(traceId(1, DROPPED)),
      otlpSpan(traceId(2, KEPT)),
      otlpSpan(traceId(3, KEPT)),
    ]);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      partialSuccess: { rejectedSpans: 2, errorMessage: '1 span with invalid ids, 1 span failed PII masking' },
    });
    expect(await storedSpans()).toHaveLength(1);

    const allDropped = await postJson([otlpSpan('0'.repeat(32)), otlpSpan(traceId(1, DROPPED))]);
    expect(allDropped.json()).toEqual({
      partialSuccess: { rejectedSpans: 1, errorMessage: '1 span with invalid ids' },
    });
  });

  it('IS08 bills the stored spans only, without the weight in their size', async () => {
    const record = vi.spyOn(metering, 'record');
    const recorded = (type: string) =>
      record.mock.calls.filter(([e]) => e.type === type && e.projectId === ctx.project.id).map(([e]) => e.quantity);
    const attributes = { note: 'x'.repeat(50) };
    await ingest([span(traceId(2, KEPT), { attributes })], { traceSampleRate: 100 });
    await ingest([span(traceId(1, DROPPED), { attributes }), span(traceId(2, KEPT), { attributes })], { traceSampleRate: 10 });
    expect(recorded('spans.ingested')).toEqual([1, 1]);
    const bytes = recorded('spans.ingested.bytes');
    expect(bytes).toHaveLength(2);
    expect(bytes[1]).toBe(bytes[0]);
  });

  it('IS08b an organization over its span quota is refused only when there is something to store', async () => {
    await setTraceSampleRate(ctx.organization.id, ctx.project.id, 10);
    vi.spyOn(capabilities, 'getLimit').mockImplementation(async (_org, name) =>
      name === 'tracing.max_spans_monthly' ? 1 : null,
    );
    quotaFlagCache.setOrgFlags(ctx.organization.id, { 'tracing.max_spans_monthly': true });

    expect((await postJson([otlpSpan(traceId(1, DROPPED))])).statusCode).toBe(200);
    expect((await postJson([otlpSpan(traceId(1, DROPPED)), otlpSpan(traceId(2, KEPT))])).statusCode).toBe(429);
    expect(await storedSpans()).toHaveLength(0);
    // The refused request is sent again by the exporter: its drops are counted then.
    expect((await events('ingestion.spans_sampled_out')).map((e) => Number(e.quantity))).toEqual([1]);
  });

  it('IS11 a sampled out request is activity of a project that has traces', async () => {
    const tracesAt = async () =>
      (await db.selectFrom('projects').select('has_traces_at').where('id', '=', ctx.project.id).executeTakeFirstOrThrow()).has_traces_at;
    const dropped = () => ingest([span(traceId(1, DROPPED))], { traceSampleRate: 10 });
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    await db.updateTable('projects').set({ has_traces_at: old }).where('id', '=', ctx.project.id).execute();
    await dropped();
    await vi.waitFor(async () => expect(new Date((await tracesAt())!).getTime()).toBeGreaterThan(old.getTime()));
    // So the health check does not call it silent.
    await updateProjectHealthSettings(ctx.organization.id, ctx.project.id, { silentEnabled: true, silentMinutes: 60 });
    await runProjectHealthPass(new Date());
    const issues = await db.selectFrom('project_health_issues').select('check_key').where('project_id', '=', ctx.project.id).execute();
    expect(issues.map((i) => i.check_key)).not.toContain('silent');
  });

  it('IS12 a sampled out request gives a project no traces, and the first stored one is marked at once', async () => {
    const at = async () =>
      (await db.selectFrom('projects').select('has_traces_at').where('id', '=', ctx.project.id).executeTakeFirstOrThrow()).has_traces_at;
    await ingest([span(traceId(1, DROPPED))], { traceSampleRate: 10 });
    await new Promise((r) => setTimeout(r, 50));
    expect(await at()).toBeNull();
    await ingest([span(traceId(2, KEPT))], { traceSampleRate: 10 });
    await vi.waitFor(async () => expect(await at()).not.toBeNull());
  });

  it('IS13 a failed rate lookup never refuses spans', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Known to the API key cache, unknown to the rate cache.
    expect((await postJson([otlpSpan(traceId(1, KEPT))])).statusCode).toBe(200);
    clearIngestProjectCache();
    const real = db.selectFrom.bind(db);
    vi.spyOn(db, 'selectFrom').mockImplementation(((table: any) => {
      if (table === 'projects') throw new Error('Connection terminated');
      return real(table);
    }) as never);
    expect((await postJson([otlpSpan(traceId(2, DROPPED))])).statusCode).toBe(200);
    vi.restoreAllMocks();
    expect((await storedSpans()).map((s) => s.traceId)).toContain(traceId(2, DROPPED));
  });

  it('IS09 takes a trace id that is not 32 hex digits at the lowest rate', async () => {
    const outcome = await ingest([span('not-a-hex-trace-id'), span('0123456789abcdef')], { traceSampleRate: 0.1 });
    expect(outcome.stored + outcome.sampledOut).toBe(2);
  });

  it('IS10 a rate changed through the setting applies to the next request', async () => {
    const id = traceId(1, DROPPED);
    await postJson([otlpSpan(id)]);
    expect(await storedSpans()).toHaveLength(1);
    await setTraceSampleRate(ctx.organization.id, ctx.project.id, 10);
    await postJson([otlpSpan(id)]);
    expect(await storedSpans()).toHaveLength(1);
    await setTraceSampleRate(ctx.organization.id, ctx.project.id, 100);
    await postJson([otlpSpan(id)]);
    expect(await storedSpans()).toHaveLength(2);
  });
});
