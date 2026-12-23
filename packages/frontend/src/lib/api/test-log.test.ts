import { describe, it, expect, vi, afterEach } from 'vitest';
import { sendTestLog } from './test-log';

const target = { ingestUrl: 'http://api.test/api/v1/ingest', apiKey: 'lp_k', service: 'web' };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

afterEach(() => vi.unstubAllGlobals());

describe('sendTestLog', () => {
  it('posts one log to the ingest endpoint with the API key', async () => {
    const fetch = vi.fn().mockResolvedValue(answer(200, { received: 1 }));
    vi.stubGlobal('fetch', fetch);
    await sendTestLog(target);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(target.ingestUrl);
    expect(init.headers['X-API-Key']).toBe('lp_k');
    expect(JSON.parse(init.body).logs).toEqual([
      expect.objectContaining({ service: 'web', level: 'info', message: 'Test log from LogTide setup' }),
    ]);
  });

  it.each([
    [403, { message: 'Request origin or IP not in API key allowlist' }, 'allowlist'],
    [200, { received: 0, rejected: [{ index: 0, reason: 'masking failed' }] }, 'masking failed'],
    [503, {}, '503'],
  ])('fails on %s', async (status, body, message) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(status as number, body)));
    await expect(sendTestLog(target)).rejects.toThrow(message as string);
  });
});
