import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));

const api = { get: vi.fn(), patch: vi.fn() };
vi.mock('$lib/api/preferences', () => ({ preferencesAPI: api }));

const PREFS = 'logtide_display_prefs';
const THEME = 'logtide-theme';
const OWNER = 'logtide_prefs_owner';
const none = { timeZone: null, hour12: null, theme: null };

async function setup() {
  vi.resetModules();
  const sync = await import('./account-preferences.js');
  const { displayPreferences } = await import('./display-preferences.js');
  const { themeStore } = await import('./theme.js');
  const { authStore } = await import('./auth.js');
  const stop = sync.startPreferenceSync();
  const signIn = (id: string, token = 't') => authStore.setAuth({ id, email: `${id}@x.it`, name: id }, token);
  return { sync, displayPreferences, themeStore, authStore, signIn, stop };
}

const settled = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  localStorage.clear();
  document.documentElement.classList.remove('dark');
  api.get.mockReset().mockResolvedValue(none);
  api.patch.mockReset().mockResolvedValue(none);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {} }));
});

describe('account preferences sync', () => {
  it('copies what the browser already had to an account that chose nothing, once', async () => {
    localStorage.setItem(PREFS, JSON.stringify({ hour12: true, timeZone: 'Asia/Kolkata' }));
    localStorage.setItem(THEME, 'light');
    const s = await setup();
    s.signIn('u1');
    await settled();
    expect(api.patch).toHaveBeenCalledTimes(1);
    expect(api.patch).toHaveBeenCalledWith('t', { timeZone: 'Asia/Kolkata', hour12: true, theme: 'light' });
    expect(localStorage.getItem(OWNER)).toBe('u1');
  });

  it('does not take defaults for choices', async () => {
    localStorage.setItem(PREFS, JSON.stringify({ hour12: false, timeZone: null }));
    const s = await setup();
    s.signIn('u1');
    await settled();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('applies the account over the browser, and writes nothing back', async () => {
    localStorage.setItem(THEME, 'light');
    api.get.mockResolvedValue({ timeZone: 'America/New_York', hour12: true, theme: 'dark' });
    const s = await setup();
    s.signIn('u1');
    await settled();
    expect(s.displayPreferences.get()).toEqual({ hour12: true, timeZone: 'America/New_York' });
    expect(localStorage.getItem(THEME)).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('never gives one account what another left in the browser', async () => {
    localStorage.setItem(OWNER, 'u1');
    localStorage.setItem(PREFS, JSON.stringify({ hour12: true, timeZone: 'Asia/Kolkata' }));
    localStorage.setItem(THEME, 'light');
    const s = await setup();
    s.signIn('u2');
    await settled();
    expect(api.patch).not.toHaveBeenCalled();
    expect(s.displayPreferences.get()).toEqual({ hour12: false, timeZone: null });
    expect(get(s.themeStore.preference)).toBe('system');
  });

  it('saves a later change, only the field that changed', async () => {
    const s = await setup();
    s.signIn('u1');
    await settled();
    s.displayPreferences.set({ hour12: false, timeZone: 'UTC' });
    s.themeStore.setPreference('dark');
    expect(api.patch.mock.calls).toEqual([['t', { timeZone: 'UTC' }], ['t', { theme: 'dark' }]]);
  });

  it('keeps a change made while the account was still loading', async () => {
    let answer!: (v: unknown) => void;
    api.get.mockReturnValue(new Promise((r) => (answer = r)));
    const s = await setup();
    s.signIn('u1');
    s.themeStore.setPreference('light');
    answer({ timeZone: 'UTC', hour12: null, theme: 'dark' });
    await settled();
    expect(get(s.themeStore.preference)).toBe('light');
    expect(api.patch).toHaveBeenCalledWith('t', { theme: 'light' });
    expect(s.displayPreferences.get().timeZone).toBe('UTC');
  });

  it('holds the page only on the first load of an account in this browser', async () => {
    let answer!: (v: unknown) => void;
    api.get.mockReturnValue(new Promise((r) => (answer = r)));
    const s = await setup();
    s.signIn('u1');
    expect(get(s.sync.preferencesLoading)).toBe(true);
    answer(none);
    await settled();
    expect(get(s.sync.preferencesLoading)).toBe(false);
    s.stop();

    const again = await setup();
    again.signIn('u1');
    expect(get(again.sync.preferencesLoading)).toBe(false);
  });

  it('keeps the browser settings and tries again when the account cannot be read', async () => {
    localStorage.setItem(THEME, 'light');
    api.get.mockRejectedValue(new Error('down'));
    const s = await setup();
    s.signIn('u1');
    await settled();
    expect(get(s.sync.preferencesLoading)).toBe(false);
    expect(localStorage.getItem(THEME)).toBe('light');
    expect(localStorage.getItem(OWNER)).toBeNull();
    s.themeStore.setPreference('dark');
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('stays in the browser without authentication', async () => {
    const s = await setup();
    s.signIn('default', 'auth-free');
    s.themeStore.setPreference('dark');
    await settled();
    expect(api.get).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
  });
});
