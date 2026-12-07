import { describe, it, expect, vi, beforeEach } from 'vitest';

const { listCapabilities } = vi.hoisted(() => ({ listCapabilities: vi.fn() }));
vi.mock('$lib/api/capabilities', () => ({ listCapabilities }));

import { capabilitiesStore } from './capabilities';

describe('capabilitiesStore', () => {
  beforeEach(() => {
    listCapabilities.mockReset();
    capabilitiesStore.reset();
  });

  it('treats everything as enabled before load', () => {
    expect(capabilitiesStore.isEnabled('errors.enabled')).toBe(true);
    expect(capabilitiesStore.limitOf('monitors.max')).toBeNull();
  });

  it('reads booleans and limits after load', async () => {
    listCapabilities.mockResolvedValue({
      'errors.enabled': { kind: 'boolean', enabled: false },
      'sessions.enabled': { kind: 'boolean', enabled: true },
      'monitors.max': { kind: 'limit', limit: 5 },
      'members.max': { kind: 'limit', limit: null },
    });
    await capabilitiesStore.load('org-1');
    expect(capabilitiesStore.isEnabled('errors.enabled')).toBe(false);
    expect(capabilitiesStore.isEnabled('sessions.enabled')).toBe(true);
    expect(capabilitiesStore.isEnabled('web_vitals.enabled')).toBe(true);
    expect(capabilitiesStore.limitOf('monitors.max')).toBe(5);
    expect(capabilitiesStore.limitOf('members.max')).toBeNull();
    expect(capabilitiesStore.limitOf('unknown.key')).toBeNull();
  });

  it('fetches once per organization', async () => {
    listCapabilities.mockResolvedValue({});
    await capabilitiesStore.load('org-1');
    await capabilitiesStore.load('org-1');
    expect(listCapabilities).toHaveBeenCalledTimes(1);
    await capabilitiesStore.load('org-2');
    expect(listCapabilities).toHaveBeenCalledTimes(2);
  });

  it('drops the previous organization data while the next one loads', async () => {
    listCapabilities.mockResolvedValueOnce({ 'monitors.max': { kind: 'limit', limit: 1 } });
    await capabilitiesStore.load('org-1');
    let resolveB!: (v: unknown) => void;
    listCapabilities.mockImplementationOnce(() => new Promise((r) => (resolveB = r)));
    const b = capabilitiesStore.load('org-2');
    expect(capabilitiesStore.limitOf('monitors.max')).toBeNull();
    resolveB({ 'monitors.max': { kind: 'limit', limit: 9 } });
    await b;
    expect(capabilitiesStore.limitOf('monitors.max')).toBe(9);
  });

  it('ignores a stale response and retries after a failure', async () => {
    let resolveA!: (v: unknown) => void;
    listCapabilities.mockImplementationOnce(() => new Promise((r) => (resolveA = r)));
    listCapabilities.mockResolvedValueOnce({ 'monitors.max': { kind: 'limit', limit: 2 } });
    const a = capabilitiesStore.load('org-a');
    await capabilitiesStore.load('org-b');
    resolveA({ 'monitors.max': { kind: 'limit', limit: 99 } });
    await a;
    expect(capabilitiesStore.limitOf('monitors.max')).toBe(2);

    capabilitiesStore.reset();
    listCapabilities.mockRejectedValueOnce(new Error('boom'));
    await capabilitiesStore.load('org-c');
    expect(capabilitiesStore.isEnabled('errors.enabled')).toBe(true);
    listCapabilities.mockResolvedValueOnce({});
    await capabilitiesStore.load('org-c');
    expect(listCapabilities).toHaveBeenCalledTimes(4);
  });
});

describe('capabilitiesStore settled flag', () => {
  beforeEach(() => {
    listCapabilities.mockReset();
    capabilitiesStore.reset();
  });

  it('is false before load, true after success and after failure', async () => {
    let seen: boolean[] = [];
    const unsub = capabilitiesStore.subscribe((s) => seen.push(s.settled));
    expect(seen.at(-1)).toBe(false);
    listCapabilities.mockResolvedValueOnce({});
    await capabilitiesStore.load('org-1');
    expect(seen.at(-1)).toBe(true);
    listCapabilities.mockRejectedValueOnce(new Error('boom'));
    const p = capabilitiesStore.load('org-2');
    expect(seen.at(-1)).toBe(false);
    await p;
    expect(seen.at(-1)).toBe(true);
    unsub();
  });

  it('survives a synchronous throw from the api', async () => {
    listCapabilities.mockImplementationOnce(() => {
      throw new Error('sync');
    });
    await capabilitiesStore.load('org-1');
    expect(capabilitiesStore.isEnabled('errors.enabled')).toBe(true);
  });
});
