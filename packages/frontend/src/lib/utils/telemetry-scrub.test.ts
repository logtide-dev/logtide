import { describe, it, expect } from 'vitest';
import { scrubText } from './telemetry-scrub';

describe('scrubText', () => {
  it('keeps origin and path', () => {
    expect(scrubText('https://host.example/dashboard/logs?projectId=1&q=x#top')).toBe('https://host.example/dashboard/logs');
    expect(scrubText('GET /api/v1/logs?token=abc → 200 (3ms)')).toBe('GET /api/v1/logs → 200 (3ms)');
    expect(scrubText('/api/v1/invitations/token/abc123')).toBe('/api/v1/invitations/token/[redacted]');
    expect(scrubText('callback?code=abc&state=def')).toBe('callback?code=[redacted]&state=[redacted]');
  });

  it('takes no longer for an address made of many parts', () => {
    const started = performance.now();
    for (const text of ['/'.repeat(200_000), '/a'.repeat(100_000), `/?${')'.repeat(100_000)}a`]) scrubText(text);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('keeps the brackets around an address', () => {
    expect(scrubText('(see https://host.example/a?b=1)')).toBe('(see https://host.example/a)');
  });

  it('leaves ordinary text as it was', () => {
    for (const text of [
      'Is it done? Not yet',
      'pageview /dashboard/traces/abc',
      'button.btn "Save #3"',
      'sveltekit route /invite/[token]',
      'https://host.example/invite',
    ]) {
      expect(scrubText(text)).toBe(text);
    }
  });
});
