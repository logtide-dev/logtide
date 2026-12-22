/**
 * OTLP over gRPC against the real services: what is stored and billed is what
 * the same message gives over HTTP, and each refusal has its status.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as grpc from '@grpc/grpc-js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createRequire } from 'node:module';
import type { FastifyInstance } from 'fastify';
import { build } from '../../../../server.js';
import { config } from '../../../../config/index.js';
import { db } from '../../../../database/index.js';
import { reservoir } from '../../../../database/reservoir.js';
import { apiKeysService } from '../../../../modules/api-keys/service.js';
import { metering, type MeteringEvent } from '../../../../modules/metering/index.js';
import { capabilities, quotaFlagCache } from '../../../../capabilities/index.js';
import { startOtlpGrpc, type OtlpGrpcSettings } from '../../../../modules/otlp/grpc/start.js';
import { getOtlpGrpcState } from '../../../../modules/otlp/grpc/state.js';
import { createTestContext } from '../../../helpers/factories.js';
import { call, connect, PATHS } from './client.js';

const require = createRequire(import.meta.url);
const $root = require('@opentelemetry/otlp-transformer/build/esm/generated/root.js');
const collector = $root.opentelemetry.proto.collector;

type Signal = 'logs' | 'traces' | 'metrics';
const types = {
  logs: [collector.logs.v1.ExportLogsServiceRequest, collector.logs.v1.ExportLogsServiceResponse],
  traces: [collector.trace.v1.ExportTraceServiceRequest, collector.trace.v1.ExportTraceServiceResponse],
  metrics: [collector.metrics.v1.ExportMetricsServiceRequest, collector.metrics.v1.ExportMetricsServiceResponse],
} as const;

const encode = (signal: Signal, body: object): Buffer =>
  Buffer.from(types[signal][0].encode(types[signal][0].fromObject(body)).finish());
const decoded = (signal: Signal, bytes: Buffer | null) =>
  types[signal][1].toObject(types[signal][1].decode(bytes ?? Buffer.alloc(0)), { longs: Number });

const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const nanos = `${Date.now()}000000`;
const resource = { attributes: [attr('service.name', 'checkout'), attr('host.name', 'h1')] };
const traceId = Buffer.from('4bf92f3577b34da6a3ce929d0e0e4736', 'hex');
const spanId = Buffer.from('00f067aa0ba902b7', 'hex');

const bodies: Record<Signal, object> = {
  logs: {
    resourceLogs: [{ resource, scopeLogs: [{ scope: { name: 'lib' }, logRecords: [
      { timeUnixNano: nanos, severityNumber: 9, body: { stringValue: 'paid order 42' }, attributes: [attr('order', '42')], traceId, spanId },
      { timeUnixNano: nanos, severityNumber: 17, body: { kvlistValue: { values: [attr('message', 'card refused')] } } },
    ] }] }],
  },
  traces: {
    resourceSpans: [{ resource, scopeSpans: [{ spans: [
      { traceId, spanId, name: 'POST /pay', kind: 2, startTimeUnixNano: nanos, endTimeUnixNano: nanos, attributes: [attr('http.method', 'POST')] },
    ] }] }],
  },
  metrics: {
    resourceMetrics: [{ resource, scopeMetrics: [{ metrics: [
      { name: 'queue.depth', unit: '1', gauge: { dataPoints: [{ timeUnixNano: nanos, asDouble: 7.5, attributes: [attr('queue', 'mail')] }] } },
    ] }] }],
  },
};

const TABLES = { logs: 'logs', traces: 'spans', metrics: 'metrics' } as const;
const settings: OtlpGrpcSettings = { OTLP_GRPC_ENABLED: true, OTLP_GRPC_PORT: '14317', HOST: '127.0.0.1' };
const PORT = 14317;

describe('OTLP over gRPC', () => {
  let app: FastifyInstance;
  let stop: () => Promise<void>;
  let client: grpc.Client;
  let events: MeteringEvent[];
  const limit = config.RATE_LIMIT_MAX;

  beforeAll(async () => {
    config.RATE_LIMIT_MAX = 6;
    app = await build();
    await app.ready();
    stop = await startOtlpGrpc(app.rateLimitStoreOf, settings);
    client = connect(PORT);
  });
  afterAll(async () => {
    config.RATE_LIMIT_MAX = limit;
    client.close();
    await stop();
    await app.close();
  });
  beforeEach(() => {
    events = [];
    vi.spyOn(metering, 'record').mockImplementation((e) => void events.push(e));
  });
  afterEach(() => vi.restoreAllMocks());

  const send = (signal: Signal, apiKey: string, body: Buffer = encode(signal, bodies[signal]), headers: Record<string, string> = {}) =>
    call(client, PATHS[signal], body, { 'x-api-key': apiKey, ...headers });
  const post = (signal: Signal, apiKey: string, body: Buffer = encode(signal, bodies[signal])) =>
    app.inject({
      method: 'POST',
      url: `/v1/otlp/${signal}`,
      headers: { 'x-api-key': apiKey, 'content-type': 'application/x-protobuf' },
      payload: body,
    });

  const project = async () => {
    const ctx = await createTestContext();
    return { key: ctx.apiKey.plainKey, id: ctx.project.id, organizationId: ctx.organization.id, apiKeyId: ctx.apiKey.id };
  };
  const rows = async (signal: Signal, projectId: string) => {
    const found = await db.selectFrom(TABLES[signal] as 'logs').selectAll().where('project_id', '=', projectId).execute();
    return found
      .map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !['id', 'project_id', 'organization_id', 'created_at'].includes(k))))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  };
  const billed = (projectId: string) =>
    events
      .filter((e) => e.projectId === projectId && /\.ingested\./.test(e.type))
      .map((e) => [e.type, e.quantity])
      .sort();

  it.each(['logs', 'traces', 'metrics'] as const)('stores and bills %s as HTTP does', async (signal) => {
    const overHttp = await project();
    const overGrpc = await project();

    expect((await post(signal, overHttp.key)).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    const sentOverHttp = await rows(signal, overHttp.id);
    // A span id and start time belong to one project: make room for the same ones.
    await db.deleteFrom('spans').where('project_id', '=', overHttp.id).execute();
    await db.deleteFrom('traces').where('project_id', '=', overHttp.id).execute();
    const answer = await send(signal, overGrpc.key);
    expect(answer.code).toBe(grpc.status.OK);
    // A full success leaves partial_success unset.
    expect(answer.response).toHaveLength(0);
    await vi.waitFor(() => expect(billed(overGrpc.id).length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 100));

    const stored = await rows(signal, overGrpc.id);
    expect(stored.length).toBeGreaterThan(0);
    expect(stored).toEqual(sentOverHttp);
    expect(billed(overGrpc.id)).toEqual(billed(overHttp.id));
  });

  it('accepts the key as a bearer token', async () => {
    const p = await project();
    const answer = await call(client, PATHS.logs, encode('logs', bodies.logs), { authorization: `Bearer ${p.key}` });
    expect(answer.code).toBe(grpc.status.OK);
  });

  it('answers UNAUTHENTICATED without a key, with a wrong one and with a revoked one', async () => {
    const p = await project();
    expect((await call(client, PATHS.logs, encode('logs', bodies.logs))).code).toBe(grpc.status.UNAUTHENTICATED);
    expect((await send('logs', 'lp_nope')).code).toBe(grpc.status.UNAUTHENTICATED);
    await apiKeysService.revokeApiKey(p.apiKeyId, p.id);
    expect((await send('logs', p.key)).code).toBe(grpc.status.UNAUTHENTICATED);
    expect(await rows('logs', p.id)).toHaveLength(0);
  });

  it('applies the allowlist of the key', async () => {
    const p = await project();
    await db.updateTable('api_keys').set({ allowed_origins: ['203.0.113.5'] }).where('id', '=', p.apiKeyId).execute();
    expect((await send('logs', p.key)).code).toBe(grpc.status.PERMISSION_DENIED);
    expect(await rows('logs', p.id)).toHaveLength(0);
  });

  it.each(['logs', 'traces', 'metrics'] as const)('%s: answers UNAVAILABLE and bills nothing when storage fails', async (signal) => {
    const p = await project();
    const write = { logs: 'ingestReturning', traces: 'ingestSpans', metrics: 'ingestMetrics' } as const;
    vi.spyOn(reservoir, write[signal]).mockRejectedValue(new Error('connection terminated'));
    const answer = await send(signal, p.key);
    expect(answer).toMatchObject({ code: grpc.status.UNAVAILABLE, retrySeconds: 5 });
    expect(answer.details).not.toContain('terminated');
    expect(billed(p.id)).toEqual([]);
  });

  it.each(['logs', 'traces', 'metrics'] as const)('%s: answers UNAVAILABLE when the key cannot be checked', async (signal) => {
    vi.spyOn(apiKeysService, 'verifyApiKey').mockRejectedValue(new Error('connection terminated'));
    expect(await send(signal, 'lp_any')).toMatchObject({ code: grpc.status.UNAVAILABLE, retrySeconds: 5 });
  });

  it.each(['logs', 'traces', 'metrics'] as const)('%s: answers INVALID_ARGUMENT to bytes that are not protobuf', async (signal) => {
    const p = await project();
    expect((await send(signal, p.key, Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0x0f]))).code).toBe(grpc.status.INVALID_ARGUMENT);
  });

  it('answers OK with a partial success when a span is refused', async () => {
    const p = await project();
    const body = encode('traces', {
      resourceSpans: [{ resource, scopeSpans: [{ spans: [
        { traceId, spanId, name: 'ok', startTimeUnixNano: nanos, endTimeUnixNano: nanos },
        { traceId: Buffer.alloc(16), spanId, name: 'bad', startTimeUnixNano: nanos, endTimeUnixNano: nanos },
      ] }] }],
    });
    const answer = await send('traces', p.key, body);
    expect(answer.code).toBe(grpc.status.OK);
    expect(decoded('traces', answer.response).partialSuccess).toMatchObject({ rejectedSpans: 1 });
  });

  it('answers RESOURCE_EXHAUSTED without a delay over a usage quota', async () => {
    const p = await project();
    await db
      .insertInto('organization_entitlements')
      .values({ organization_id: p.organizationId, capability: 'telemetry.max_bytes_monthly', enabled: null, limit_value: 1 })
      .execute();
    capabilities.invalidate(p.organizationId);
    quotaFlagCache.setOrgFlags(p.organizationId, { 'telemetry.max_bytes_monthly': true });
    for (const signal of ['logs', 'traces', 'metrics'] as const) {
      expect(await send(signal, p.key), signal).toMatchObject({ code: grpc.status.RESOURCE_EXHAUSTED, retrySeconds: null });
      expect(await rows(signal, p.id)).toHaveLength(0);
    }
  });

  it('counts its requests with the ones of HTTP', async () => {
    const p = await project();
    for (let i = 0; i < 4; i++) expect((await post('logs', p.key)).statusCode).toBe(200);
    expect((await send('logs', p.key)).code).toBe(grpc.status.OK);
    expect((await send('logs', p.key)).code).toBe(grpc.status.OK);
    const over = await send('logs', p.key);
    expect(over.code).toBe(grpc.status.RESOURCE_EXHAUSTED);
    expect(over.retrySeconds).toBeGreaterThan(0);
    // And the real error handler answers the protobuf client with a Status.
    const limited = await post('logs', p.key);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['content-type']).toBe('application/x-protobuf');
    expect(limited.rawPayload.toString('latin1')).toContain('Rate limit exceeded');
    // Each signal has its own limit, as over HTTP.
    expect((await send('traces', p.key)).code).toBe(grpc.status.OK);
  });

  describe('starting', () => {
    const file = (content: string) => {
      const target = path.join(mkdtempSync(path.join(tmpdir(), 'otlp-')), 'file.pem');
      writeFileSync(target, content);
      return target;
    };
    const start = (extra: Partial<OtlpGrpcSettings>) =>
      startOtlpGrpc(app.rateLimitStoreOf, { ...settings, OTLP_GRPC_PORT: '14318', ...extra });

    it('stays off when disabled', async () => {
      await (await start({ OTLP_GRPC_ENABLED: false }))();
      expect(getOtlpGrpcState().status).toBe('disabled');
    });

    it('reports a port that is taken and does not stop the process', async () => {
      const taken = net.createServer();
      await new Promise<void>((resolve) => taken.listen(14318, '127.0.0.1', () => resolve()));
      await (await start({}))();
      expect(getOtlpGrpcState()).toMatchObject({ status: 'failed', port: 14318, error: 'Port 14318 is already in use' });
      taken.close();
    });

    it.each([
      ['a port that is not a number', () => ({ OTLP_GRPC_PORT: 'grpc' })],
      ['a certificate without its key', () => ({ OTLP_GRPC_TLS_CERT: file('x') })],
      ['a certificate that is not one', () => ({ OTLP_GRPC_TLS_CERT: file('x'), OTLP_GRPC_TLS_KEY: file('y') })],
      ['a certificate file that is missing', () => ({ OTLP_GRPC_TLS_CERT: '/nope', OTLP_GRPC_TLS_KEY: '/nope' })],
      ['a wrong limit', () => ({ OTLP_GRPC_MAX_CONNECTIONS: '-1' })],
    ])('reports %s and does not stop the process', async (_name, extra) => {
      await (await start(extra()))();
      expect(getOtlpGrpcState()).toMatchObject({ status: 'failed' });
      expect(getOtlpGrpcState().error).toBeTruthy();
    });

    const hasOpenssl = (() => {
      try {
        execFileSync('openssl', ['version']);
        return true;
      } catch {
        return false;
      }
    })();

    it.skipIf(!hasOpenssl)('serves TLS with the certificate given', async () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'otlp-tls-'));
      const [cert, key] = [path.join(dir, 'cert.pem'), path.join(dir, 'key.pem')];
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', cert]);
      const close = await start({ OTLP_GRPC_TLS_CERT: cert, OTLP_GRPC_TLS_KEY: key });
      expect(getOtlpGrpcState()).toMatchObject({ status: 'listening', tls: true });
      const p = await project();
      const secure = connect(14318, {}, grpc.credentials.createSsl(readFileSync(cert)));
      expect((await call(secure, PATHS.logs, encode('logs', bodies.logs), { 'x-api-key': p.key })).code).toBe(grpc.status.OK);
      const plain = connect(14318);
      expect((await call(plain, PATHS.logs, encode('logs', bodies.logs), { 'x-api-key': p.key })).code).not.toBe(grpc.status.OK);
      secure.close();
      plain.close();
      await close();
    });
  });
});
