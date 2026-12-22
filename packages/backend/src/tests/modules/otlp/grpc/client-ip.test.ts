import { describe, it, expect } from 'vitest';
import { clientIp } from '../../../../modules/otlp/grpc/client-ip.js';

const xff = '203.0.113.9, 10.0.0.2';

describe('client address of a gRPC call', () => {
  it('ignores X-Forwarded-For without TRUST_PROXY', () => {
    expect(clientIp('10.0.0.1', xff, false)).toBe('10.0.0.1');
  });
  it('counts hops as the HTTP side does', () => {
    expect(clientIp('10.0.0.1', xff, 1)).toBe('10.0.0.2');
    expect(clientIp('10.0.0.1', xff, 2)).toBe('203.0.113.9');
    expect(clientIp('10.0.0.1', xff, 5)).toBe('203.0.113.9');
    expect(clientIp('10.0.0.1', undefined, 1)).toBe('10.0.0.1');
  });
  it('trusts listed proxies only', () => {
    expect(clientIp('10.0.0.1', xff, ['10.0.0.0/8'])).toBe('203.0.113.9');
    expect(clientIp('192.0.2.1', xff, ['10.0.0.0/8'])).toBe('192.0.2.1');
    expect(clientIp('::ffff:10.0.0.1', xff, ['10.0.0.1'])).toBe('10.0.0.2');
  });
  it('takes the left-most address when every hop is trusted', () => {
    expect(clientIp('10.0.0.1', xff, true)).toBe('203.0.113.9');
  });
});
