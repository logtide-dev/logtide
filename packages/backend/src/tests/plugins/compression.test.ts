import { gunzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import compressionPlugin, { COMPRESSION_MIN_BYTES } from '../../plugins/compression.js';

describe('compression plugin', () => {
  const app = Fastify();
  const rows = Array.from({ length: 500 }, (_, i) => ({ id: i, name: 'GET /ünïcode' }));

  beforeAll(async () => {
    await app.register(compressionPlugin);
    app.get('/big', async () => rows);
    app.get('/small', async () => ({ ok: true }));
    app.get('/text', async (_req, reply) => reply.type('text/csv').send('a,b\n'.repeat(5_000)));
    app.get('/fail', async (_req, reply) => reply.code(400).send({ error: 'x'.repeat(COMPRESSION_MIN_BYTES) }));
    await app.ready();
  });
  afterAll(() => app.close());

  const get = (url: string, encoding?: string) => app.inject({ url, headers: encoding ? { 'accept-encoding': encoding } : {} });

  it('gzips a large answer, with the right length and the same content', async () => {
    const res = await get('/big', 'gzip, deflate, br');
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.headers.vary).toContain('Accept-Encoding');
    expect(Number(res.headers['content-length'])).toBe(res.rawPayload.length);
    expect(res.rawPayload.length).toBeLessThan(JSON.stringify(rows).length / 5);
    expect(JSON.parse(gunzipSync(res.rawPayload).toString())).toEqual(rows);
  });

  it.each([undefined, 'br', 'gzip;q=0', 'identity'])('sends it as it is to a client that takes %s', async (encoding) => {
    const res = await get('/big', encoding);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.json()).toEqual(rows);
  });

  it('leaves small answers and other types alone, and keeps the status', async () => {
    expect((await get('/small', 'gzip')).headers['content-encoding']).toBeUndefined();
    expect((await get('/text', 'gzip')).headers['content-encoding']).toBeUndefined();
    const failed = await get('/fail', 'gzip;q=0.5');
    expect(failed.statusCode).toBe(400);
    expect(failed.headers['content-encoding']).toBe('gzip');
  });
});
