import { describe, it, expect, expectTypeOf, vi, beforeEach, afterEach } from 'vitest';
import { savedSearchStateSchema } from '@logtide/shared';
import type * as Shared from '@logtide/shared';

vi.mock('$lib/config', () => ({
  getApiBaseUrl: () => '/api/v1',
  getApiUrl: () => '',
}));
vi.mock('$lib/utils/auth', () => ({
  getAuthToken: () => 'session-token',
}));

import { savedSearchesAPI, type SavedSearch, type SavedSearchState, type SavedTraceView } from './saved-searches';

type Call = { url: string; init: RequestInit };
type FakeResponse = { ok: boolean; status: number; statusText?: string; json: () => Promise<unknown> };

let calls: Call[] = [];
let nextResponse: FakeResponse;

function respond(body: unknown, init: Partial<FakeResponse> = {}) {
  nextResponse = { ok: true, status: 200, statusText: 'OK', json: async () => body, ...init };
}

function last(): { url: URL; init: RequestInit; body: unknown } {
  const call = calls[calls.length - 1];
  return {
    url: new URL(call.url, 'http://localhost'),
    init: call.init,
    body: call.init.body ? JSON.parse(String(call.init.body)) : undefined,
  };
}

const saved: SavedSearch = {
  id: 's1',
  organizationId: 'org-1',
  createdBy: 'u1',
  createdByName: 'Ada',
  name: 'Errors',
  visibility: 'private',
  kind: 'logs',
  state: { q: 'level:error', projectIds: ['p1'], range: '24h' },
  canEdit: true,
  createdAt: '2026-10-21T10:00:00.000Z',
  updatedAt: '2026-10-21T10:00:00.000Z',
};

