import { describe, it, expect } from 'vitest';
import { telegramProvider } from '../../../modules/notification-channels/providers/telegram-provider.js';

const config = { botToken: '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11', chatId: '-100123', topicId: '7' };
const link = 'https://logs.example.test/dashboard/incidents/1';
const message = { title: 'Monitor down: API', body: 'API is not responding', severity: 'high' as const, link, action: 'trigger' as const, dedupKey: 'monitor:1' };

describe('telegramProvider', () => {
  it('posts to sendMessage with chat, topic and plain text', () => {
    const request = telegramProvider.buildRequest(config, message);
    expect(request.url).toBe(`https://api.telegram.org/bot${config.botToken}/sendMessage`);
    expect(request.method).toBe('POST');
    expect(request.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(request.body).toEqual({
      chat_id: '-100123',
      message_thread_id: 7,
      text: `Monitor down: API\n\nAPI is not responding\nSeverity: High\n\n${link}`,
      link_preview_options: { is_disabled: true },
    });
    expect(telegramProvider.buildRequest({ ...config, topicId: undefined }, message).body).not.toHaveProperty('message_thread_id');
  });

  it('cuts the text to 4096 characters and keeps the link whole', () => {
    const { text } = telegramProvider.buildRequest(config, { ...message, body: '😀'.repeat(5000) }).body as { text: string };
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text.endsWith(`...\n\n${link}`)).toBe(true);
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it('marks log text that could turn into mentions or links as code, leaving the text and our link alone', () => {
    const body = 'ping @someone at http://evil.example.test #tag /start';
    const request = telegramProvider.buildRequest(config, { ...message, title: 'Error', body }).body as any;
    expect(request.text).toBe(`Error\n\n${body}\nSeverity: High\n\n${link}`);
    expect(request.entities).toEqual([{ type: 'code', offset: 0, length: `Error\n\n${body}`.length }]);
    for (const text of ['mail a@b.example.test', 'see evil.example.test', 'host 10.1.2.3']) {
      expect(telegramProvider.buildRequest(config, { ...message, body: text }).body).toHaveProperty('entities');
    }
    expect(telegramProvider.buildRequest(config, message).body).not.toHaveProperty('entities');
    const long = telegramProvider.buildRequest(config, { ...message, body: '@x '.repeat(3000) }).body as any;
    expect(long.entities[0].length).toBeLessThanOrEqual(long.text.length - link.length - 2);
  });

  it('gives the time of the event and no severity on a recovery', () => {
    const at = '2026-12-21T09:05:07.123Z';
    const down = telegramProvider.buildRequest(config, { ...message, occurredAt: at }).body as { text: string };
    expect(down.text).toContain('Severity: High\nTime: 2026-12-21 09:05:07 UTC\n\n');
    const up = telegramProvider.buildRequest(config, { ...message, action: 'resolve', occurredAt: at }).body as { text: string };
    expect(up.text).not.toContain('Severity');
    expect(up.text).toContain('Time: 2026-12-21 09:05:07 UTC');
  });

  it('accepts only a well formed token, chat and topic', () => {
    expect(telegramProvider.isValid(config)).toBe(true);
    expect(telegramProvider.isValid({ ...config, chatId: '@ops_channel', topicId: undefined })).toBe(true);
    for (const bad of [
      { ...config, botToken: '123456:abc/../getMe' },
      { ...config, botToken: 'nope' },
      { ...config, chatId: 'ops team' },
      { ...config, topicId: 'general' },
      {},
    ]) {
      expect(telegramProvider.isValid(bad)).toBe(false);
    }
  });

  it('says what Telegram answered in plain words', () => {
    const answer = (description: string) => JSON.stringify({ ok: false, error_code: 400, description });
    expect(telegramProvider.explainError(400, answer('Bad Request: chat not found'))).toBe('chat not found');
    expect(telegramProvider.explainError(401, answer('Unauthorized'))).toBe('Unauthorized (check the bot token)');
    expect(telegramProvider.explainError(404, answer('Not Found'))).toBe('Not Found (check the bot token)');
    expect(telegramProvider.explainError(502, '<html>bad gateway</html>')).toBe('Telegram rejected the request');
  });

  it('waits as long as the flood limit asks, within an hour', () => {
    const body = (seconds: number) => JSON.stringify({ ok: false, parameters: { retry_after: seconds } });
    expect(telegramProvider.retryDelayMs!(429, body(30))).toBe(30_000);
    expect(telegramProvider.retryDelayMs!(429, body(999999))).toBe(3_600_000);
    expect(telegramProvider.retryDelayMs!(429, 'x')).toBeUndefined();
  });
});
