import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../server.js';
import { notificationManager } from '../../../modules/streaming/index.js';
import { correlationService } from '../../../modules/correlation/service.js';
import {
  truncateAllTables,
  createTestContext,
  createTestProject,
  createTestLog,
} from '../../helpers/index.js';

const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

describe('MCP wait_for_logs and find_correlated_logs', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await truncateAllTables();
    // Logs are inserted straight into the database (no NOTIFY), so use the polling path.
    vi.spyOn(notificationManager, 'isReady').mockReturnValue(false);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function call(plainKey: string, name: string, args: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { ...MCP_HEADERS, 'x-api-key': plainKey },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const text: string = body.result.content[0].text;
    return { isError: body.result.isError === true, text, data: body.result.isError ? null : JSON.parse(text) };
  }

  it('wait_for_logs returns a log ingested during the call, not one of another project', async () => {
    const ctx = await createTestContext();
    const other = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const pending = call(ctx.apiKey.plainKey, 'wait_for_logs', { timeoutSeconds: 8 });
    await new Promise((r) => setTimeout(r, 300));
    await createTestLog({ projectId: other.id, message: 'foreign log' });
    await createTestLog({ projectId: ctx.project.id, message: 'fresh log' });
    const res = await pending;
    expect(res.data.timedOut).toBe(false);
    expect(res.data.logs.map((l: { message: string }) => l.message)).toEqual(['fresh log']);
  }, 15000);

  it('wait_for_logs times out with no logs, and ignores logs older than the call', async () => {
    const ctx = await createTestContext();
    await createTestLog({ projectId: ctx.project.id, message: 'old log', time: new Date(Date.now() - 60_000) });
    const res = await call(ctx.apiKey.plainKey, 'wait_for_logs', { timeoutSeconds: 1 });
    expect(res.data).toEqual({ logs: [], timedOut: true, incomplete: false });
  }, 10000);

  it('wait_for_logs rejects an invalid query and frees its slot', async () => {
    const ctx = await createTestContext();
    for (let i = 0; i < 3; i++) {
      const res = await call(ctx.apiKey.plainKey, 'wait_for_logs', { q: 'service:(', timeoutSeconds: 1 });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(/Invalid query/);
    }
  });

  it('find_correlated_logs returns logs sharing an identifier within the window', async () => {
    const ctx = await createTestContext();
    const a = await createTestLog({ projectId: ctx.project.id, message: 'step one' });
    const b = await createTestLog({ projectId: ctx.project.id, message: 'step two' });
    const id = { type: 'request_id', value: 'req-12345', sourceField: 'message' };
    await correlationService.storeIdentifiers(
      [a, b].map((l) => ({ id: l.id, time: new Date(l.time), projectId: ctx.project.id, organizationId: ctx.organization.id })),
      new Map([[0, [id]], [1, [id]]]),
    );
    const res = await call(ctx.apiKey.plainKey, 'find_correlated_logs', { identifier: 'req-12345' });
    expect(res.data.total).toBe(2);
    expect(res.data.logs.map((l: { message: string }) => l.message).sort()).toEqual(['step one', 'step two']);
    const none = await call(ctx.apiKey.plainKey, 'find_correlated_logs', { identifier: 'nope' });
    expect(none.data.logs).toEqual([]);
  });

  it('log_patterns returns counts, one example per pattern and the query that finds it', async () => {
    const ctx = await createTestContext();
    for (let i = 0; i < 4; i++) {
      await createTestLog({ projectId: ctx.project.id, message: `user ${i} logged in`, time: new Date(Date.now() - 60_000 + i) });
    }
    const res = await call(ctx.apiKey.plainKey, 'log_patterns', { compare: 'previous' });
    expect(res.data).toMatchObject({ total: 4, sampled: 4, countsAreEstimates: false, comparison: 'not_enough_data' });
    expect(res.data.patterns).toEqual([
      {
        template: 'user <num> logged in',
        service: expect.any(String),
        count: 4,
        share: 1,
        levels: { info: 4 },
        example: expect.stringMatching(/^user \d logged in$/),
        query: expect.stringContaining('~("^user .* logged in$")'),
        queryIsApproximate: false,
      },
    ]);
    const bad = await call(ctx.apiKey.plainKey, 'log_patterns', { query: '(level:error' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('Invalid query');
  });
});
