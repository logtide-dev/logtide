import { createHash } from 'node:crypto';
import { ACCESS_TOKEN_PREFIX } from '@logtide/shared';
import { apiKeysService } from '../modules/api-keys/service.js';
import { accessTokensService } from '../modules/access-tokens/service.js';
import { usersService } from '../modules/users/service.js';
import { matchesServiceToken } from '../modules/auth/middleware.js';
import { addressKey } from './address-key.js';

export { addressKey };

export interface RateLimitedRequest {
  headers: Record<string, any>;
  ip: string;
  /** Set by the auth plugin once it has verified the X-API-Key header. */
  apiKeyId?: string;
}

/**
 * The counter of one credential. It is hashed so raw API keys and bearer tokens
 * never land in the rate-limit store (Redis keys are visible to anyone with
 * Redis access). Only for a credential that has been verified.
 */
export function credentialKey(credential: string): string {
  return `key:${createHash('sha256').update(credential).digest('hex').slice(0, 32)}`;
}

/** For routes that count by address whoever is asking: sign-in and the like. */
export const keyByIp = (request: { ip: string }): string => addressKey(request.ip);

async function isValid(credential: string, fromKeyHeader: boolean): Promise<boolean> {
  if (credential.startsWith(ACCESS_TOKEN_PREFIX)) return !!(await accessTokensService.verify(credential));
  if (!fromKeyHeader) {
    if (matchesServiceToken(credential) || (await usersService.validateSession(credential))) return true;
  }
  return !!(await apiKeysService.verifyApiKey(credential));
}

/**
 * Rate-limit key: per credential when the one sent is valid, else per client IP.
 * A header is only a claim: a counter of its own is for a verified one.
 */
export async function rateLimitKeyGenerator(request: RateLimitedRequest): Promise<string> {
  const apiKey = request.headers['x-api-key'];
  const credential = apiKey || request.headers['authorization']?.replace('Bearer ', '');
  if (!credential) return keyByIp(request);

  // Already verified on the way in: ingestion costs no lookup more.
  if (apiKey && request.apiKeyId) return credentialKey(String(apiKey));

  // A credential that cannot be checked right now counts with its address.
  const valid = await isValid(String(credential), !!apiKey).catch(() => false);
  return valid ? credentialKey(String(credential)) : keyByIp(request);
}
