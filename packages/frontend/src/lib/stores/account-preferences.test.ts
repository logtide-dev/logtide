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

  const UNSENT = 'logtide_prefs_unsent';
  const account = (over: Record<string, unknown>) => api.get.mockResolvedValue({ ...none, ...over });

  it('keeps a save that failed and sends it again at the next load', async () => {
    account({ timeZone: 'UTC' });
    const first = await setup();
    first.signIn('u1');
    await settled();
    api.patch.mockRejectedValue(new Error('down'));
    first.displayPreferences.set({ hour12: false, timeZone: 'Asia/Tokyo' });
    await settled();
    first.stop();

    api.patch.mockReset().mockResolvedValue(none);
    const again = await setup();
    again.signIn('u1');
    await settled();
    expect(again.displayPreferences.get().timeZone).toBe('Asia/Tokyo');
    expect(api.patch).toHaveBeenCalledWith('t', { timeZone: 'Asia/Tokyo' });
    expect(localStorage.getItem(UNSENT)).toBeNull();
  });

  it('reads the account again after a failed first read, and then saves', async () => {
    vi.useFakeTimers();
    try {
      api.get.mockRejectedValueOnce(new Error('down'));
      const s = await setup();
      s.signIn('u1');
      await vi.advanceTimersByTimeAsync(0);
      s.displayPreferences.set({ hour12: false, timeZone: 'Asia/Tokyo' });
      expect(api.patch).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(api.get).toHaveBeenCalledTimes(2);
      expect(api.patch).toHaveBeenCalledWith('t', { timeZone: 'Asia/Tokyo' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the second person of a browser defaults, not the first one, while the read fails', async () => {
    account({ timeZone: 'Asia/Tokyo', hour12: true, theme: 'light' });
    const first = await setup();
    first.signIn('u1');
    await settled();
    first.authStore.clearAuth();
    first.stop();

    api.get.mockRejectedValue(new Error('down'));
    const second = await setup();
    second.signIn('u2');
    expect(second.displayPreferences.get()).toEqual({ hour12: false, timeZone: null });
    expect(get(second.themeStore.preference)).toBe('system');
    await settled();
    second.authStore.clearAuth();
    second.stop();

    // Nothing of the first, and no default, passes for a choice of the second.
    api.get.mockReset().mockResolvedValue(none);
    api.patch.mockClear();
    const reload = await setup();
    reload.signIn('u2');
    await settled();
    expect(api.patch).not.toHaveBeenCalled();
  });

  it('never sends one account what another could not save', async () => {
    const first = await setup();
    first.signIn('u1');
    await settled();
    api.patch.mockRejectedValue(new Error('down'));
    first.themeStore.setPreference('dark');
    await settled();
    first.authStore.clearAuth();
    first.stop();

    api.patch.mockReset().mockResolvedValue(none);
    const second = await setup();
    second.signIn('u2');
    await settled();
    expect(api.patch).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(UNSENT)!)).toEqual({ u1: { theme: 'dark' } });
  });
});
