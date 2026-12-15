import { SvelteMap } from 'svelte/reactivity';
import { tracesAPI } from '$lib/api/traces';
import { rankLabel, rankWindow } from '$lib/utils/span-rank';

type Rank = { text: string; slow: boolean };

/**
 * Looks up the exact percentile rank of a span among the same operation in the
 * hour before the trace. One request per project, window, service, operation and
 * duration; answers (and failures, stored as "nothing to show") live as long as
 * the helper. The key holds everything the answer depends on, so an answer can
 * never be served for another span, trace or project.
 */
export function createSpanRanks(projectId: () => string, traceStartIso: () => string) {
  // null = settled with nothing to show; absent = not asked yet or still loading.
  const results = new SvelteMap<string, Rank | null>();
  const asked = new Set<string>();

  async function load(key: string, service: string, operation: string, durationMs: number, pid: string, window: { from: string; to: string }) {
    asked.add(key);
    try {
      const counts = await tracesAPI.getSpanRank({ projectId: pid, service, operation, durationMs, from: window.from, to: window.to });
      results.set(key, counts ? rankLabel(counts) : null);
    } catch {
      results.set(key, null);
    }
  }

  return {
    rankFor(service: string, operation: string, durationMs: number): Rank | null {
      if (!operation || !Number.isFinite(durationMs) || durationMs < 0) return null;
      const window = rankWindow(traceStartIso());
      // No usable start: nothing to ask and nothing to remember. Never write state here, this runs during render.
      if (!window) return null;
      const pid = projectId();
      const key = JSON.stringify([pid, window.from, service, operation, durationMs]);
      const found = results.get(key) ?? null;
      if (!asked.has(key)) void load(key, service, operation, durationMs, pid, window);
      return found;
    },
  };
}
