/**
 * Starts OTLP/gRPC from the configuration. A wrong setting, a certificate that
 * cannot be read or a port that is taken leaves the server off and says why;
 * it never stops the process.
 */
import { readFile } from 'node:fs/promises';
import { createSecureContext } from 'node:tls';
import { config } from '../../../config/index.js';
import type { RateLimitStore } from '../../../utils/rate-limit-store.js';
import { createAuthenticator, type SignalStores } from './auth.js';
import {
  startOtlpGrpcServer,
  DEFAULT_MAX_CONCURRENT_REQUESTS,
  DEFAULT_MAX_CONNECTIONS,
  type OtlpGrpcServer,
} from './server.js';
import { otlpGrpcHandlers } from './services.js';
import { setOtlpGrpcState } from './state.js';

export interface OtlpGrpcSettings {
  OTLP_GRPC_ENABLED: boolean;
  OTLP_GRPC_PORT: string;
  OTLP_GRPC_TLS_CERT?: string;
  OTLP_GRPC_TLS_KEY?: string;
  OTLP_GRPC_MAX_CONNECTIONS?: string;
  OTLP_GRPC_MAX_CONCURRENT_REQUESTS?: string;
  HOST: string;
}

/** The request counter of `POST /v1/otlp/<signal>`. */
export type RouteStore = (method: string, url: string) => RateLimitStore | undefined;

function positiveInteger(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error(`${name} must be a positive integer, got "${value}"`);
  return number;
}

async function certificate(settings: OtlpGrpcSettings) {
  const { OTLP_GRPC_TLS_CERT: certPath, OTLP_GRPC_TLS_KEY: keyPath } = settings;
  if (!certPath && !keyPath) return undefined;
  if (!certPath || !keyPath) throw new Error('OTLP_GRPC_TLS_CERT and OTLP_GRPC_TLS_KEY must be set together');
  const tls = { cert: await readFile(certPath), key: await readFile(keyPath) };
  // Throws on a file that is not a certificate or a key of another one.
  createSecureContext(tls);
  return tls;
}

const TLS_CHECK_MS = 60_000;

/**
 * Takes a renewed certificate without a restart. The files are read and
 * compared, which also follows the symlinks certbot and Kubernetes move.
 */
function watchCertificate(
  settings: OtlpGrpcSettings,
  server: OtlpGrpcServer,
  current: { cert: Buffer; key: Buffer },
  everyMs: number
): NodeJS.Timeout {
  let problem: string | null = null;
  const timer = setInterval(async () => {
    try {
      const next = (await certificate(settings))!;
      problem = null;
      if (next.cert.equals(current.cert) && next.key.equals(current.key)) return;
      current = next;
      server.reloadTls(next);
      console.log('[OTLP gRPC] Certificate reloaded');
    } catch (error) {
      // Half renewed, or wrong: the one in use stays, and it is said once.
      const reason = (error as Error).message;
      if (reason !== problem) console.error(`[OTLP gRPC] Certificate not reloaded: ${reason}`);
      problem = reason;
    }
  }, everyMs);
  timer.unref();
  return timer;
}

/** Returns what stops the server; it does nothing when it did not start. */
export async function startOtlpGrpc(
  routeStore: RouteStore,
  settings: OtlpGrpcSettings = config,
  tlsCheckMs = TLS_CHECK_MS
): Promise<() => Promise<void>> {
  const nothing = async () => {};
  if (!settings.OTLP_GRPC_ENABLED) {
    setOtlpGrpcState({ status: 'disabled' });
    return nothing;
  }

  let port: number | null = null;
  try {
    port = positiveInteger('OTLP_GRPC_PORT', settings.OTLP_GRPC_PORT, 4317);
    if (port > 65535) throw new Error(`OTLP_GRPC_PORT must be a port number, got "${port}"`);
    const tls = await certificate(settings);
    const stores = Object.fromEntries(
      (['logs', 'traces', 'metrics'] as const).map((signal) => {
        const store = routeStore('POST', `/v1/otlp/${signal}`);
        if (!store) throw new Error(`No request limit for /v1/otlp/${signal}`);
        return [signal, store];
      })
    ) as SignalStores;

    const server = await startOtlpGrpcServer(
      { authenticate: createAuthenticator(stores), handlers: otlpGrpcHandlers },
      {
        host: settings.HOST,
        port,
        tls,
        maxConnections: positiveInteger('OTLP_GRPC_MAX_CONNECTIONS', settings.OTLP_GRPC_MAX_CONNECTIONS, DEFAULT_MAX_CONNECTIONS),
        maxConcurrentRequests: positiveInteger(
          'OTLP_GRPC_MAX_CONCURRENT_REQUESTS',
          settings.OTLP_GRPC_MAX_CONCURRENT_REQUESTS,
          DEFAULT_MAX_CONCURRENT_REQUESTS
        ),
      }
    );
    setOtlpGrpcState({ status: 'listening', port: server.port, tls: Boolean(tls) });
    console.log(`[OTLP gRPC] Listening on ${settings.HOST}:${server.port}${tls ? ' with TLS' : ''}`);
    const watching = tls && watchCertificate(settings, server, tls, tlsCheckMs);
    return async () => {
      clearInterval(watching);
      await server.close();
      setOtlpGrpcState({ status: 'stopped' });
    };
  } catch (error) {
    const inUse = (error as { code?: string }).code === 'EADDRINUSE';
    const reason = inUse ? `Port ${port} is already in use` : (error as Error).message;
    setOtlpGrpcState({ status: 'failed', port, tls: Boolean(settings.OTLP_GRPC_TLS_CERT), error: reason });
    console.error(`[OTLP gRPC] Not started, the rest of LogTide runs: ${reason}`);
    return nothing;
  }
}
