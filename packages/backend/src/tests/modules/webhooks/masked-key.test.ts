import { describe, expect, it } from 'vitest';
import { maskedKey } from '../../../modules/webhooks/masked-key.js';

const RULE = '11111111-1111-4111-8111-111111111111';
const CHANNEL = '22222222-2222-4222-8222-222222222222';

describe('maskedKey', () => {
  it('hides the group and keeps rule, action and channel', () => {
    const masked = maskedKey(`alert:${RULE}:service=checkout`);
    expect(masked).toMatch(new RegExp(`^alert:${RULE}:[0-9a-f]{64}$`));
    expect(maskedKey(`alert:${RULE}:service=checkout:resolve:${CHANNEL}`)).toBe(`${masked}:resolve:${CHANNEL}`);
    expect(maskedKey(`alert:${RULE}:service=other`)).not.toBe(masked);
  });

  it('is stable and leaves other keys alone', () => {
    const masked = maskedKey(`alert:${RULE}:service=a:b\nc`);
    expect(maskedKey(masked)).toBe(masked);
    expect(maskedKey(`${masked}:trigger:${CHANNEL}`)).toBe(`${masked}:trigger:${CHANNEL}`);
    for (const key of [`alert:${RULE}`, `alert:${RULE}:trigger:${CHANNEL}`, `incident:${RULE}`, 'monitor:1']) {
      expect(maskedKey(key)).toBe(key);
    }
  });
});
