import { readable, writable, type Readable } from 'svelte/store';
import { tracesAPI } from '$lib/api/traces';

/** Project services first (their sorted order), then trace services not in it, in the given order. Feed the result to serviceColorVar / serviceColorToken. */
export function mergeServiceOrder(projectServices: string[], traceServices: string[]): string[] {
  const seen = new Set(projectServices);
  const out = [...projectServices];
  for (const service of traceServices) {
    if (seen.has(service)) continue;
    seen.add(service);
    out.push(service);
  }
  return out;
}

/**
 * Sorted service names per project, loaded once per session so a service keeps the
 * same colour in the trace list and in every trace of the project.
 */
export function createServiceColors(load: (projectId: string) => Promise<string[]>): {
  subscribe: Readable<Record<string, string[]>>['subscribe'];
  ensure(projectId: string): Promise<void>;
  reset(): void;
} {
  const store = writable<Record<string, string[]>>({});
  const loaded = new Set<string>();
  const inFlight = new Map<string, Promise<void>>();
  let generation = 0;

  function ensure(projectId: string): Promise<void> {
    if (!projectId || loaded.has(projectId)) return Promise.resolve();
    const pending = inFlight.get(projectId);
    if (pending) return pending;
    const started = generation;
    const run = Promise.resolve()
      .then(() => load(projectId))
      .then((services) => {
        if (started !== generation) return;
        loaded.add(projectId);
        store.update((all) => ({ ...all, [projectId]: [...new Set(services)].sort() }));
      })
      .catch(() => {
        // not marked loaded: the next ensure retries
      })
      .finally(() => {
        if (inFlight.get(projectId) === run) inFlight.delete(projectId);
      });
    inFlight.set(projectId, run);
    return run;
  }

  function reset(): void {
    generation++;
    loaded.clear();
    inFlight.clear();
    store.set({});
  }

  return { subscribe: store.subscribe, ensure, reset };
}

export const serviceColors = createServiceColors((id) => tracesAPI.getServices(id));
