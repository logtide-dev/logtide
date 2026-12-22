import { describe, it, expect } from 'vitest';
import { pushoverProvider } from '../../../modules/notification-channels/providers/pushover-provider.js';

const config = { userKey: 'u'.repeat(30), appToken: 'a'.repeat(30) };
const link = 'https://logs.example.test/dashboard/incidents/1';
const message = { title: 'Monitor down: API', body: 'API is not responding', severity: 'critical' as const, link, action: 'trigger' as const, dedupKey: 'monitor:1' };

describe('pushoverProvider', () => {
  it('posts the message as JSON', () => {
    const request = pushoverProvider.buildRequest(config, message);
    expect(request.url).toBe('https://api.pushover.net/1/messages.json');
    expect(request.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(request.body).toEqual({
      token: config.appToken,
      user: config.userKey,
      title: 'Monitor down: API',
      message: 'API is not responding\nSeverity: Critical',
      priority: 1,
      url: link,
      url_title: 'Open in LogTide',
    });
  });

  it('sends a recovery at normal priority and never at emergency priority', () => {
    const priority = (severity: 'critical' | 'low', action: 'trigger' | 'resolve') =>
      (pushoverProvider.buildRequest(config, { ...message, severity, action }).body as { priority: number }).priority;
    expect(priority('critical', 'resolve')).toBe(0);
    expect(priority('low', 'trigger')).toBe(-1);
    expect(priority('critical', 'trigger')).toBe(1);
  });

  it('has no severity line on a recovery', () => {
    const body = pushoverProvider.buildRequest(config, { ...message, action: 'resolve' }).body as { message: string };
    expect(body.message).toBe('API is not responding');
  });

  it('keeps the limits of title and message and the link whole', () => {
    const body = pushoverProvider.buildRequest(config, { ...message, title: 't'.repeat(900), body: 'b'.repeat(9000) }).body as Record<string, string>;
    expect(body.title).toHaveLength(250);
    expect(body.message).toHaveLength(1024);
    expect(body.url).toBe(link);
    const long = `${link}?${'q'.repeat(600)}`;
    const moved = pushoverProvider.buildRequest(config, { ...message, body: 'b'.repeat(9000), link: long }).body as Record<string, string>;
    expect(moved).not.toHaveProperty('url');
    expect(moved.message.endsWith(long)).toBe(true);
    expect(moved.message.length).toBeLessThanOrEqual(1024);
  });

  it('accepts only 30 character keys', () => {
    expect(pushoverProvider.isValid(config)).toBe(true);
    expect(pushoverProvider.isValid({ ...config, userKey: 'short' })).toBe(false);
    expect(pushoverProvider.isValid({ ...config, appToken: 'a'.repeat(29) + '!' })).toBe(false);
  });

  it('reports the errors list, the quota, and retries only server errors', () => {
    expect(pushoverProvider.explainError(400, '{"status":0,"errors":["user identifier is invalid"]}')).toBe('user identifier is invalid');
    expect(pushoverProvider.explainError(429, '{}')).toBe('the monthly message limit of this application is used up');
    expect(pushoverProvider.explainError(500, 'x')).toBe('Pushover rejected the request');
    expect(pushoverProvider.retryable!(429)).toBe(false);
    expect(pushoverProvider.retryable!(503)).toBe(true);
    expect(pushoverProvider.retryDelayMs!(503, '')).toBe(5000);
  });
});
