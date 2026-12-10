import { writable, get } from 'svelte/store';
import { listCapabilities, type CapabilityMap } from '$lib/api/capabilities';

/**
 * Capabilities (limits and switches) of the active organization, fetched once
 * per organization. Until they are loaded nothing is restricted in the UI: the
 * server enforces every limit either way.
 */
interface CapabilitiesState {
  orgId: string | null;
  capabilities: CapabilityMap;
  loaded: boolean;
  /** True once the load for this organization finished, successfully or not. */
  settled: boolean;
}

function initial(): CapabilitiesState {
  return { orgId: null, capabilities: {}, loaded: false, settled: false };
}

function createCapabilitiesStore() {
  const state = writable<CapabilitiesState>(initial());
  // Monotonic token: only the latest load may write state.
  let loadId = 0;
  let inflight: { orgId: string; promise: Promise<void> } | null = null;

  async function load(organizationId: string): Promise<void> {
    const s = get(state);
    if (s.orgId === organizationId && s.loaded) return;
    if (inflight && inflight.orgId === organizationId) return inflight.promise;

    const myId = ++loadId;
    state.set({ orgId: organizationId, capabilities: {}, loaded: false, settled: false });

    const promise: Promise<void> = (async () => {
      try {
        const capabilities = await listCapabilities(organizationId);
        if (myId !== loadId) return;
        state.set({ orgId: organizationId, capabilities, loaded: true, settled: true });
      } catch {
        // Not loaded: the UI stays unrestricted and a later load retries.
        if (myId === loadId) {
          state.set({ orgId: organizationId, capabilities: {}, loaded: false, settled: true });
        }
      }
    })().finally(() => {
      if (inflight?.promise === promise) inflight = null;
    });
    inflight = { orgId: organizationId, promise };
    return promise;
  }

  /** The loaded capability entry, only when the settled state belongs to this organization. */
  function entryOf(key: string, organizationId: string) {
    const s = get(state);
    if (s.orgId !== organizationId || !s.settled) return undefined;
    return s.capabilities[key];
  }

  /**
   * The limit of a capability, or null when unlimited, unknown, not loaded, or
   * loaded for another organization.
   */
  function limitOf(key: string, organizationId: string): number | null {
    const entry = entryOf(key, organizationId);
    if (!entry || entry.kind === 'boolean') return null;
    return entry.limit;
  }

  /** False only when a loaded boolean capability is switched off. */
  function isEnabled(key: string, organizationId: string): boolean {
    const entry = entryOf(key, organizationId);
    return !entry || entry.kind !== 'boolean' || entry.enabled;
  }

  /**
   * Re-fetch the capabilities of an organization without clearing what is
   * shown: the state only changes when the new answer arrives, and a failed
   * fetch keeps the previous state.
   */
  async function refresh(organizationId: string): Promise<void> {
    const myId = ++loadId;
    inflight = null;
    try {
      const capabilities = await listCapabilities(organizationId);
      if (myId !== loadId) return;
      state.set({ orgId: organizationId, capabilities, loaded: true, settled: true });
    } catch {
      // Keep the previous state; the caller may try again later.
    }
  }

  function reset() {
    loadId++;
    inflight = null;
    state.set(initial());
  }

  return { subscribe: state.subscribe, load, limitOf, isEnabled, refresh, reset };
}

export const capabilitiesStore = createCapabilitiesStore();
