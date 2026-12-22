import { describe, it, expect, vi, afterEach } from 'vitest';
import { detectorsAPI } from './detectors';

afterEach(() => vi.unstubAllGlobals());

describe('refusals of the detector API', () => {
  it.each([
    'A preview is already running, wait for it',
    'An organization can have at most 20 detectors',
  ])('keeps the words of the server: %s', async (message) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: message }), { status: 409 })));
    await expect(detectorsAPI.preview('org-1', 'log_volume', null, {} as never)).rejects.toMatchObject({
      message,
      status: 409,
    });
  });
});
