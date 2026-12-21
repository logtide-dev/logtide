import { browser } from '$app/environment';
import { startVisiblePolling } from '$lib/utils/visible-polling';

/** The intervals a page offers. 0 is off. */
export const AUTO_REFRESH_OPTIONS: ReadonlyArray<{ ms: number; label: string }> = [
  { ms: 0, label: 'Off' },
  { ms: 10_000, label: '10s' },
  { ms: 30_000, label: '30s' },
  { ms: 60_000, label: '1m' },
  { ms: 300_000, label: '5m' },
  { ms: 900_000, label: '15m' },
];

/** A reload that has not answered after this long no longer holds back the ticks. */
const STUCK_MS = 180_000;
const STORAGE_PREFIX = 'logtide:auto-refresh:';

const isValid = (ms: number) => AUTO_REFRESH_OPTIONS.some((o) => o.ms === ms);

/** Short text of an interval: "30s", "1m", "Off". */
export function autoRefreshLabel(ms: number): string {
  return AUTO_REFRESH_OPTIONS.find((o) => o.ms === ms)?.label ?? `${Math.round(ms / 1000)}s`;
}

function readStored(name: string): number | null {
  if (!browser) return null;
  try {
    const raw = localStorage.getItem(name);
    if (raw === null || !/^\d+$/.test(raw)) return null;
    const ms = Number(raw);
    return isValid(ms) ? ms : null;
  } catch {
    return null;
  }
}

export interface AutoRefreshOptions {
  /** Names the page: the choice lives under `logtide:auto-refresh:<key>`. */
  key: string;
  /** Interval when nothing is stored yet. 0 (off) if left out. */
  defaultMs?: number;
  /**
   * Does the reload. May return a promise: automatic ticks wait for it. `reason` tells a press of
   * the button (or the R key) from a tick, so a page can show its loading state only for the press.
   */
  onRefresh: (reason: 'manual' | 'auto') => void | Promise<unknown>;
  /** True while automatic refresh must not run (live tail, edit mode). Read reactively. */
  disabled?: () => boolean;
  /** An older storage key to read once when the new one has no value yet. */
  legacyKey?: string;
}

export interface AutoRefresh {
  /** Chosen interval in ms, 0 when off. */
  readonly intervalMs: number;
  setInterval(ms: number): void;
  /** Reloads now, even while an earlier reload is still running (the page keeps the newest answer). */
  refreshNow(): Promise<void>;
  /** A reload is running. */
  readonly busy: boolean;
  /** Records a load the page ran itself (the first one, a filter change). */
  markLoaded(): void;
  /** When the last reload finished without throwing. */
  readonly lastUpdated: Date | null;
}

/**
 * Auto-refresh of one page. Call it while the component initialises: it registers an effect that
 * ticks while the tab is visible (and refreshes once when the tab comes back), skips a tick while
 * a reload runs, stops while `disabled()` is true and stops for good when the component goes away.
 */
export function createAutoRefresh(opts: AutoRefreshOptions): AutoRefresh {
  const storageName = STORAGE_PREFIX + opts.key;

  const initial = (): number => {
    const stored = readStored(storageName);
    if (stored !== null) return stored;
    const legacy = opts.legacyKey ? readStored(opts.legacyKey) : null;
    if (legacy !== null) return legacy;
    return Math.max(0, opts.defaultMs ?? 0);
  };

  let intervalMs = $state(initial());
  let busy = $state(false);
  let lastUpdated = $state<Date | null>(null);
  let active = 0;
  let startedAt = 0;

  async function run(reason: 'manual' | 'auto'): Promise<void> {
    // A tick never piles up on a running reload; one that has hung for a few minutes stops counting.
    if (reason === 'auto' && active > 0 && Date.now() - startedAt < STUCK_MS) return;
    active++;
    startedAt = Date.now();
    busy = true;
    try {
      await opts.onRefresh(reason);
      lastUpdated = new Date();
    } catch {
      // The page shows its own error; a failed reload must not stop the next tick.
    } finally {
      active--;
      busy = active > 0;
    }
  }

  $effect(() => {
    const ms = intervalMs;
    if (ms <= 0 || opts.disabled?.()) return;
    return startVisiblePolling(() => void run('auto'), ms);
  });

  return {
    get intervalMs() {
      return intervalMs;
    },
    setInterval(ms: number) {
      if (!isValid(ms)) return;
      intervalMs = ms;
      if (!browser) return;
      try {
        localStorage.setItem(storageName, String(ms));
      } catch {
        // Storage may be blocked: the choice then lasts for this visit only.
      }
    },
    refreshNow: () => run('manual'),
    markLoaded() {
      lastUpdated = new Date();
    },
    get busy() {
      return busy;
    },
    get lastUpdated() {
      return lastUpdated;
    },
  };
}
