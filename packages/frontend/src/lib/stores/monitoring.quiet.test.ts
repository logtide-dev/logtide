import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

const h = vi.hoisted(() => ({ listMonitors: vi.fn() }));
vi.mock('$lib/api/monitoring', async (orig) => ({
  ...(await orig<typeof import('$lib/api/monitoring')>()),
  listMonitors: h.listMonitors,
}));

import { monitoringStore, monitors, monitorsLoading, monitorsError } from './monitoring';

beforeEach(() => {
  h.listMonitors.mockReset();
});

describe('monitoring store quiet reload', () => {
  it('a quiet reload never raises the loading flag', async () => {
    h.listMonitors.mockResolvedValue({ monitors: [{ id: 'm1' }] });
    const seen: boolean[] = [];
    const stop = monitorsLoading.subscribe((v) => seen.push(v));
    await monitoringStore.load('org', undefined, true);
    stop();
    expect(seen.every((v) => v === false)).toBe(true);
    expect(get(monitors)).toHaveLength(1);
  });

  it('a failed quiet reload keeps the list and raises no error', async () => {
    h.listMonitors.mockRejectedValue(new Error('down'));
    await monitoringStore.load('org', undefined, true);
    expect(get(monitors)).toHaveLength(1);
    expect(get(monitorsError)).toBeNull();
  });

  it('a failed normal reload reports the error', async () => {
    h.listMonitors.mockRejectedValue(new Error('down'));
    await monitoringStore.load('org');
    expect(get(monitorsError)).toBe('down');
  });
});
