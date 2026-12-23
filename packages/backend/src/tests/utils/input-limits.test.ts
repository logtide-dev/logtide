import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { boundedRecord, channelIdsSchema, emailRecipientsSchema } from '../../utils/input-limits.js';

const addresses = (n: number) => Array.from({ length: n }, (_, i) => `user${i}@example.com`);
const ids = (n: number) => Array(n).fill('b0000000-0000-4000-8000-000000000001');
const map = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 'v']));

describe('request maxima', () => {
  it('takes 50 recipients and 100 channels, and names the limit past them', () => {
    expect(emailRecipientsSchema.safeParse(addresses(50)).success).toBe(true);
    expect(emailRecipientsSchema.safeParse(addresses(51)).error?.issues[0].message).toBe('At most 50 recipients');
    expect(channelIdsSchema.safeParse(ids(100)).success).toBe(true);
    expect(channelIdsSchema.safeParse(ids(101)).error?.issues[0].message).toBe('At most 100 destinations');
  });

  it('counts the entries of a map before reading them', () => {
    const headers = boundedRecord(z.string().max(4096), 50, 'At most 50 headers');
    expect(headers.safeParse(map(50)).success).toBe(true);
    const many = Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${i}`, i]));
    const refused = headers.safeParse(many);
    expect(refused.error?.issues).toHaveLength(1);
    expect(refused.error?.issues[0].message).toBe('At most 50 headers');
  });
});
