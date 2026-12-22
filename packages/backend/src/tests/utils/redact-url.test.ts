import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { redactUrl, requestLogger, redactSearchText } from '../../utils/redact-url.js';

describe('search text in request addresses', () => {
  it('redacts q and search, and nothing else', () => {
    expect(redactUrl('/api/v1/logs?projectId=p&q=alice%40example.com&limit=10')).toBe('/api/v1/logs?projectId=p&q=[redacted]&limit=10');
    expect(redactUrl('/a?search=x+y&q=&%71=secret')).toBe('/a?search=[redacted]&q=&%71=[redacted]');
    expect(redactUrl('/a?seq=1&query=2&q')).toBe('/a?seq=1&query=2&q');
    expect(redactUrl('/a/q=b')).toBe('/a/q=b');
    expect(redactUrl('/a?%=1&q=z')).toBe('/a?%=1&q=[redacted]');
  });

  it('keeps it out of the request log and of later hooks, while the route still reads it', async () => {
    const lines: string[] = [];
    const app = Fastify({ logger: { ...requestLogger, stream: { write: (line: string) => lines.push(line) } } });
    redactSearchText(app);
    let later = '';
    app.addHook('onRequest', async (request) => {
      later = request.url;
    });
    app.get('/find', async (request) => request.query);
    const res = await app.inject('/find?q=hunter2&limit=1');
    const seen = later;
    await app.inject('/nowhere?q=hunter2');
    await app.close();
    expect(res.json()).toEqual({ q: 'hunter2', limit: '1' });
    expect(seen).toBe('/find?q=[redacted]&limit=1');
    expect(lines.join('')).toContain('/find?q=[redacted]');
    expect(lines.join('')).not.toContain('hunter2');
  });
});
