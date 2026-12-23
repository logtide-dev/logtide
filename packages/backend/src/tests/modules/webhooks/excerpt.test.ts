import { describe, it, expect, vi } from 'vitest';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/ssrf-guard.js', () => ({ safeFetch: fetch, SsrfBlockedError: class extends Error {} }));
vi.mock('../../../queue/connection.js', () => ({ createQueue: () => ({ add: vi.fn() }) }));

import { deliverOnce } from '../../../modules/webhooks/dispatcher.js';

describe('response excerpt', () => {
  it('is redacted before it is cut, so no part of a secret survives the cut', async () => {
    const token = 'T0K3N' + 'abcdefghij'.repeat(4);
    fetch.mockResolvedValue(new Response('x'.repeat(470) + ' ' + token + ' tail', { status: 400 }));

    const result = await deliverOnce({
      url: `https://hooks.example.com/services/${token}`,
      body: {},
      organizationId: null,
      eventType: 'alert',
    });

    expect(result.responseExcerpt!.length).toBeLessThanOrEqual(500);
    expect(result.responseExcerpt).not.toContain('T0K3N');
  });
});
