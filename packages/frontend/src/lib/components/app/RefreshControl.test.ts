import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/svelte';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));

import Harness from '$lib/utils/auto-refresh.harness.svelte';
import type { AutoRefresh, AutoRefreshOptions } from '$lib/utils/auto-refresh.svelte';
import { shortcutsStore } from '$lib/stores/shortcuts';
import { displayPreferences } from '$lib/stores/display-preferences';

function mount(options: Partial<AutoRefreshOptions> = {}, props: Record<string, unknown> = {}) {
  let refresh!: AutoRefresh;
  const onRefresh = options.onRefresh ?? vi.fn();
  const { rerender } = render(Harness, {
    options: { key: 'ctl', onRefresh, ...options },
    onReady: (r: AutoRefresh) => (refresh = r),
    control: true,
    ...props,
  });
  return { refresh, rerender, onRefresh: onRefresh as ReturnType<typeof vi.fn> };
}

async function openMenu() {
  await fireEvent.keyDown(screen.getByRole('button', { name: 'Auto-refresh options' }), { key: 'Enter' });
}

beforeEach(() => {
  localStorage.clear();
  displayPreferences.set({ hour12: false, timeZone: 'UTC' });
  // jsdom has no layout: an element counts as rendered.
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  shortcutsStore.install();
});
afterEach(() => {
  cleanup();
  shortcutsStore.uninstall();
  vi.restoreAllMocks();
});

describe('RefreshControl', () => {
  it('refreshes when the button is pressed', async () => {
    const { onRefresh } = mount();
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes with the R key and names it on the button', async () => {
    const { onRefresh } = mount();
    const button = screen.getByRole('button', { name: 'Refresh' });
    expect(button.getAttribute('aria-keyshortcuts')).toBe('R');
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true }));
    await Promise.resolve();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('lists the intervals with the current one checked', async () => {
    mount({ defaultMs: 60_000 });
    await openMenu();
    expect(await screen.findByText('Auto-refresh')).toBeInTheDocument();
    for (const label of ['Off', '10s', '30s', '1m', '5m', '15m']) {
      expect(screen.getByRole('menuitemradio', { name: label })).toBeInTheDocument();
    }
    expect(screen.getByRole('menuitemradio', { name: '1m' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('menuitemradio', { name: 'Off' })).toHaveAttribute('aria-checked', 'false');
  });

  it('picking an interval sets and stores it, and shows it next to the icon', async () => {
    const { refresh } = mount();
    expect(screen.queryByTestId('refresh-interval')).toBeNull();
    await openMenu();
    await fireEvent.click(await screen.findByRole('menuitemradio', { name: '30s' }));
    expect(refresh.intervalMs).toBe(30_000);
    expect(localStorage.getItem('logtide:auto-refresh:ctl')).toBe('30000');
    expect(screen.getByTestId('refresh-interval')).toHaveTextContent('30s');
  });

  it('shows when it was last updated, in the display clock, and the note', async () => {
    const { refresh } = mount({}, { note: 'This page updates live' });
    await openMenu();
    expect(await screen.findByTestId('refresh-note')).toHaveTextContent('This page updates live');
    expect(screen.queryByTestId('refresh-updated')).toBeNull();
    cleanup();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-05T21:07:09Z'));
    const again = mount();
    await again.refresh.refreshNow();
    vi.useRealTimers();
    await openMenu();
    expect(await screen.findByTestId('refresh-updated')).toHaveTextContent('Last refresh 21:07:09');
    expect(refresh).toBeDefined();
  });

  it('records the first load the page runs itself', async () => {
    const { refresh, rerender } = mount({}, { busy: true });
    expect(refresh.lastUpdated).toBeNull();
    await rerender({ busy: false });
    expect(refresh.lastUpdated).toBeInstanceOf(Date);
  });

  it('does not record a refresh that failed', async () => {
    let fail!: (e: Error) => void;
    const onRefresh = vi.fn(() => new Promise<void>((_, reject) => (fail = reject)));
    const { refresh, rerender } = mount({ onRefresh });
    const done = refresh.refreshNow();
    await rerender({ busy: true });
    fail(new Error('boom'));
    await done;
    await rerender({ busy: false });
    expect(refresh.lastUpdated).toBeNull();
  });

  it('disables both parts and explains why', async () => {
    mount({}, { disabled: true, disabledReason: 'Pick a metric first' });
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Auto-refresh options' })).toBeDisabled();
    expect(screen.getByTestId('refresh-control')).toHaveAttribute('title', 'Pick a metric first');
  });
});
