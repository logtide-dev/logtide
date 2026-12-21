import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$lib/config', () => ({ getApiUrl: () => 'http://api.test' }));
vi.mock('$lib/utils/auth', () => ({ getAuthToken: () => 'tok-1' }));

import { listMonitors } from './monitoring';

describe('listMonitors', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  const lastUrl = () => new URL(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0] as string);

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ monitors: [] }) });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('no project means the whole organization', async () => {
    await listMonitors('org-1');
    expect(lastUrl().searchParams.get('organizationId')).toBe('org-1');
    expect(lastUrl().searchParams.has('projectId')).toBe(false);
  });

  it('one project stays a plain id', async () => {
    await listMonitors('org-1', 'p1');
    expect(lastUrl().searchParams.get('projectId')).toBe('p1');
    await listMonitors('org-1', ['p1']);
    expect(lastUrl().searchParams.get('projectId')).toBe('p1');
  });

  it('several projects go as a comma list', async () => {
    await listMonitors('org-1', ['p1', 'p2']);
    expect(lastUrl().searchParams.get('projectId')).toBe('p1,p2');
  });
});
