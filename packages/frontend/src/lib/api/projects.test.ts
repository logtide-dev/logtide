import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$lib/config', () => ({ getApiBaseUrl: () => '/api/v1' }));
vi.mock('$lib/utils/auth', () => ({ getAuthToken: () => 'session-token' }));

import { projectsAPI } from './projects';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const ok = (body: unknown) => ({ ok: true, json: async () => body });

describe('trace sampling API', () => {
  it('reads the three counters and the rate', async () => {
    fetchMock.mockResolvedValue(ok({ rate: 25, storedSpans7d: 5, sampledOutSpans7d: 15, sampledOutSpans24h: 2 }));
    await expect(projectsAPI.getTraceSampling('p1')).resolves.toEqual({
      rate: 25,
      storedSpans7d: 5,
      sampledOutSpans7d: 15,
      sampledOutSpans24h: 2,
      meteringEnabled: true,
    });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/projects/p1/trace-sampling');
  });

  it('treats every missing field as optional: rate 100 and counters 0', async () => {
    fetchMock.mockResolvedValue(ok({}));
    await expect(projectsAPI.getTraceSampling('p1')).resolves.toEqual({
      rate: 100,
      storedSpans7d: 0,
      sampledOutSpans7d: 0,
      sampledOutSpans24h: 0,
      meteringEnabled: true,
    });
  });

  it('PUTs the rate as a number and surfaces the server message', async () => {
    fetchMock.mockResolvedValueOnce(ok({ rate: 12.5 }));
    await projectsAPI.setTraceSampling('p1', 12.5);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/projects/p1/trace-sampling');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ rate: 12.5 });

    fetchMock.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Project is deleted' }) });
    await expect(projectsAPI.setTraceSampling('p1', 50)).rejects.toThrow('Project is deleted');
  });
});
