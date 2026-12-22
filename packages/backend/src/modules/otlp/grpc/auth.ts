/**
 * Who a gRPC call comes from: the same key, allowlist and request limit as the
 * OTLP HTTP routes. The key is in x-api-key or in authorization: Bearer.
 */
import * as grpc from '@grpc/grpc-js';
import { config } from '../../../config/index.js';
import { apiKeysService } from '../../api-keys/service.js';
import { isAllowedByAllowlist, normalizeIp } from '../../auth/origin-allowlist.js';
import { asIngestError } from '../../ingestion/storage-write.js';
import { credentialKey } from '../../../utils/rate-limit-key.js';
import type { RateLimitStore } from '../../../utils/rate-limit-store.js';
import { clientIp } from './client-ip.js';
import { GrpcStatusError } from './status.js';
import type { CallOrigin, OtlpGrpcDeps, OtlpSignal } from './server.js';

/** The counter of the HTTP route of each signal. */
export type SignalStores = Record<OtlpSignal, RateLimitStore>;

async function assertWithinRateLimit(store: RateLimitStore, key: string): Promise<void> {
  const { current, ttl } = await new Promise<{ current: number; ttl: number }>((resolve, reject) => {
    store.incr(key, (error, result) => (error ? reject(error) : resolve(result!)), config.RATE_LIMIT_WINDOW, config.RATE_LIMIT_MAX);
  }).catch((err: unknown) => {
    throw asIngestError(err);
  });
  if (current > config.RATE_LIMIT_MAX) {
    const seconds = Math.max(1, Math.ceil(ttl / 1000));
    throw new GrpcStatusError(grpc.status.RESOURCE_EXHAUSTED, `Rate limit exceeded, retry in ${seconds} seconds`, seconds);
  }
}

export function createAuthenticator(stores: SignalStores): OtlpGrpcDeps['authenticate'] {
  return async (metadata: grpc.Metadata, { signal, peer }: CallOrigin) => {
    const header = (name: string) => {
      const value = metadata.get(name)[0];
      return typeof value === 'string' ? value : undefined;
    };
    const authorization = header('authorization');
    const apiKey = header('x-api-key') || (authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined);
    if (!apiKey) {
      throw new GrpcStatusError(grpc.status.UNAUTHENTICATED, 'Unauthorized: Missing or invalid API key');
    }

    // A key that cannot be looked up is not a wrong key.
    const key = await apiKeysService.verifyApiKey(apiKey).catch((err: unknown) => {
      throw asIngestError(err);
    });
    if (!key) {
      await apiKeysService.recordRevokedKeyAttempt(apiKey);
      throw new GrpcStatusError(grpc.status.UNAUTHENTICATED, 'Unauthorized: Missing or invalid API key');
    }

    const ip = clientIp(peer, header('x-forwarded-for'), config.TRUST_PROXY);
    if (!isAllowedByAllowlist(key.allowedOrigins, header('origin'), ip)) {
      throw new GrpcStatusError(
        grpc.status.PERMISSION_DENIED,
        `Request origin or IP not in API key allowlist (request IP: ${ip ? normalizeIp(ip) : 'unknown'})`
      );
    }

    // The key is verified: the counter is the one it has over HTTP.
    await assertWithinRateLimit(stores[signal], credentialKey(apiKey));
    return { projectId: key.projectId, organizationId: key.organizationId };
  };
}
