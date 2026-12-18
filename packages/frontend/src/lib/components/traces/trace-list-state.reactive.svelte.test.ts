import { describe, it, expect } from 'vitest';
import { flushSync } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { createTraceListState } from './trace-list-state.svelte';

function make(qs = '') {
  const cell = new SvelteMap<string, URL>([['url', new URL(`http://localhost/dashboard/traces${qs}`)]]);
  const state = createTraceListState({
    url: () => cell.get('url')!,
    navigate: (next) => cell.set('url', next),
    traces: () => [],
    total: () => 500,
  });
  return state;
}

/** Counts how often an effect reading `read` runs. */
function watch(read: () => unknown) {
  const box = { runs: 0 };
  const cleanup = $effect.root(() => {
    $effect(() => {
      read();
      box.runs++;
    });
  });
  flushSync();
  return { box, cleanup };
}

describe('trace list state reactivity', () => {
  it('an effect reading filters or peekId reruns when the url changes', () => {
    const state = make();
    const f = watch(() => state.filters);
    const p = watch(() => state.peekId);
    state.peek('t1');
    flushSync();
    expect(f.box.runs).toBe(2);
    expect(p.box.runs).toBe(2);
    expect(state.peekId).toBe('t1');
    f.cleanup();
    p.cleanup();
  });

  it('listKey ignores peek, tab and view but follows page and sort', () => {
    const state = make();
    const w = watch(() => state.listKey);
    state.peek('t1');
    flushSync();
    state.patch({ tab: 'map' });
    flushSync();
    state.patch({ viewId: 'sv1' });
    flushSync();
    expect(w.box.runs).toBe(1);
    state.patch({ page: 2 });
    flushSync();
    expect(w.box.runs).toBe(2);
    state.patch({ sortBy: 'duration' });
    flushSync();
    expect(w.box.runs).toBe(3);
    w.cleanup();
  });

  it('keys follow the request budget', () => {
    const state = make();
    const l = watch(() => state.listKey);
    const f = watch(() => state.facetsKey);
    const v = watch(() => state.volumeKey);
    const runs = () => [l.box.runs, f.box.runs, v.box.runs];

    state.patch({ page: 2 });
    flushSync();
    state.patch({ sortOrder: 'asc' });
    flushSync();
    expect(runs()).toEqual([3, 1, 1]);

    state.toggleStatus('errors');
    flushSync();
    state.patch({ minDuration: 10 });
    flushSync();
    state.toggleRootOperation('GET /a');
    flushSync();
    // The root operation is part of the volume key too: the chart follows it.
    expect(runs()).toEqual([6, 4, 2]);

    state.toggleService('api');
    flushSync();
    expect(runs()).toEqual([7, 5, 3]);
    state.patch({ operation: 'db' });
    flushSync();
    expect(runs()).toEqual([8, 6, 4]);

    state.patch({ tab: 'operations' });
    flushSync();
    state.peek('t9');
    flushSync();
    expect(runs()).toEqual([8, 6, 4]);
    l.cleanup();
    f.cleanup();
    v.cleanup();
  });
});
