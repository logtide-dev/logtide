import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { QueryTimeoutError } from '@logtide/reservoir';
import { build } from '../../../server.js';
import { reservoir } from '../../../database/reservoir.js';
import { tracesService, type SpanRecord, type OperationRow } from '../../../modules/traces/service.js';
import { MAX_CONVERSATION_TEXT_CHARS, MAX_TRACE_DETAIL_JSON_CHARS, capJson, summarizeTrace, viewSpans } from '../../../modules/mcp/views/traces.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { truncateAllTables, createTestContext, createTestTrace, createTestSpan } from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const TIMEOUT_MESSAGE = 'This query took too long. Narrow the time range or remove the group-by.';

type Ctx = Awaited<ReturnType<typeof createTestContext>>;

describe('MCP trace and span tools', () => {
  let app: FastifyInstance;
  let ctx: Ctx;
  let headers: Record<string, string>;
  let now: number;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await truncateAllTables();
    ctx = await createTestContext();
    headers = await tokenFor(ctx, ['traces']);
    now = Date.now();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function rpc(h: Record<string, string>, method: string, params?: unknown) {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, ...h },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  /** A tool call. Schema rejections (a JSON-RPC error) and tool errors both come back as isError. */
  async function call(name: string, args: Record<string, unknown> = {}, h: Record<string, string> = headers) {
    const body = await rpc(h, 'tools/call', { name, arguments: { projectId: ctx.project.id, ...args } });
    if (body.error) return { isError: true, text: String(body.error.message), data: null as any };
    const text: string = body.result.content[0].text;
    const isError = body.result.isError === true;
    return { isError, text, data: isError ? null : (JSON.parse(text) as any) };
  }

  async function tokenFor(c: Ctx, scopes: string[]) {
    const { token } = (await accessTokensService.create({
      ownerType: 'organization',
      organizationId: c.organization.id,
      userId: null,
      createdBy: c.user.id,
      name: 't',
      scopes: scopes as never,
      allProjects: false,
      projectIds: [c.project.id],
      expiresAt: null,
    })) as { token: string };
    return { authorization: `Bearer ${token}` };
  }

  const span = (o: Parameters<typeof createTestSpan>[0] = {}) =>
    createTestSpan({ projectId: ctx.project.id, organizationId: ctx.organization.id, startTime: new Date(now), ...o });
  const trace = (o: Parameters<typeof createTestTrace>[0] = {}) =>
    createTestTrace({ projectId: ctx.project.id, organizationId: ctx.organization.id, startTime: new Date(now), ...o });

  it('lists the span tools only with the traces scope', async () => {
    const names = (h: Record<string, string>) =>
      rpc(h, 'tools/list').then((b) => b.result.tools.map((t: { name: string }) => t.name) as string[]);
    const withScope = await names(headers);
    for (const n of ['search_traces', 'get_trace', 'search_spans', 'aggregate_spans']) expect(withScope).toContain(n);
    const logsOnly = await names(await tokenFor(ctx, ['logs']));
    for (const n of ['search_spans', 'aggregate_spans']) expect(logsOnly).not.toContain(n);
    const tools = (await rpc(headers, 'tools/list')).result.tools as Array<{ name: string; annotations?: any }>;
    for (const n of ['search_spans', 'aggregate_spans']) {
      expect(tools.find((t) => t.name === n)?.annotations?.readOnlyHint).toBe(true);
    }
  });

  describe('search_traces', () => {
    it('filters by rootService, operation and maxDurationMs', async () => {
      const t1 = await trace({ rootServiceName: 'api', serviceName: 'api', durationMs: 50 });
      const t2 = await trace({ rootServiceName: 'worker', serviceName: 'worker', durationMs: 900 });
      await span({ traceId: t1.trace_id, serviceName: 'api', operationName: 'GET /a' });
      await span({ traceId: t2.trace_id, serviceName: 'worker', operationName: 'job' });

      const ids = async (a: Record<string, unknown>) =>
        ((await call('search_traces', a)).data.traces as any[]).map((t) => t.trace_id).sort();
      expect(await ids({ rootService: 'api' })).toEqual([t1.trace_id]);
      expect(await ids({ operation: 'job' })).toEqual([t2.trace_id]);
      expect(await ids({ maxDurationMs: 100 })).toEqual([t1.trace_id]);
      expect(await ids({})).toEqual([t1.trace_id, t2.trace_id].sort());
    });

    it('filters by attr and refuses a bad attr with its position', async () => {
      const t1 = await trace({});
      const t2 = await trace({});
      await span({ traceId: t1.trace_id, attributes: { 'http.route': '/x' } });
      await span({ traceId: t2.trace_id, attributes: { 'http.route': '/y' } });
      const ok = await call('search_traces', { attr: 'http.route:/x' });
      expect(ok.data.traces.map((t: any) => t.trace_id)).toEqual([t1.trace_id]);
      const bad = await call('search_traces', { attr: 'free text' });
      expect(bad.isError).toBe(true);
      expect(bad.text).toMatch(/position \d+/);
    });

    it('sortBy duration returns the slowest first', async () => {
      await trace({ durationMs: 20, rootOperationName: 'fast' });
      await trace({ durationMs: 800, rootOperationName: 'slow' });
      await trace({ durationMs: 300, rootOperationName: 'mid' });
      const r = await call('search_traces', { sortBy: 'duration' });
      expect(r.data.traces.map((t: any) => t.root_operation_name)).toEqual(['slow', 'mid', 'fast']);
    });
  });

  describe('search_spans', () => {
    it('filters by service, operation, kind, status and durations', async () => {
      await span({ serviceName: 'a', operationName: 'op1', kind: 'SERVER', statusCode: 'OK', durationMs: 10 });
      await span({ serviceName: 'b', operationName: 'op2', kind: 'CLIENT', statusCode: 'ERROR', durationMs: 500 });
      await span({ serviceName: 'c', operationName: 'op3', kind: 'INTERNAL', statusCode: 'UNSET', durationMs: 100 });
      const names = async (a: Record<string, unknown>) =>
        ((await call('search_spans', a)).data.spans as any[]).map((s) => s.service_name).sort();
      expect(await names({ service: 'a' })).toEqual(['a']);
      expect(await names({ operation: 'op2' })).toEqual(['b']);
      expect(await names({ kind: ['SERVER', 'CLIENT'] })).toEqual(['a', 'b']);
      expect(await names({ status: ['ERROR'] })).toEqual(['b']);
      expect(await names({ minDurationMs: 50 })).toEqual(['b', 'c']);
      expect(await names({ maxDurationMs: 100 })).toEqual(['a', 'c']);
    });

    it('filters by attr, orders by duration, refuses a bad attr with its position', async () => {
      await span({ operationName: 'x', durationMs: 5, attributes: { 'http.route': '/x' } });
      await span({ operationName: 'y', durationMs: 50, attributes: { 'http.route': '/y' } });
      const r = await call('search_spans', { attr: 'http.route:/x' });
      expect(r.data.spans.map((s: any) => s.operation_name)).toEqual(['x']);
      const sorted = await call('search_spans', { sortBy: 'duration' });
      expect(sorted.data.spans.map((s: any) => s.operation_name)).toEqual(['y', 'x']);
      const bad = await call('search_spans', { attr: 'free text' });
      expect(bad.isError).toBe(true);
      expect(bad.text).toMatch(/position \d+/);
    });

    it('rejects limit 101 and offset 1001', async () => {
      expect((await call('search_spans', { limit: 101 })).isError).toBe(true);
      expect((await call('search_spans', { offset: 1001 })).isError).toBe(true);
      expect((await call('search_spans', { limit: 100, offset: 1000 })).isError).toBe(false);
    });

    it('caps oversized attributes and leaves out events and links', async () => {
      await span({
        attributes: { big: 'x'.repeat(3000) },
        events: [{ name: 'e' }],
        links: [{ trace_id: 't' }],
      });
      const s = (await call('search_spans')).data.spans[0];
      expect(s.attributes).toEqual({ _truncated: true, keys: ['big'] });
      expect(s).not.toHaveProperty('events');
      expect(s).not.toHaveProperty('links');
    });

    it('keeps small attributes and only allowlisted fields', async () => {
      await span({ attributes: { k: 'v' }, organizationId: ctx.organization.id });
      const s = (await call('search_spans')).data.spans[0];
      expect(s.attributes).toEqual({ k: 'v' });
      expect(Object.keys(s).sort()).toEqual(
        [
          'attributes', 'duration_ms', 'end_time', 'kind', 'operation_name', 'parent_span_id', 'resource_attributes',
          'scope_name', 'scope_version', 'service_name', 'span_id', 'start_time', 'status_code', 'status_message', 'trace_id',
        ].sort(),
      );
      expect(JSON.stringify(s)).not.toContain(ctx.organization.id);
    });

    it('refuses a 32 day range', async () => {
      const r = await call('search_spans', {
        from: new Date(now - 32 * DAY).toISOString(),
        to: new Date(now).toISOString(),
      });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('31 days');
    });
  });

  describe('aggregate_spans', () => {
    it('groups and returns groups, totalGroups and percentiles without series', async () => {
      await span({ serviceName: 'a', statusCode: 'ERROR', durationMs: 10 });
      await span({ serviceName: 'a', statusCode: 'OK', durationMs: 30 });
      await span({ serviceName: 'b', durationMs: 20 });
      const r = await call('aggregate_spans', { groupBy: ['service'] });
      expect(r.isError).toBe(false);
      expect(r.data.groups[0]).toMatchObject({ values: ['a'], count: 2, errorCount: 1, errorRate: 0.5, sumMs: 40 });
      expect(r.data.groups[0]).not.toHaveProperty('series');
      expect(r.data.totalGroups).toBe(2);
      expect(['exact', 'approximate']).toContain(r.data.percentiles);
    });

    it('rejects three groupBy, limit 51 and an unknown groupBy', async () => {
      expect((await call('aggregate_spans', { groupBy: ['service', 'kind', 'status'] })).isError).toBe(true);
      expect((await call('aggregate_spans', { groupBy: ['service'], limit: 51 })).isError).toBe(true);
      expect((await call('aggregate_spans', { groupBy: ['bogus'] })).isError).toBe(true);
      expect((await call('aggregate_spans', { groupBy: ['service'], limit: 50 })).isError).toBe(false);
    });

    it('limits an attribute group-by to 7 days', async () => {
      const range = (days: number) => ({
        from: new Date(now - days * DAY).toISOString(),
        to: new Date(now).toISOString(),
      });
      const eight = await call('aggregate_spans', { groupBy: ['attr:http.route'], ...range(8) });
      expect(eight.isError).toBe(true);
      expect(eight.text).toBe('A group-by on an attribute is limited to 7 days');
      expect((await call('aggregate_spans', { groupBy: ['attr:http.route'], ...range(7) })).isError).toBe(false);
      expect((await call('aggregate_spans', { groupBy: ['service'], ...range(8) })).isError).toBe(false);
    });

    it('puts the null group first when it is the largest', async () => {
      for (let i = 0; i < 99; i++) await span({ operationName: `n${i}` });
      await span({ attributes: { 'http.route': '/only' } });
      const r = await call('aggregate_spans', { groupBy: ['attr:http.route'] });
      expect(r.data.groups[0].values).toEqual([null]);
      expect(r.data.groups[0].count).toBe(99);
      expect(r.data.groups[1].values).toEqual(['/only']);
    });

    it('shortens huge attribute values in group values', async () => {
      await span({ attributes: { k: 'z'.repeat(5000) } });
      const r = await call('aggregate_spans', { groupBy: ['attr:k'] });
      expect(r.data.groups[0].values[0].length).toBeLessThan(600);
    });

    it('turns a timeout into the fixed tool error, not Internal error', async () => {
      vi.spyOn(reservoir, 'aggregateSpans').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      const r = await call('aggregate_spans', { groupBy: ['service'] });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(TIMEOUT_MESSAGE);
    });
  });

  describe('get_trace', () => {
    it('replaces oversized attributes in the spans', async () => {
      const t = await trace({});
      await span({ traceId: t.trace_id, attributes: { big: 'x'.repeat(3000) }, events: [{ name: 'e' }] });
      const r = await call('get_trace', { traceId: t.trace_id, includeLogs: false });
      const s = r.data.spans[0];
      expect(s.attributes).toEqual({ _truncated: true, keys: ['big'] });
      expect(s.events).toEqual([{ name: 'e' }]);
    });
  });

  describe('get_trace summary', () => {
    it('has a summary block', async () => {
      const t = await trace({});
      const root = await span({ traceId: t.trace_id, serviceName: 'a', operationName: 'root', durationMs: 100 });
      await span({
        traceId: t.trace_id, parentSpanId: root.span_id, serviceName: 'b', operationName: 'child',
        startTime: new Date(now + 10), durationMs: 60, statusCode: 'ERROR',
      });
      const r = await call('get_trace', { traceId: t.trace_id, includeLogs: false });
      expect(r.data.summary.services.map((x: any) => x.service).sort()).toEqual(['a', 'b']);
      expect(r.data.summary.errorSpans).toHaveLength(1);
      expect(r.data.summary.criticalPath.totalMs).toBeGreaterThan(0);
      expect(r.data.summary.spansCovered).toBe(2);
    });

    it('covers every span of the trace, not only the 500 returned', async () => {
      const t = await trace({ durationMs: 10_000 });
      const root = await span({ traceId: t.trace_id, serviceName: 'front', operationName: 'root', durationMs: 10_000 });
      const at = new Date(now + 1);
      await reservoir.ingestSpans(Array.from({ length: 599 }, (_, i) => ({
        time: new Date(at.getTime() + i), startTime: new Date(at.getTime() + i), endTime: new Date(at.getTime() + i + 1), durationMs: 1,
        traceId: t.trace_id, spanId: `c${i}`, parentSpanId: root.span_id, projectId: ctx.project.id, organizationId: ctx.organization.id,
        serviceName: 'mid', operationName: 'step', statusCode: 'OK' as const,
      })));
      await span({
        traceId: t.trace_id, spanId: 'late-error', parentSpanId: root.span_id, serviceName: 'late', operationName: 'fails',
        startTime: new Date(now + 1000), durationMs: 8000, statusCode: 'ERROR',
      });
      const r = await call('get_trace', { traceId: t.trace_id, includeLogs: false });
      expect(r.data.spans).toHaveLength(500);
      expect(r.data).toMatchObject({ spanCount: 601, spansTruncated: true });
      expect(r.data.spans.some((s: any) => s.span_id === 'late-error')).toBe(false);
      const summary = r.data.summary;
      expect(summary.spansCovered).toBe(601);
      expect(summary.errorSpans.map((s: any) => s.span_id)).toEqual(['late-error']);
      expect(summary.services[0]).toMatchObject({ service: 'late', selfMs: 8000 });
      expect(summary.slowestBySelfTime[0]).toMatchObject({ span_id: 'late-error', selfMs: 8000 });
      expect(summary.criticalPath.spans.map((s: any) => s.span_id)).toContain('late-error');
    });

    it('leaves out the details of the spans past the total budget, and says so', async () => {
      const t = await trace({});
      await reservoir.ingestSpans(Array.from({ length: 300 }, (_, i) => ({
        time: new Date(now + i), startTime: new Date(now + i), endTime: new Date(now + i + 1), durationMs: 1,
        traceId: t.trace_id, spanId: `b${String(i).padStart(3, '0')}`, projectId: ctx.project.id, organizationId: ctx.organization.id,
        serviceName: 'a', operationName: 'op', attributes: { pad: 'x'.repeat(1800) },
      })));
      const r = await call('get_trace', { traceId: t.trace_id, includeLogs: false });
      expect(r.data.spans).toHaveLength(300);
      expect(r.data.spans[0].attributes.pad).toHaveLength(1800);
      expect(r.data.spans[0]).not.toHaveProperty('detailsOmitted');
      expect(r.data.spans[299]).toMatchObject({ span_id: 'b299', attributes: null, detailsOmitted: true });
      const omitted = r.data.spans.filter((s: any) => s.detailsOmitted).length;
      expect(r.data.spanDetailsOmitted).toBe(omitted);
      expect(omitted).toBeGreaterThan(150);
      expect(r.text.length).toBeLessThan(MAX_TRACE_DETAIL_JSON_CHARS + 300 * 600);
    });
  });

  describe('view limits', () => {
    it('the key list of an oversized object stays under the limit too', () => {
      const big = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`${i}-${'k'.repeat(480)}`, i]));
      const capped = capJson(big) as { _truncated: boolean; keys: string[]; moreKeys: number };
      expect(JSON.stringify(capped).length).toBeLessThanOrEqual(2000);
      expect(capped._truncated).toBe(true);
      expect(capped.keys.length).toBeGreaterThan(0);
      expect(capped.keys.length + capped.moreKeys).toBe(100);
    });

    it('viewSpans keeps every detail under the budget', () => {
      const s = { span_id: 'a', trace_id: 't', service_name: 's', operation_name: 'o', duration_ms: 1, attributes: { k: 'v' } } as unknown as SpanRecord;
      const r = viewSpans([s, s]);
      expect(r.omitted).toBe(0);
      expect(r.spans.map((x) => x.attributes)).toEqual([{ k: 'v' }, { k: 'v' }]);
    });
  });

  describe('get_conversation', () => {
    const messages = (...list: Array<[string, string]>) =>
      JSON.stringify(list.map(([role, content]) => ({ role, parts: [{ type: 'text', content }] })));
    const call1 = (id: string, traceId: string, at: number, attributes: Record<string, unknown> = {}) =>
      createTestSpan({
        projectId: ctx.project.id,
        organizationId: ctx.organization.id,
        startTime: new Date(now + at * 60_000),
        traceId,
        operationName: 'chat',
        attributes: { 'gen_ai.conversation.id': id, 'gen_ai.operation.name': 'chat', 'gen_ai.usage.input_tokens': 4, 'gen_ai.usage.output_tokens': 2, ...attributes },
      });

    it('returns the summary and the turns through an allowlist, texts shortened', async () => {
      await call1('c1', 't1', 0, {
        'gen_ai.input.messages': messages(['user', 'q'.repeat(3000)]),
        'gen_ai.output.messages': messages(['assistant', 'short answer']),
        'gen_ai.response.model': 'm1',
        'secret.attribute': 'must not appear',
      });
      await call1('c1', 't2', 5, { 'gen_ai.input.messages': messages(['user', 'second']) });
      const r = await call('get_conversation', { id: 'c1', from: new Date(now - HOUR).toISOString(), to: new Date(now + HOUR).toISOString() });
      expect(r.isError).toBe(false);
      expect(r.data.total).toBe(2);
      expect(r.data.summary).toMatchObject({ turns: 2, calls: 2, inputTokens: 8, outputTokens: 4, errors: 0, sampled: false });
      expect(r.data).not.toHaveProperty('traceIds');
      const [first, second] = r.data.turns;
      expect(first.question).toHaveLength(MAX_CONVERSATION_TEXT_CHARS);
      expect(first.questionTruncated).toBe(true);
      expect(first).toMatchObject({ index: 1, traceId: 't1', answer: 'short answer', models: ['m1'], answerTruncated: false });
      expect(second).toMatchObject({ index: 2, traceId: 't2', question: 'second', answer: null });
      expect(r.text).not.toContain('must not appear');
      expect(Object.keys(first).sort()).toEqual([
        'answer', 'answerTruncated', 'calls', 'cost', 'durationMs', 'errors', 'index', 'inputTokens', 'models', 'operation', 'outputTokens',
        'question', 'questionTruncated', 'sampled', 'service', 'spanId', 'startedAt', 'tools', 'traceId',
      ]);
      // No price is set for this model: unknown, never zero.
      expect(first.cost).toMatchObject({ usd: null, missingModels: ['m1'] });
      await createTestTrace({ projectId: ctx.project.id, organizationId: ctx.organization.id, traceId: 't1', startTime: new Date(now) });
      const trace = await call('get_trace', { traceId: 't1', includeLogs: false });
      const costed = trace.data.spans.filter((s: any) => s.cost);
      expect(costed.length).toBeGreaterThan(0);
      expect(costed.every((s: any) => s.cost.usd === null)).toBe(true);
    });

    it('pages turns, takes at most 20, and answers total 0 for an unknown id', async () => {
      for (let i = 0; i < 25; i++) await call1('long', `tl${i}`, i);
      const range = { from: new Date(now - HOUR).toISOString(), to: new Date(now + HOUR).toISOString() };
      const all = await call('get_conversation', { id: 'long', ...range, limit: 20 });
      expect(all.data.turns).toHaveLength(20);
      expect(all.data.total).toBe(25);
      expect((await call('get_conversation', { id: 'long', ...range, limit: 21 })).isError).toBe(true);
      const rest = await call('get_conversation', { id: 'long', ...range, limit: 20, offset: 20 });
      expect(rest.data.turns.map((t: any) => t.index)).toEqual([21, 22, 23, 24, 25]);
      const none = await call('get_conversation', { id: 'nope', ...range });
      expect(none.data.total).toBe(0);
      expect(none.data.turns).toEqual([]);
      expect((await call('get_conversation', { id: '' })).isError).toBe(true);
    });

    it('is a tool error on a query timeout and needs the traces scope', async () => {
      vi.spyOn(reservoir, 'getSpanConversationTurns').mockRejectedValueOnce(new QueryTimeoutError(30_000));
      const r = await call('get_conversation', { id: 'c1' });
      expect(r.isError).toBe(true);
      expect(r.text).toContain(TIMEOUT_MESSAGE);
      const logsOnly = await tokenFor(ctx, ['logs']);
      const names = (await rpc(logsOnly, 'tools/list')).result.tools.map((t: { name: string }) => t.name);
      expect(names).not.toContain('get_conversation');
      const all = (await rpc(headers, 'tools/list')).result.tools as Array<{ name: string; annotations?: any }>;
      expect(all.find((t) => t.name === 'get_conversation')?.annotations?.readOnlyHint).toBe(true);
    });
  });

  describe('find_slow_traces', () => {
    it('needs a service or an operation', async () => {
      const r = await call('find_slow_traces', {});
      expect(r.isError).toBe(true);
      expect(r.text).toContain('service or operation');
    });

    it('returns operations and the 5 slowest traces, slowest first', async () => {
      for (const d of [10, 700, 40, 900, 20, 500, 300]) {
        const t = await trace({ durationMs: d, serviceName: 'api', rootServiceName: 'api' });
        await span({ traceId: t.trace_id, serviceName: 'api', operationName: 'GET /x', kind: 'SERVER', durationMs: d });
      }
      const other = await trace({ durationMs: 5000, serviceName: 'other', rootServiceName: 'other' });
      await span({ traceId: other.trace_id, serviceName: 'other', operationName: 'job', kind: 'SERVER', durationMs: 5000 });

      const r = await call('find_slow_traces', { service: 'api' });
      expect(r.isError).toBe(false);
      expect(r.data.slowestTraces.map((t: any) => t.duration_ms)).toEqual([900, 700, 500, 300, 40]);
      expect(r.data.operations).toHaveLength(1);
      expect(r.data.operations[0]).toMatchObject({ service: 'api', operation: 'GET /x', count: 7 });

      const byOp = await call('find_slow_traces', { operation: 'job' });
      expect(byOp.data.slowestTraces).toHaveLength(1);
    });

    it('finds a slow operation that is called rarely', async () => {
      for (let i = 0; i < 25; i++) {
        for (let j = 0; j < 2; j++) await span({ serviceName: 'api', operationName: `busy ${i}`, kind: 'SERVER', durationMs: 5 });
      }
      await span({ serviceName: 'api', operationName: 'monthly report', kind: 'SERVER', durationMs: 9000 });
      const r = await call('find_slow_traces', { service: 'api' });
      expect(r.data.operations).toHaveLength(20);
      expect(r.data.operations[0]).toMatchObject({ service: 'api', operation: 'monthly report', count: 1, p95Ms: 9000 });
    });

    it('works for a service that is only called by others, and for client spans', async () => {
      for (const [d, total] of [[300, 1000], [800, 900]]) {
        const t = await trace({ durationMs: total, serviceName: 'web', rootServiceName: 'web' });
        const root = await span({ traceId: t.trace_id, serviceName: 'web', operationName: 'GET /', kind: 'SERVER', durationMs: total });
        await span({ traceId: t.trace_id, parentSpanId: root.span_id, serviceName: 'db', operationName: 'SELECT', kind: 'CLIENT', durationMs: d });
        await span({ traceId: t.trace_id, parentSpanId: root.span_id, serviceName: 'db', operationName: 'SELECT', kind: 'CLIENT', durationMs: d - 100 });
      }
      for (const args of [{ service: 'db' }, { operation: 'SELECT' }]) {
        const r = await call('find_slow_traces', args);
        expect(r.data.operations).toHaveLength(1);
        expect(r.data.operations[0]).toMatchObject({ service: 'db', operation: 'SELECT', count: 4 });
        // One row per trace, ranked by its matching span and not by the trace.
        expect(r.data.slowestTraces.map((t: any) => [t.duration_ms, t.matchedSpan.duration_ms, t.matchedSpan.service_name])).toEqual([
          [900, 800, 'db'],
          [1000, 300, 'db'],
        ]);
        expect(r.data.slowestTraces[0].trace_id).toBe(r.data.slowestTraces[0].matchedSpan.trace_id);
      }
    });

    it('still names the trace when its summary is not stored yet', async () => {
      const s = await span({ serviceName: 'lonely', operationName: 'x', durationMs: 50 });
      const r = await call('find_slow_traces', { service: 'lonely' });
      expect(r.data.slowestTraces).toHaveLength(1);
      expect(r.data.slowestTraces[0]).toMatchObject({ trace_id: s.trace_id, matchedSpan: { duration_ms: 50 } });
    });

    it('refuses a 32 day window', async () => {
      const r = await call('find_slow_traces', {
        service: 'api',
        from: new Date(now - 32 * DAY).toISOString(),
        to: new Date(now).toISOString(),
      });
      expect(r.isError).toBe(true);
    });
  });

  describe('compare_periods', () => {
    const row = (service: string, operation: string, count: number, errorRate = 0, p50Ms = 10, p95Ms = 20): OperationRow => ({
      service, operation, count, errorCount: Math.round(count * errorRate), errorRate, avgMs: p50Ms,
      p50Ms, p95Ms, p99Ms: p95Ms, throughputPerMin: 0,
    });

    function stubWindows(current: OperationRow[], baseline: OperationRow[]) {
      const spy = vi.spyOn(tracesService, 'getOperations').mockImplementation(async (params) =>
        params.from && params.from.getTime() < now - 90 * 60_000 ? baseline : current,
      );
      return spy;
    }

    it('computes absolute and percent deltas', async () => {
      stubWindows([row('api', 'GET /x', 150, 0.2, 30, 60)], [row('api', 'GET /x', 100, 0.1, 20, 40)]);
      const r = await call('compare_periods', { service: 'api' });
      expect(r.isError).toBe(false);
      const x = r.data.rows[0];
      expect(x.count).toEqual({ baseline: 100, current: 150, absolute: 50, percent: 50 });
      expect(x.errorRate).toEqual({ baseline: 0.1, current: 0.2, absolute: 0.1, percent: 100 });
      expect(x.p50Ms).toEqual({ baseline: 20, current: 30, absolute: 10, percent: 50 });
      expect(x.p95Ms.percent).toBe(50);
      const win = r.data.current;
      expect(new Date(win.to).getTime() - new Date(win.from).getTime()).toBe(HOUR);
      // Both ends are inclusive: the baseline stops 1 ms before the current window.
      expect(new Date(r.data.baseline.to).getTime()).toBe(new Date(win.from).getTime() - 1);
      expect(r.data.truncated).toBe(false);
      expect(new Date(r.data.baseline.to).getTime() - new Date(r.data.baseline.from).getTime()).toBe(HOUR);
    });

    it('gives a null percent for a zero baseline and null baselines for new operations', async () => {
      stubWindows(
        [row('api', 'GET /x', 5, 0.4), row('api', 'new', 3)],
        [row('api', 'GET /x', 10, 0), row('api', 'gone', 2)],
      );
      const r = await call('compare_periods', { service: 'api' });
      const byOp = Object.fromEntries(r.data.rows.map((x: any) => [x.operation, x]));
      expect(byOp['GET /x'].errorRate.percent).toBeNull();
      expect(byOp['GET /x'].errorRate.absolute).toBe(0.4);
      expect(byOp['new'].count).toEqual({ baseline: null, current: 3, absolute: null, percent: null });
      expect(byOp['gone'].count).toEqual({ baseline: 2, current: null, absolute: null, percent: null });
      expect(r.data.rows.map((x: any) => x.operation)).toEqual(['GET /x', 'new', 'gone']);
    });

    it('returns at most 50 rows', async () => {
      const many = Array.from({ length: 80 }, (_, i) => row('api', `op${i}`, 100 - i));
      stubWindows(many, []);
      const r = await call('compare_periods', {});
      expect(r.data.rows).toHaveLength(50);
    });

    it('a span on the boundary counts once', async () => {
      const boundary = new Date(now - 10 * 60_000);
      await span({ serviceName: 'edge', operationName: 'op', kind: 'SERVER', startTime: boundary });
      const r = await call('compare_periods', { service: 'edge', currentFrom: boundary.toISOString(), currentTo: new Date(now).toISOString() });
      expect(r.data.rows).toHaveLength(1);
      expect(r.data.rows[0].count).toMatchObject({ baseline: null, current: 1 });
    });

    it('says when a window has more operations than were read', async () => {
      const many = Array.from({ length: 200 }, (_, i) => row('api', `op${i}`, 1000 - i));
      stubWindows([row('api', 'op0', 5)], many);
      expect((await call('compare_periods', {})).data.truncated).toBe(true);
      vi.restoreAllMocks();
      stubWindows(many.slice(1), many.slice(1));
      expect((await call('compare_periods', {})).data.truncated).toBe(false);
    });

    it('refuses windows over 31 days and reversed windows', async () => {
      const over = (extra: Record<string, unknown>) => call('compare_periods', extra);
      expect((await over({ currentFrom: new Date(now - 40 * DAY).toISOString(), currentTo: new Date(now).toISOString() })).isError).toBe(true);
      expect((await over({ baselineFrom: new Date(now - 80 * DAY).toISOString(), baselineTo: new Date(now - 2 * HOUR).toISOString() })).isError).toBe(true);
      expect((await over({ baselineFrom: new Date(now).toISOString(), baselineTo: new Date(now - 2 * HOUR).toISOString() })).isError).toBe(true);
    });

    it('reads only its own project', async () => {
      const other = await createTestContext();
      await createTestSpan({
        projectId: other.project.id, organizationId: other.organization.id, startTime: new Date(now - 10_000),
        serviceName: 'ZZOTHER', operationName: 'zz-op', kind: 'SERVER',
      });
      await span({ serviceName: 'mine', operationName: 'my-op', kind: 'SERVER', startTime: new Date(now - 10_000) });
      const own = await call('compare_periods', {});
      expect(own.text).toContain('my-op');
      expect(own.text).not.toContain('zz-op');
      const foreign = await call('compare_periods', { projectId: other.project.id });
      expect(foreign.isError).toBe(true);
      expect(foreign.text).not.toContain('zz-op');
    });
  });

  describe('summarizeTrace', () => {
    const base = new Date('2026-01-01T00:00:00.000Z').getTime();
    let n = 0;
    const mk = (o: Partial<SpanRecord> & { start: number; dur: number }): SpanRecord => ({
      span_id: o.span_id ?? `s${n++}`,
      trace_id: 't',
      parent_span_id: o.parent_span_id ?? null,
      service_name: o.service_name ?? 'a',
      operation_name: o.operation_name ?? 'op',
      start_time: new Date(base + o.start),
      end_time: new Date(base + o.start + o.dur),
      duration_ms: o.dur,
      kind: o.kind ?? null,
      status_code: o.status_code ?? null,
      status_message: null,
      attributes: o.attributes ?? null,
      events: null,
      links: null,
      resource_attributes: null,
      scope_name: null,
      scope_version: null,
    });

    it('shares, error spans, self time and the critical path of a small trace', () => {
      const spans = [
        mk({ span_id: 'root', service_name: 'a', start: 0, dur: 100 }),
        mk({ span_id: 'b', parent_span_id: 'root', service_name: 'b', start: 10, dur: 60 }),
        mk({ span_id: 'c', parent_span_id: 'root', service_name: 'a', start: 80, dur: 20, status_code: 'ERROR' }),
      ];
      const sum = summarizeTrace(spans);
      expect(sum.services.reduce((acc, x) => acc + x.percent, 0)).toBeCloseTo(100, 6);
      expect(sum.services.map((x) => [x.service, x.selfMs])).toEqual([['b', 60], ['a', 40]]);
      expect(sum.errorSpans.map((x) => x.span_id)).toEqual(['c']);
      expect(sum.slowestBySelfTime[0]).toMatchObject({ span_id: 'b', selfMs: 60, durationMs: 60, service: 'b' });
      expect(sum.criticalPath.spans.map((x) => x.span_id)).toContain('root');
      expect(sum.criticalPath.totalMs).toBe(100);
    });

    it('returns at most 20 error spans', () => {
      const spans = [mk({ span_id: 'root', start: 0, dur: 1000 })];
      for (let i = 0; i < 30; i++) {
        spans.push(mk({ span_id: `e${i}`, parent_span_id: 'root', start: i * 10, dur: 5, status_code: 'ERROR' }));
      }
      expect(summarizeTrace(spans).errorSpans).toHaveLength(20);
    });

    it('returns the 10 largest self times of 15 spans, largest first', () => {
      const spans = [mk({ span_id: 'root', start: 0, dur: 10_000 })];
      for (let i = 1; i <= 14; i++) {
        spans.push(mk({ span_id: `k${i}`, parent_span_id: 'root', start: i * 600, dur: i * 10 }));
      }
      const top = summarizeTrace(spans).slowestBySelfTime;
      expect(top).toHaveLength(10);
      const selfs = top.map((x) => x.selfMs);
      expect(selfs).toEqual([...selfs].sort((a, b) => b - a));
      expect(top[0].span_id).toBe('root');
    });

    it('keeps at most 50 critical path spans, by start time', () => {
      const spans = [mk({ span_id: 'root', start: 0, dur: 100_000 })];
      for (let i = 0; i < 80; i++) {
        spans.push(mk({ span_id: `p${i}`, parent_span_id: 'root', start: i * 1000, dur: 900 }));
      }
      const path = summarizeTrace(spans).criticalPath.spans;
      expect(path.length).toBeLessThanOrEqual(50);
      const times = spans.filter((s) => path.some((p) => p.span_id === s.span_id)).map((s) => (s.start_time as Date).getTime());
      expect(path.map((p) => p.span_id)).toEqual(
        spans.filter((s) => path.some((p) => p.span_id === s.span_id)).sort((a, b) => (a.start_time as Date).getTime() - (b.start_time as Date).getTime()).map((s) => s.span_id),
      );
      expect(times.length).toBe(path.length);
    });

    it('does not copy attribute values into the summary', () => {
      const sum = summarizeTrace([mk({ span_id: 'r', start: 0, dur: 10, status_code: 'ERROR', attributes: { big: 'x'.repeat(3000) } })]);
      expect(sum.errorSpans[0].attributes).toEqual({ _truncated: true, keys: ['big'] });
    });
  });
});
