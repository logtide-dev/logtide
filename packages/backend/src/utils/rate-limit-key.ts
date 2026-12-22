import { createHash } from 'node:crypto';

/**
 * Rate-limit key: per credential when one is sent, else per client IP. The
 * credential is hashed so raw API keys and bearer tokens never land in the
 * rate-limit store (Redis keys are visible to anyone with Redis access).
 */
export function rateLimitKeyGenerator(request: { headers: Record<string, any>; ip: string }): string {
  const credential = request.headers['x-api-key'] || request.headers['authorization']?.replace('Bearer ', '');
  if (!credential) return request.ip;
  return `key:${createHash('sha256').update(String(credential)).digest('hex').slice(0, 32)}`;
}
