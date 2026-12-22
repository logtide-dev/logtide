import { describe, it, expect } from 'vitest';
import { deliverySecrets, redactText } from '../../../modules/webhooks/redact.js';

const TOKEN = 'xoxAbCdEfGhIjKlMnOpQrStUv';

describe('redactText', () => {
  it('removes the secrets of a delivery from any text', () => {
    const secrets = deliverySecrets({
      url: `https://hooks.example.com/services/T1/${TOKEN}?sig=s3cr3tsig`,
      metadata: {
        signingSecret: 'whsec_123456',
        headers: { Authorization: 'Bearer tok-abcdef', 'X-Env': 'prod' },
        payload: { routing_key: 'R0UTINGKEY' },
      },
    });
    const text = redactText(
      `failed ${TOKEN} s3cr3tsig whsec_123456 tok-abcdef R0UTINGKEY in prod`,
      secrets
    );
    expect(text).toBe('failed *** *** *** *** *** in prod');
  });

  it('cuts any address down to its host', () => {
    expect(redactText('Failed to parse URL from https://user:pw@h.example/a/b?c=1 now', [])).toBe(
      'Failed to parse URL from https://h.example/... now'
    );
  });

  it('keeps null and short harmless values', () => {
    expect(redactText(null, ['x'])).toBeNull();
    expect(deliverySecrets({ url: 'https://e.com/services', metadata: null })).not.toContain('services');
  });
});
