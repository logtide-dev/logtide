import { describe, it, expect, beforeEach } from 'vitest';
import { authStore } from '$lib/stores/auth';
import { loadRecentSearches, recordRecentSearch, RECENT_SEARCHES_KEY } from './recent-searches';

// On a shared browser the recent searches of one account are not another's.

const user = (id: string) => ({ id, email: `${id}@example.com`, name: id }) as any;
const state = (q: string) => ({ q, projectIds: [], range: '24h' }) as any;
const queries = () => loadRecentSearches().map((r) => r.q);
const everything = () => Object.keys(localStorage).map((k) => localStorage.getItem(k)).join('\n');

describe('recent searches and accounts', () => {
  beforeEach(() => {
    authStore.clearAuth();
    localStorage.clear();
  });

  it('keeps them per account', () => {
    authStore.setAuth(user('anna'), 't1');
    recordRecentSearch(state('anna-query'));
    // Another tab signs somebody else in without a sign-out in this one.
    authStore.setAuth(user('bruno'), 't2');
    expect(queries()).toEqual([]);
    recordRecentSearch(state('bruno-query'));
    expect(queries()).toEqual(['bruno-query']);
    authStore.setAuth(user('anna'), 't3');
    expect(queries()).toEqual(['anna-query']);
  });

  it('forgets them at sign-out', () => {
    authStore.setAuth(user('anna'), 't1');
    recordRecentSearch(state('anna-query'));
    authStore.clearAuth();

    expect(everything()).not.toContain('anna-query');
    expect(queries()).toEqual([]);
    authStore.setAuth(user('anna'), 't2');
    expect(queries()).toEqual([]);
  });

  it('gives those saved before to the account that is signed in', () => {
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify([{ q: 'old', projectIds: [], at: '2026-10-01T00:00:00Z' }]));
    authStore.setAuth(user('anna'), 't1');
    expect(queries()).toEqual(['old']);
    expect(localStorage.getItem(RECENT_SEARCHES_KEY)).toBeNull();
  });
});
