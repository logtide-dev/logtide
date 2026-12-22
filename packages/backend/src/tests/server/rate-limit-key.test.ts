import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';

const valid = vi.hoisted(() => ({ apiKeys: new Set<string>(), sessions: new Set<string>() }));
vi.mock('../../modules/api-keys/service.js', () => ({
  apiKeysService: { verifyApiKey: async (k: string) => (valid.apiKeys.has(k) ? { id: 'k' } : null) },
}));
vi.mock('../../modules/users/service.js', () => ({
  usersService: { validateSession: async (t: string) => (valid.sessions.has(t) ? { id: 'u' } : null) },
}));

import { rateLimitKeyGenerator, credentialKey, addressKey } from '../../utils/rate-limit-key.js';

const sha = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 32);

describe('rate limit key generator', () => {
  const secret = 'lp_' + 'k'.repeat(40);
  const bearer = 's'.repeat(64);
  valid.apiKeys.add(secret).add(secret + 'x');
  valid.sessions.add(bearer);

  it('never embeds the raw API key or bearer token', async () => {
    const byKey = await rateLimitKeyGenerator({ headers: { 'x-api-key': secret }, ip: '1.2.3.4' });
    const bySession = await rateLimitKeyGenerator({ headers: { authorization: `Bearer ${bearer}` }, ip: '1.2.3.4' });
    expect(byKey).toBe(`key:${sha(secret)}`);
    expect(bySession).toBe(`key:${sha(bearer)}`);
    expect(credentialKey(secret)).toBe(byKey);
  });

  it('is stable per valid credential and distinct across them', async () => {
    const a = await rateLimitKeyGenerator({ headers: { 'x-api-key': secret }, ip: '1.1.1.1' });
    const b = await rateLimitKeyGenerator({ headers: { 'x-api-key': secret }, ip: '2.2.2.2' });
    const c = await rateLimitKeyGenerator({ headers: { 'x-api-key': secret + 'x' }, ip: '1.1.1.1' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('takes the word of the auth plugin for a key it has verified', async () => {
    const key = await rateLimitKeyGenerator({ headers: { 'x-api-key': 'not-looked-up' }, ip: '1.1.1.1', apiKeyId: 'id' });
    expect(key).toBe(credentialKey('not-looked-up'));
  });

  it('counts an unverified credential with its address', async () => {
    for (const headers of [{ 'x-api-key': 'lp_unknown' }, { authorization: 'Bearer unknown' }, {}]) {
      expect(await rateLimitKeyGenerator({ headers, ip: '9.9.9.9' })).toBe('9.9.9.9');
    }
  });

  it('counts IPv6 addresses by their /64 and IPv4 one by one', async () => {
    expect(addressKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:DB8:0001:0002:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(addressKey('2001:db8:1:3::1')).not.toBe(addressKey('2001:db8:1:2::1'));
    expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(addressKey('::ffff:10.0.0.1')).toBe('10.0.0.1');
    expect(addressKey('10.0.0.1')).toBe('10.0.0.1');
    expect(await rateLimitKeyGenerator({ headers: {}, ip: '2001:db8:1:2::9' })).toBe('2001:db8:1:2::/64');
  });
});
