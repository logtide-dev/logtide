import { describe, it, expect, vi, beforeEach, afterAll, beforeAll } from 'vitest';
import http from 'node:http';
import { gzipSync } from 'node:zlib';

vi.mock('../../../queue/connection.js', () => ({ createQueue: () => ({ add: vi.fn() }) }));

import { deliverOnce } from '../../../modules/webhooks/dispatcher.js';
import { runHttpCheck } from '../../../modules/monitoring/checker.js';
import { boundedFetch } from '../../../modules/auth/providers/oidc-provider.js';
import { findInBody } from '../../../utils/read-capped.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';

const CHUNK = 16 * 1024;

/** A body of `total` bytes handed out a chunk at a time, keeping count. */
function body(total: number, fill: (offset: number) => Uint8Array = () => new Uint8Array(CHUNK).fill(97)) {
  const seen = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (seen.pulled >= total) return controller.close();
      const chunk = fill(seen.pulled);
      seen.pulled += chunk.length;
      controller.enqueue(chunk);
    },
    cancel() {
      seen.cancelled = true;
    },
  });
  return { stream, seen };
}

const answerWith = (stream: ReadableStream<Uint8Array> | string, status: number) =>
  __setSafeFetchImpl(async () => new Response(stream, { status }));

const deliver = (url = 'https://93.184.216.34/hook') =>
  deliverOnce({ url, body: {}, organizationId: null, eventType: 'alert' });

beforeEach(() => __setSafeFetchImpl(null));
afterAll(() => __setSafeFetchImpl(null));

describe('the answer of a webhook', () => {
  it('is read up to a limit and the rest is cancelled', async () => {
    const { stream, seen } = body(8 * 1024 * 1024);
    answerWith(stream, 500);

    const result = await deliver();

    expect(result.statusCode).toBe(500);
    expect(result.responseExcerpt).toBe('a'.repeat(500));
    expect(seen.cancelled).toBe(true);
    expect(seen.pulled).toBeLessThan(256 * 1024);
  });

  it('is bounded for a rendered message too', async () => {
    const { stream, seen } = body(8 * 1024 * 1024);
    answerWith(stream, 400);
    const explainError = vi.fn((_status: number, text: string) => text);

    const result = await deliverOnce({
      url: 'https://93.184.216.34/hook',
      body: {},
      organizationId: null,
      eventType: 'alert',
      wire: {
        secrets: [],
        build: () => ({ url: 'https://93.184.216.34/send', method: 'POST', headers: {}, body: {} }),
        explainError,
      },
    });

    expect(result.error).toMatch(/^HTTP 400: a+$/);
    expect(explainError.mock.calls[0][1].length).toBeLessThanOrEqual(64 * 1024);
    expect(seen.cancelled).toBe(true);
  });

  it('shows an ordinary error text whole', async () => {
    answerWith('channel_not_found: there is no channel with this name', 404);

    const result = await deliver();

    expect(result.responseExcerpt).toBe('channel_not_found: there is no channel with this name');
  });

  it('keeps a secret hidden when the limit falls inside it', async () => {
    const token = 'T0K3N/+=' + 'k'.repeat(600);
    const written = encodeURIComponent(token);
    const text = written.repeat(Math.ceil((80 * 1024) / written.length));
    answerWith(text, 400);

    const result = await deliver(`https://93.184.216.34/hook?token=${written}`);

    expect(result.responseExcerpt).not.toContain('T0K3N');
    expect(result.responseExcerpt).not.toContain('kkkk');
  });
});

describe('the body a monitor looks into', () => {
  let server: http.Server;
  let base: string;
  const mb = (n: number) => ' '.repeat(n * 1024 * 1024);
  const big = gzipSync(Buffer.from('first-marker ' + mb(3) + 'third-megabyte' + mb(29) + ' last-marker'));

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-encoding': 'gzip' });
      res.end(big);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const check = (value: string) => runHttpCheck(base, 20, { bodyAssertion: { type: 'contains', value } }, true);

  it('is searched up to 10 MB, counted after inflating', async () => {
    expect((await check('first-marker')).status).toBe('up');
    expect((await check('third-megabyte')).status).toBe('up');
    expect(await check('last-marker')).toMatchObject({ status: 'down', errorCode: 'text_not_in_first_10mb' });
  });

  it('is searched across the pieces it arrives in', async () => {
    const pieces = ['<html>..</ht', 'm', 'l>'];
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          const piece = pieces.shift();
          if (piece === undefined) controller.close();
          else controller.enqueue(new TextEncoder().encode(piece));
        },
      })
    );
    await expect(findInBody(response, '</html>', 1024)).resolves.toEqual({ found: true, truncated: false });
  });
});

describe('the answer of an identity provider', () => {
  const answering = (stream: ReadableStream<Uint8Array> | string) =>
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(stream, { headers: { 'x-kept': 'yes' } }));

  it('is refused when it is far larger than any answer of its kind', async () => {
    const { stream, seen } = body(8 * 1024 * 1024);
    const spy = answering(stream);
    await expect(boundedFetch('https://idp.example/token', {})).rejects.toThrow('larger than');
    expect(seen.cancelled).toBe(true);
    spy.mockRestore();
  });

  it('is passed on as it came when it has an ordinary size', async () => {
    const spy = answering('{"issuer":"https://idp.example"}');
    const response = await boundedFetch('https://idp.example/token', {});
    expect(await response.json()).toEqual({ issuer: 'https://idp.example' });
    expect(response.headers.get('x-kept')).toBe('yes');
    spy.mockRestore();
  });
});
