// Keeps the time zone, clock and theme of the signed-in account in step with
// this browser. localStorage stays the copy that pages (and app.html, before
// any script runs) read at load; the account is where the choices live. What a
// browser had before is copied to an account that chose nothing, and only if no
// other account used this browser since.

import { get, writable } from 'svelte/store';
import { browser } from '$app/environment';
import { preferencesAPI, type AccountPreferences, type PreferencesPatch } from '$lib/api/preferences';
import { authStore } from './auth';
import { DEFAULT_DISPLAY_PREFERENCES, displayPreferences } from './display-preferences';
import { themeStore, type ThemePreference } from './theme';

const OWNER_KEY = 'logtide_prefs_owner';
const DISPLAY_KEY = 'logtide_display_prefs';
const THEME_KEY = 'logtide-theme';
const MAX_WAIT_MS = 3000;

/** True while the first read of an account in this browser is in flight. */
export const preferencesLoading = writable(false);

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** What someone chose in this browser; a default is not a choice. */
function chosenHere(): PreferencesPatch {
  const out: PreferencesPatch = {};
  if (read(DISPLAY_KEY) !== null) {
    const { timeZone, hour12 } = displayPreferences.get();
    if (timeZone) out.timeZone = timeZone;
    if (hour12) out.hour12 = true;
  }
  const theme = read(THEME_KEY);
  if (theme === 'light' || theme === 'dark' || theme === 'system') out.theme = theme;
  return out;
}

function current(): Required<PreferencesPatch> {
  const { timeZone, hour12 } = displayPreferences.get();
  return { timeZone: timeZone ?? 'browser', hour12, theme: get(themeStore.preference) };
}

export function startPreferenceSync(): () => void {
  if (!browser) return () => {};

  let session: { userId: string; token: string } | null = null;
  let synced = false;
  let applying = false;
  let last = current();
  // Changed here while the account was being read: these win over it.
  let dirty: PreferencesPatch = {};

  const save = (token: string, patch: PreferencesPatch) => {
    if (Object.keys(patch).length === 0) return;
    // Best effort: the browser copy already has the change.
    void Promise.resolve(preferencesAPI.patch(token, patch)).catch(() => {});
  };

  const apply = (account: AccountPreferences, foreign: boolean) => {
    const fallback = foreign ? DEFAULT_DISPLAY_PREFERENCES : displayPreferences.get();
    const next = {
      timeZone: dirty.timeZone ?? account.timeZone ?? fallback.timeZone,
      hour12: dirty.hour12 ?? account.hour12 ?? fallback.hour12,
    };
    const now = displayPreferences.get();
    if (next.timeZone !== now.timeZone || next.hour12 !== now.hour12) displayPreferences.set(next);
    const theme: ThemePreference | null = dirty.theme ?? account.theme ?? (foreign ? 'system' : null);
    if (theme && theme !== get(themeStore.preference)) themeStore.setPreference(theme);
  };

  async function load(userId: string, token: string) {
    const owner = read(OWNER_KEY);
    const foreign = owner !== null && owner !== userId;
    const mine = foreign ? {} : chosenHere();
    dirty = {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (owner !== userId) {
      preferencesLoading.set(true);
      timer = setTimeout(() => preferencesLoading.set(false), MAX_WAIT_MS);
    }
    try {
      const account = await preferencesAPI.get(token);
      if (session?.userId !== userId) return;
      const upload: PreferencesPatch = { ...dirty };
      for (const key of Object.keys(mine) as (keyof PreferencesPatch)[]) {
        if (account[key] === null && upload[key] === undefined) Object.assign(upload, { [key]: mine[key] });
      }
      applying = true;
      try {
        apply(account, foreign);
      } finally {
        applying = false;
        last = current();
      }
      synced = true;
      try {
        localStorage.setItem(OWNER_KEY, userId);
      } catch {
        // localStorage may be unavailable
      }
      save(token, upload);
    } catch {
      // The browser's settings stay; the next load tries again.
    } finally {
      clearTimeout(timer);
      preferencesLoading.set(false);
    }
  }

  const changed = () => {
    const now = current();
    const patch: PreferencesPatch = {};
    for (const key of Object.keys(now) as (keyof PreferencesPatch)[]) {
      if (now[key] !== last[key]) Object.assign(patch, { [key]: now[key] });
    }
    last = now;
    if (applying || !session) return;
    if (synced) save(session.token, patch);
    else Object.assign(dirty, patch);
  };

  const stops = [
    displayPreferences.subscribe(changed),
    themeStore.preference.subscribe(changed),
    authStore.subscribe(({ user, token }) => {
      // Without authentication everybody is the same user: nothing to follow.
      const next = user && token && token !== 'auth-free' ? { userId: user.id, token } : null;
      const same = next?.userId === session?.userId;
      session = next;
      if (same) return;
      synced = false;
      if (next) void load(next.userId, next.token);
    }),
  ];

  return () => {
    for (const stop of stops) stop();
    session = null;
  };
}
