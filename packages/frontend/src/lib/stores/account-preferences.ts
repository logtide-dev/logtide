// Keeps the time zone, clock and theme of the signed-in account in step with
// this browser. localStorage stays the copy that pages (and app.html, before
// any script runs) read at load; the account is where the choices live. What a
// browser had before is copied to an account that chose nothing, and only if no
// other account used this browser since. A change the server has not taken yet
// is kept here, under the account that made it, until it has.

import { get, writable } from 'svelte/store';
import { browser } from '$app/environment';
import { preferencesAPI, type AccountPreferences, type PreferencesPatch } from '$lib/api/preferences';
import { authStore } from './auth';
import { DEFAULT_DISPLAY_PREFERENCES, displayPreferences } from './display-preferences';
import { themeStore, type ThemePreference } from './theme';

const OWNER_KEY = 'logtide_prefs_owner';
const DISPLAY_KEY = 'logtide_display_prefs';
const THEME_KEY = 'logtide-theme';
const UNSENT_KEY = 'logtide_prefs_unsent';
const MAX_WAIT_MS = 3000;
/** Waits before reading the account again; the last one repeats. */
const RETRY_MS = [5_000, 30_000, 300_000];

/** True while the first read of an account in this browser is in flight. */
export const preferencesLoading = writable(false);

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // localStorage may be unavailable
  }
}

type Unsent = Record<string, PreferencesPatch>;

function allUnsent(): Unsent {
  try {
    const parsed = JSON.parse(read(UNSENT_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function setUnsent(userId: string, patch: PreferencesPatch): void {
  const all = allUnsent();
  if (Object.keys(patch).length > 0) all[userId] = patch;
  else delete all[userId];
  write(UNSENT_KEY, Object.keys(all).length > 0 ? JSON.stringify(all) : null);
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
  let retry: ReturnType<typeof setTimeout> | undefined;

  const send = (userId: string, token: string, patch: PreferencesPatch) => {
    if (Object.keys(patch).length === 0) return;
    void Promise.resolve(preferencesAPI.patch(token, patch)).then(
      () => {
        // Forget what the server has now, unless it changed again meanwhile.
        const left = { ...allUnsent()[userId] };
        for (const key of Object.keys(patch) as (keyof PreferencesPatch)[]) {
          if (left[key] === patch[key]) delete left[key];
        }
        setUnsent(userId, left);
      },
      // Kept: sent again with the next change or at the next load.
      () => {}
    );
  };

  /** Writes to the stores without taking it for a change made by someone. */
  const quietly = (update: () => void) => {
    applying = true;
    try {
      update();
    } finally {
      applying = false;
      last = current();
    }
  };

  const apply = (account: AccountPreferences, unsent: PreferencesPatch) => {
    const here = displayPreferences.get();
    const next = {
      timeZone: unsent.timeZone ?? account.timeZone ?? here.timeZone,
      hour12: unsent.hour12 ?? account.hour12 ?? here.hour12,
    };
    if (next.timeZone !== here.timeZone || next.hour12 !== here.hour12) displayPreferences.set(next);
    const theme: ThemePreference | null = unsent.theme ?? account.theme;
    if (theme && theme !== get(themeStore.preference)) themeStore.setPreference(theme);
  };

  /** What another account left in this browser goes before anything is read. */
  const takeOver = (userId: string) => {
    const owner = read(OWNER_KEY);
    if (owner === null || owner === userId) return;
    quietly(() => {
      displayPreferences.set({ ...DEFAULT_DISPLAY_PREFERENCES });
      themeStore.setPreference('system');
    });
    // Defaults are not choices: leave nothing stored that could be copied up.
    write(DISPLAY_KEY, null);
    write(THEME_KEY, null);
    write(OWNER_KEY, userId);
  };

  async function load(userId: string, token: string, attempt = 0) {
    const known = read(OWNER_KEY) === userId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (!known && attempt === 0) {
      preferencesLoading.set(true);
      timer = setTimeout(() => preferencesLoading.set(false), MAX_WAIT_MS);
    }
    const mine = chosenHere();
    try {
      const account = await preferencesAPI.get(token);
      if (session?.userId !== userId) return;
      const unsent = allUnsent()[userId] ?? {};
      const upload: PreferencesPatch = { ...unsent };
      for (const key of Object.keys(mine) as (keyof PreferencesPatch)[]) {
        if (account[key] === null && upload[key] === undefined) Object.assign(upload, { [key]: mine[key] });
      }
      quietly(() => apply(account, unsent));
      synced = true;
      write(OWNER_KEY, userId);
      setUnsent(userId, upload);
      send(userId, token, upload);
    } catch {
      // The browser's settings stay; read again in a while.
      if (session?.userId === userId) {
        retry = setTimeout(() => void load(userId, token, attempt + 1), RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]);
      }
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
    if (applying || !session || Object.keys(patch).length === 0) return;
    const unsent = { ...allUnsent()[session.userId], ...patch };
    setUnsent(session.userId, unsent);
    if (synced) send(session.userId, session.token, patch);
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
      clearTimeout(retry);
      if (!next) return;
      takeOver(next.userId);
      void load(next.userId, next.token);
    }),
  ];

  return () => {
    for (const stop of stops) stop();
    clearTimeout(retry);
    session = null;
  };
}
