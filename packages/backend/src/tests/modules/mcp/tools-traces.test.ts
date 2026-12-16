import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { QueryTimeoutError } from '@logtide/reservoir';
import { build } from '../../../server.js';
import { reservoir } from '../../../database/reservoir.js';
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
});
