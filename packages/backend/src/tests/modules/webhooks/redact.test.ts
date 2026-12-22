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

  it('masks a secret cut in half at the end of a truncated reply', () => {
    const delivery = { url: 'https://e.com/x', metadata: { headers: { Authorization: 'Bearer hdr-secret-0123456789' } } };
    const stored = ('x'.repeat(480) + ' Bearer hdr-secret-0123456789').slice(0, 500);

    const text = redactText(stored, deliverySecrets(delivery))!;

    expect(text).not.toContain('hdr-s');
    expect(text.endsWith('***')).toBe(true);
  });

  it('removes a short path token', () => {
    const secrets = deliverySecrets({ url: 'https://example.com/h/s3cr3tTok3n', metadata: null });
    expect(redactText('Cannot POST /h/s3cr3tTok3n', secrets)).not.toContain('s3cr3tTok3n');
    expect(redactText('bad token s3cr3tTok3n', secrets)).toBe('bad token ***');
  });

  it('does not blank ordinary words because of a short user name or password', () => {
    const secrets = deliverySecrets({ url: 'https://api:pw@example.com/x', metadata: null });
    expect(redactText('invalid api message', secrets)).toBe('invalid api message');
  });
});
