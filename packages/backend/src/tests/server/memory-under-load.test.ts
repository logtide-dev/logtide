/** Large bodies sent together leave a server with a 512 MB heap alive. No database: see fixtures/memory-server.ts. */
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SIZE = 5.6 * 1024 * 1024;
const TOGETHER = 9;

/** `open`, as many `item` as fit in `size`, `close`. */
const filled = (open: string, item: string, close: string, size = SIZE) =>
  open + new Array(Math.floor((size - open.length - close.length) / (item.length + 1))).fill(item).join(',') + close;

const log = (values: string, item: string, close = '') =>
  filled(`{"logs":[{"service":"a","level":"info","message":"m","metadata":{"a":[${values}`, item, `${close}]}}]}`);
const otlp = filled('{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"body":{"arrayValue":{"values":[', '{}', ']}}}]}]}]}');

describe('a server with a heap of 512 MB', () => {
  let child: ChildProcess;
  let port: number;
  let output = '';

  beforeAll(async () => {
    child = spawn(process.execPath, ['--max-old-space-size=512', '--import', 'tsx', 'src/tests/fixtures/memory-server.ts'], {
      cwd: path.resolve(__dirname, '../../..'),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'development',
        DATABASE_URL: 'postgresql://none:none@127.0.0.1:1/none',
        REDIS_URL: '',
        STORAGE_ENGINE: 'timescale',
        API_KEY_SECRET: 'x'.repeat(32),
        RATE_LIMIT_MAX: '100000',
      },
    });
    port = await new Promise<number>((resolve, reject) => {
      const read = (data: Buffer) => {
        output = (output + data).slice(-20_000);
        const listening = /listening on (\d+)/.exec(output);
        if (listening) resolve(Number(listening[1]));
      };
      child.stdout!.on('data', read);
      child.stderr!.on('data', read);
      child.once('exit', () => reject(new Error(output)));
    });
  }, 60_000);
  afterAll(() => {
    child.kill('SIGKILL');
  });

  const send = (url: string, body: string, type = 'application/json') =>
    new Promise<{ status: number; retryAfter?: string; ms: number }>((resolve, reject) => {
      const from = Date.now();
      const request = http.request(
        { port, host: '127.0.0.1', path: url, method: 'POST', agent: false, headers: { 'content-type': type, 'content-length': Buffer.byteLength(body), 'x-api-key': 'k' } },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode!, retryAfter: res.headers['retry-after'], ms: Date.now() - from }));
        }
      );
      request.on('error', reject);
      request.end(body);
    });
  const health = () =>
    new Promise<number>((resolve, reject) => {
      http.get({ port, host: '127.0.0.1', path: '/health', agent: false }, (res) => (res.resume(), resolve(res.statusCode!))).on('error', reject);
    });
  const small = JSON.stringify({ logs: [{ service: 'a', level: 'info', message: 'small' }] });

  it.each<[string, string, string, string?]>([
    ['a batch of many empty objects', '/api/v1/ingest', log('', '{}')],
    ['a batch of many fields', '/api/v1/ingest', log('', '{"abc":1}')],
    ['a batch of numbers', '/api/v1/ingest', log('', '1')],
    ['a batch of escaped text', '/api/v1/ingest', log('"', '\\u00e9\\n', '"')],
    ['a single log', '/api/v1/ingest/single', filled('{"message":"m","metadata":{"a":[', '{}', ']}}')],
    ['an OTLP export', '/v1/otlp/logs', otlp],
    ['an OTLP export with another content type', '/v1/otlp/logs', otlp, 'text/plain'],
    ['an event of a receiver', '/api/v1/receivers/33333333-3333-4333-8333-333333333333/x', filled('{"a":[', '{}', ']}')],
    ['a request without sign-in', '/api/v1/auth/login', filled('{"a":[', '{}', ']}', 1024 * 1024)],
  ])('stays alive with %s, nine at once', async (_name, url, body, type) => {
    const answers = await Promise.all(Array.from({ length: TOGETHER }, () => send(url, body, type)));
    for (const { status, retryAfter } of answers) {
      expect([200, 400, 404, 503]).toContain(status);
      if (status === 503) expect(retryAfter).toBe('5');
    }
    expect(answers.some(({ status }) => status !== 503)).toBe(true);
    expect(await health()).toBe(200);
    // The room is back.
    expect((await send('/api/v1/ingest', small)).status).toBe(200);
    expect(child.exitCode).toBeNull();
  }, 60_000);

  it('answers small requests while large ones wait', async () => {
    let done = false;
    const body = log('', '{}');
    const large = Promise.all(Array.from({ length: TOGETHER }, () => send('/api/v1/ingest', body))).then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const answer = await send('/api/v1/ingest', small);
    expect(done).toBe(false);
    expect(answer.status).toBe(200);
    await large;
  }, 60_000);
});
