// Fastify's own parser, on a route that takes a large body (real app).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { build } from '../../server.js';
import { createTestContext } from '../helpers/factories.js';

describe('a large JSON body outside batch ingestion', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await build();
    await app.ready();
  });
  afterAll(() => app.close());

  const send = (payload: string) =>
    app.inject({ method: 'POST', url: `/api/v1/receivers/00000000-0000-4000-8000-000000000000/${'0'.repeat(32)}`, headers: { 'content-type': 'application/json' }, payload });

  it('is refused before it is parsed when it holds too many objects', async () => {
    const res = await send('[' + new Array(2_100_000).fill('{}').join(',') + ']');
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toContain('smaller batches');
  });

  it('is parsed as before otherwise', async () => {
    const res = await send(JSON.stringify({ message: 'x'.repeat(2 * 1024 * 1024) }));
    expect(res.statusCode).not.toBe(413);
    expect(res.statusCode).toBeLessThan(500);
  });

  it('is refused on the OTLP routes too', async () => {
    const ctx = await createTestContext();
    const payload = '{"resourceLogs":[' + new Array(2_100_000).fill('{}').join(',') + ']}';
    for (const url of ['/v1/otlp/logs', '/v1/otlp/traces', '/v1/otlp/metrics']) {
      const res = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', 'x-api-key': ctx.apiKey.plainKey }, payload });
      expect([url, res.statusCode]).toEqual([url, 413]);
    }
  });
});
