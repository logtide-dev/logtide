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
}

function initial(): CapabilitiesState {
  return { orgId: null, capabilities: {}, loaded: false };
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
    state.set({ orgId: organizationId, capabilities: {}, loaded: false });

    const promise = (async () => {
      try {
        const capabilities = await listCapabilities(organizationId);
        if (myId !== loadId) return;
        state.set({ orgId: organizationId, capabilities, loaded: true });
      } catch {
        // Not loaded: the UI stays unrestricted and a later load retries.
      } finally {
        if (inflight?.promise === promise) inflight = null;
      }
    })();
    inflight = { orgId: organizationId, promise };
    return promise;
  }

  /** The limit of a capability, or null when unlimited, unknown or not loaded. */
  function limitOf(key: string): number | null {
    const entry = get(state).capabilities[key];
    if (!entry || entry.kind === 'boolean') return null;
    return entry.limit;
  }

  /** False only when a loaded boolean capability is switched off. */
  function isEnabled(key: string): boolean {
    const entry = get(state).capabilities[key];
    return !entry || entry.kind !== 'boolean' || entry.enabled;
  }

  function reset() {
    loadId++;
    inflight = null;
    state.set(initial());
  }

  return { subscribe: state.subscribe, load, limitOf, isEnabled, reset };
}

export const capabilitiesStore = createCapabilitiesStore();