beforeEach(() => {
  calls = [];
  respond({});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return nextResponse;
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('savedSearchesAPI', () => {
  it('list passes organizationId and unwraps savedSearches', async () => {
    respond({ savedSearches: [saved] });
    const res = await savedSearchesAPI.list('org-1');
    const { url, init } = last();
    expect(url.pathname).toBe('/api/v1/saved-searches');
    expect(url.searchParams.get('organizationId')).toBe('org-1');
    expect(init.method ?? 'GET').toBe('GET');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer session-token');
    expect(res).toEqual([saved]);
  });

  it('create posts organizationId, name, visibility and state', async () => {
    respond({ savedSearch: saved }, { status: 201 });
    const res = await savedSearchesAPI.create('org-1', {
      name: 'Errors',
      visibility: 'organization',
      state: { q: 'level:error', projectIds: ['p1'], range: '24h' },
    });
    const { url, init, body } = last();
    expect(url.pathname).toBe('/api/v1/saved-searches');
    expect(init.method).toBe('POST');
    expect(body).toEqual({
      organizationId: 'org-1',
      name: 'Errors',
      visibility: 'organization',
      state: { q: 'level:error', projectIds: ['p1'], range: '24h' },
    });
    expect(res).toEqual(saved);
  });

  it('update patches only the given fields', async () => {
    respond({ savedSearch: { ...saved, name: 'New name' } });
    const res = await savedSearchesAPI.update('s1', 'org-1', { name: 'New name' });
    const { url, init, body } = last();
    expect(url.pathname).toBe('/api/v1/saved-searches/s1');
    expect(url.searchParams.get('organizationId')).toBe('org-1');
    expect(init.method).toBe('PATCH');
    expect(body).toEqual({ name: 'New name' });
    expect(res.name).toBe('New name');
  });

  it('remove sends DELETE and resolves on 204', async () => {
    respond(undefined, {
      status: 204,
      json: async () => {
        throw new Error('no body');
      },
    });
    await expect(savedSearchesAPI.remove('s1', 'org-1')).resolves.toBeUndefined();
    const { url, init } = last();
    expect(url.pathname).toBe('/api/v1/saved-searches/s1');
    expect(url.searchParams.get('organizationId')).toBe('org-1');
    expect(init.method).toBe('DELETE');
  });

  it('surfaces the server error message', async () => {
    respond({ error: 'Saved search limit reached' }, { ok: false, status: 403, statusText: 'Forbidden' });
    await expect(
      savedSearchesAPI.create('org-1', { name: 'x', visibility: 'private', state: { q: '', projectIds: [] } }),
    ).rejects.toThrow('Saved search limit reached');
  });

  it('falls back to the status when the error body is unreadable', async () => {
    respond(undefined, {
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => {
        throw new Error('not json');
      },
    });
    await expect(savedSearchesAPI.list('org-1')).rejects.toThrow('500 Internal Server Error');
  });
});

const view: SavedTraceView = {
  ...saved,
  id: 'v1',
  name: 'Slow checkout',
  kind: 'traces',
  state: { services: ['checkout'], sortBy: 'duration', range: '24h' },
};

describe('savedSearchesAPI logs list', () => {
  it('list asks for logs explicitly', async () => {
    respond({ savedSearches: [saved] });
    await savedSearchesAPI.list('org-1');
    expect(last().url.searchParams.get('kind')).toBe('logs');
  });
});

describe('savedSearchesAPI trace views', () => {
  it('listViews asks for kind=traces and unwraps savedSearches', async () => {
    respond({ savedSearches: [view] });
    const res = await savedSearchesAPI.listViews('org-1');
    const { url, init } = last();
    expect(url.pathname).toBe('/api/v1/saved-searches');
    expect(url.searchParams.get('organizationId')).toBe('org-1');
    expect(url.searchParams.get('kind')).toBe('traces');
    expect(init.method ?? 'GET').toBe('GET');
    expect(res).toEqual([view]);
  });

  it('createView sends kind traces with the state', async () => {
    respond({ savedSearch: view }, { status: 201 });
    const res = await savedSearchesAPI.createView('org-1', {
      name: 'Slow checkout',
      visibility: 'organization',
      state: view.state,
    });
    const { url, init, body } = last();
    expect(url.pathname).toBe('/api/v1/saved-searches');
    expect(init.method).toBe('POST');
    expect(body).toEqual({
      organizationId: 'org-1',
      name: 'Slow checkout',
      visibility: 'organization',
      kind: 'traces',
      state: view.state,
    });
    expect(res).toEqual(view);
  });

  it('updateView patches the given fields only', async () => {
    respond({ savedSearch: { ...view, state: { services: ['cart'] } } });
    const res = await savedSearchesAPI.updateView('v1', 'org-1', { state: { services: ['cart'] } });
    const { url, init, body } = last();
    expect(url.pathname).toBe('/api/v1/saved-searches/v1');
    expect(url.searchParams.get('organizationId')).toBe('org-1');
    expect(init.method).toBe('PATCH');
    expect(body).toEqual({ state: { services: ['cart'] } });
    expect(res.state).toEqual({ services: ['cart'] });
  });

  it('surfaces the capability message of a denied create', async () => {
    respond(
      { error: 'Saved search limit reached', code: 'capability.saved_searches.max_per_org.limit_reached' },
      { ok: false, status: 403, statusText: 'Forbidden' },
    );
    await expect(
      savedSearchesAPI.createView('org-1', { name: 'x', visibility: 'private', state: {} }),
    ).rejects.toThrow('Saved search limit reached');
  });
});

describe('shared type reuse', () => {
  it('uses the shared saved search types and schema', () => {
    expectTypeOf<SavedSearch>().toEqualTypeOf<Shared.SavedSearch>();
    expectTypeOf<SavedSearchState>().toEqualTypeOf<Shared.SavedSearchState>();
    const state: SavedSearchState = { q: 'level:error', projectIds: [], range: '24h', view: 'table' };
    expect(savedSearchStateSchema.safeParse(state).success).toBe(true);
  });
});
