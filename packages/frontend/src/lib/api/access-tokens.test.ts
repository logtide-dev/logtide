import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$lib/config', () => ({ getApiBaseUrl: () => '/api/v1' }));
vi.mock('$lib/utils/auth', () => ({ getAuthToken: () => 'session-token' }));

import { AccessTokensAPI } from './access-tokens';

const body = {
  name: 'Claude',
  scopes: ['logs', 'traces'] as ('logs' | 'traces')[],
  writeScopes: [] as never[],
  allProjects: true,
  projectIds: [],
  expiresAt: null,
};

describe('AccessTokensAPI', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let api: AccessTokensAPI;

  function respond(status: number, payload?: unknown) {
    fetchMock.mockResolvedValueOnce({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    });
  }

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    api = new AccessTokensAPI(() => 'session-token');
  });

  afterEach(() => vi.unstubAllGlobals());

  it('listPersonal GETs /access-tokens', async () => {
    respond(200, { tokens: [] });
    await expect(api.listPersonal()).resolves.toEqual({ tokens: [] });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/access-tokens');
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer session-token');
  });

  it('createPersonal POSTs the body', async () => {
    respond(201, { token: 'lta_x', record: { id: 't1' } });
    const res = await api.createPersonal(body);
    expect(res.token).toBe('lta_x');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/access-tokens');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual(body);
  });

  it('revokePersonal DELETEs by id and accepts 204', async () => {
    respond(204);
    await expect(api.revokePersonal('t1')).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/access-tokens/t1');
    expect(init.method).toBe('DELETE');
  });

  it('listForOrg GETs the organization path', async () => {
    respond(200, { tokens: [] });
    await api.listForOrg('org-1');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/access-tokens/organizations/org-1');
  });

  it('createForOrg POSTs to the organization path', async () => {
    respond(201, { token: 'lta_y', record: { id: 't2' } });
    await api.createForOrg('org-1', body);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/access-tokens/organizations/org-1');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual(body);
  });

  it('revokeForOrg DELETEs the organization token', async () => {
    respond(204);
    await api.revokeForOrg('org-1', 't2');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/access-tokens/organizations/org-1/t2');
    expect(init.method).toBe('DELETE');
  });

  it('surfaces the backend error message on create', async () => {
    respond(400, { error: 'Invalid project selection' });
    await expect(api.createPersonal(body)).rejects.toThrow('Invalid project selection');
  });

  it('maps the email verification code to its message', async () => {
    respond(403, { error: 'email_not_verified' });
    await expect(api.createForOrg('org-1', body)).rejects.toThrow(/Verify your email/);
  });

  it('fails list and revoke with plain messages', async () => {
    respond(500, {});
    await expect(api.listPersonal()).rejects.toThrow('Failed to fetch access tokens');
    respond(404, { error: 'Access token not found' });
    await expect(api.revokePersonal('x')).rejects.toThrow('Access token not found');
  });
});
