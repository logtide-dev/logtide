import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/svelte';
import { flushSync } from 'svelte';
import Harness from './auto-refresh.harness.svelte';
import type { AutoRefresh, AutoRefreshOptions } from './auto-refresh.svelte';

vi.mock('$app/environment', () => ({ browser: true }));

const KEY = 'logtide:auto-refresh:test';

function mount(options: Partial<AutoRefreshOptions> = {}) {
  let refresh!: AutoRefresh;
  const onRefresh = options.onRefresh ?? vi.fn();
  const view = render(Harness, {
    options: { key: 'test', onRefresh, ...options },
    onReady: (r: AutoRefresh) => (refresh = r),
  });
  return { refresh, onRefresh: onRefresh as ReturnType<typeof vi.fn>, view, setOff: (v: boolean) => view.component.setOff(v) };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('createAutoRefresh', () => {
  it('starts at the default and does not tick when it is off', async () => {
    const { refresh, onRefresh } = mount();
    expect(refresh.intervalMs).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it('ticks at the default interval', async () => {
    const { refresh, onRefresh } = mount({ defaultMs: 60_000 });
    expect(refresh.intervalMs).toBe(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('persists the chosen interval under the page key and reads it back', async () => {
    const { refresh } = mount({ defaultMs: 60_000 });
    refresh.setInterval(30_000);
    expect(refresh.intervalMs).toBe(30_000);
    expect(localStorage.getItem(KEY)).toBe('30000');
    cleanup();
    const again = mount({ defaultMs: 60_000 });
    expect(again.refresh.intervalMs).toBe(30_000);
  });

  it('remembers Off over a non-zero default', () => {
    localStorage.setItem(KEY, '0');
    expect(mount({ defaultMs: 60_000 }).refresh.intervalMs).toBe(0);
  });

  it.each(['abc', '12345', '-30000', '', '30000.5'])('ignores the invalid stored value %j', (raw) => {
    localStorage.setItem(KEY, raw);
    expect(mount({ defaultMs: 60_000 }).refresh.intervalMs).toBe(60_000);
  });

  it('ignores an interval that is not offered', () => {
    const { refresh } = mount();
    refresh.setInterval(1234);
    expect(refresh.intervalMs).toBe(0);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('reads the legacy key once when there is no value yet', () => {
    localStorage.setItem('old_key', '300000');
    expect(mount({ legacyKey: 'old_key' }).refresh.intervalMs).toBe(300_000);
    cleanup();
    localStorage.setItem(KEY, '10000');
    expect(mount({ legacyKey: 'old_key' }).refresh.intervalMs).toBe(10_000);
  });

  it('changing the interval restarts the timer', async () => {
    const { refresh, onRefresh } = mount({ defaultMs: 60_000 });
    refresh.setInterval(10_000);
    flushSync();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    refresh.setInterval(0);
    flushSync();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('stops while disabled and resumes after', async () => {
    const { onRefresh, setOff } = mount({ defaultMs: 10_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    setOff(true);
    flushSync();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    setOff(false);
    flushSync();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('skips a tick while a refresh is running, but a manual press always runs', async () => {
    const finishers: Array<() => void> = [];
    const onRefresh = vi.fn(() => new Promise<void>((resolve) => finishers.push(resolve)));
    const { refresh } = mount({ defaultMs: 10_000, onRefresh });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refresh.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenLastCalledWith('auto');
    void refresh.refreshNow();
    expect(onRefresh).toHaveBeenCalledTimes(2);
    expect(onRefresh).toHaveBeenLastCalledWith('manual');
    finishers[1]();
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh.busy).toBe(true);
    finishers[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh.busy).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onRefresh).toHaveBeenCalledTimes(3);
  });

  it('a refresh that never answers stops holding back the ticks after a few minutes', async () => {
    const onRefresh = vi.fn(() => new Promise<void>(() => undefined));
    mount({ defaultMs: 60_000, onRefresh });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('refreshNow runs and records when it finished', async () => {
    const { refresh, onRefresh } = mount();
    expect(refresh.lastUpdated).toBeNull();
    await refresh.refreshNow();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(refresh.lastUpdated).toBeInstanceOf(Date);
  });

  it('a failed refresh does not set lastUpdated nor stop the next one', async () => {
    const onRefresh = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    const { refresh } = mount({ defaultMs: 10_000, onRefresh });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refresh.lastUpdated).toBeNull();
    expect(refresh.busy).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refresh.lastUpdated).toBeInstanceOf(Date);
  });

  it('pauses while the tab is hidden and refreshes once on return', async () => {
    const { onRefresh } = mount({ defaultMs: 10_000 });
    const set = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    set('hidden');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRefresh).not.toHaveBeenCalled();
    set('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('stops when the component is destroyed', async () => {
    const { onRefresh } = mount({ defaultMs: 10_000 });
    cleanup();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRefresh).not.toHaveBeenCalled();
  });
});
