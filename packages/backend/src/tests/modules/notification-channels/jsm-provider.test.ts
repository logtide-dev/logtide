import { describe, it, expect } from 'vitest';
import { jsmProvider } from '../../../modules/notification-channels/providers/jsm-provider.js';

const config = { apiKey: 'b7f1c9a2-5e44-4f0e-9a43-2f8b1d6c0e11' };
const link = 'https://logs.example.test/dashboard/incidents/1';
const message = { title: 'Monitor down: API', body: 'API is not responding', severity: 'high' as const, link, action: 'trigger' as const, dedupKey: 'monitor:1' };
const BASE = 'https://api.atlassian.com/jsm/ops/integration/v2/alerts';

describe('jsmProvider', () => {
  it('creates an alert with the dedup key as alias', () => {
    const request = jsmProvider.buildRequest(config, message);
    expect(request.url).toBe(BASE);
    expect(request.headers).toEqual({ 'Content-Type': 'application/json', Authorization: `GenieKey ${config.apiKey}` });
    expect(request.body).toEqual({
      message: 'Monitor down: API',
      alias: 'monitor:1',
      description: `API is not responding\nSeverity: High\n\n${link}`,
      priority: 'P2',
      source: 'LogTide',
    });
  });

  it('closes by alias on recovery', () => {
    const request = jsmProvider.buildRequest(config, { ...message, title: 'Monitor recovered: API', action: 'resolve', dedupKey: 'monitor:a/b?c' });
    expect(request.url).toBe(`${BASE}/monitor%3Aa%2Fb%3Fc/close?identifierType=alias`);
    expect(request.body).toEqual({ source: 'LogTide', note: 'Monitor recovered: API' });
  });

  it('keeps the field limits and the link whole', () => {
    const body = jsmProvider.buildRequest(config, { ...message, title: 't'.repeat(500), body: 'b'.repeat(20000), dedupKey: 'k'.repeat(600) }).body as Record<string, string>;
    expect(body.message).toHaveLength(130);
    expect(body.alias).toHaveLength(512);
    expect(body.description.length).toBeLessThanOrEqual(15000);
    expect(body.description.endsWith(link)).toBe(true);
  });

  it('puts the whole title on top of the description when the message cuts it', () => {
    const title = `Alert triggered: ${'very long name '.repeat(20)}END-OF-TITLE`;
    const body = jsmProvider.buildRequest(config, { ...message, title }).body as Record<string, string>;
    expect(body.message).toHaveLength(130);
    expect(body.description).toBe(`${title}\n\nAPI is not responding\nSeverity: High\n\n${link}`);
  });

  it('validates the key and explains refusals', () => {
    expect(jsmProvider.isValid(config)).toBe(true);
    expect(jsmProvider.isValid({ apiKey: 'a b' })).toBe(false);
    expect(jsmProvider.isValid({})).toBe(false);
    expect(jsmProvider.explainError(401, '{}')).toBe('the API key was rejected (use the key of an API integration)');
    expect(jsmProvider.explainError(422, '{"message":"Request body is not processable"}')).toBe('Request body is not processable');
    expect(jsmProvider.explainError(429, '')).toBe('too many requests');
    expect(jsmProvider.explainError(500, '<html>')).toBe('Jira Service Management rejected the request');
  });
});
