import { describe, it, expect } from 'vitest';
import { ntfyProvider } from '../../../modules/notification-channels/providers/ntfy-provider.js';

const config = { serverUrl: 'https://ntfy.example.test/', topic: 'ops_alerts', token: 'tk_AgQdq7mVBoFD37zQVN29RhuMzNIz2' };
const link = 'https://logs.example.test/dashboard/incidents/1';
const message = { title: 'Monitor down: API', body: 'API is not responding', severity: 'critical' as const, link, action: 'trigger' as const, dedupKey: 'monitor:1' };

describe('ntfyProvider', () => {
  it('publishes JSON to the server root with a bearer token', () => {
    const request = ntfyProvider.buildRequest(config, message);
    expect(request.url).toBe('https://ntfy.example.test/');
    expect(request.headers).toEqual({ 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` });
    expect(request.body).toEqual({
      topic: 'ops_alerts',
      title: 'Monitor down: API',
      message: 'API is not responding\nSeverity: Critical',
      priority: 5,
      click: link,
    });
    expect(ntfyProvider.buildRequest({ ...config, token: undefined }, message).headers).not.toHaveProperty('Authorization');
    expect(ntfyProvider.buildRequest({ ...config, serverUrl: 'https://example.test/ntfy' }, message).url).toBe('https://example.test/ntfy/');
  });

  it('cuts by bytes, so the text never turns into an attachment', () => {
    const body = ntfyProvider.buildRequest(config, { ...message, title: 'è'.repeat(2000), body: '€'.repeat(5000) }).body as Record<string, string>;
    expect(Buffer.byteLength(body.message)).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(body.title)).toBeLessThanOrEqual(1024);
    expect(body.message.endsWith('...')).toBe(true);
    expect(body.message).not.toContain('\ufffd');
    expect(body.click).toBe(link);
  });

  it.each([
    ['quotes', '"'.repeat(5000)],
    ['control characters', '\u0001'.repeat(5000)],
    ['backslashes and newlines', '\\\n'.repeat(5000)],
  ])('keeps the JSON request under twice the message limit with %s', (_label, text) => {
    const body = ntfyProvider.buildRequest(config, { ...message, title: text, body: text }).body as Record<string, string>;
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(8192);
    expect(body.message.length).toBeGreaterThan(500);
    expect(body.click).toBe(link);
  });

  it('refuses addresses that would carry secrets in clear, and bad topics', () => {
    expect(ntfyProvider.isValid(config)).toBe(true);
    expect(ntfyProvider.isValid({ serverUrl: 'http://10.0.0.2:8080', topic: 'a' })).toBe(true);
    for (const bad of [
      { ...config, serverUrl: 'https://user:pass@ntfy.example.test' },
      { ...config, serverUrl: 'https://ntfy.example.test/?auth=abc' },
      { ...config, serverUrl: 'ftp://ntfy.example.test' },
      { ...config, topic: 'with space' },
      { ...config, topic: 't'.repeat(65) },
      { ...config, token: 'two\nlines' },
    ]) {
      expect(ntfyProvider.isValid(bad)).toBe(false);
    }
  });

  it('explains refusals', () => {
    const answer = '{"code":40301,"http":403,"error":"forbidden"}';
    expect(ntfyProvider.explainError(403, answer)).toBe('forbidden (check the access token and the topic permissions)');
    expect(ntfyProvider.explainError(429, '{"error":"limit reached: too many requests"}')).toBe('limit reached: too many requests');
    expect(ntfyProvider.explainError(500, 'x')).toBe('the ntfy server rejected the request');
  });
});
