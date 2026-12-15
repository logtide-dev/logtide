import { SvelteMap } from 'svelte/reactivity';
import { tracesAPI } from '$lib/api/traces';
import { operationBucket } from './span-semantics';

type Percentiles = { p50: number; p95: number; p99: number };

const HOUR_MS = 60 * 60 * 1000;
/** Spans of the operation the hour before must hold for a comparison. */
const MIN_SAMPLES = 10;

/**
 * Looks up how a span's duration compares with the same operation in the hour
 * before the trace. One request per `service|operation`, results (and failures,
 * stored as "no data") live as long as the helper, so rendering never refetches.
 */
export function createOperationBuckets(projectId: () => string, traceStartIso: () => string) {
  // null = settled with no data; absent = not asked yet or still loading.
  const results = new SvelteMap<string, Percentiles | null>();
  const asked = new Set<string>();

  function load(key: string, service: string, operation: string) {
    asked.add(key);
    const start = Date.parse(traceStartIso());
    // No usable start: stays "no data". Never write state here, this runs during render.
    if (!Number.isFinite(start)) return;
    tracesAPI
      .getOperations({
        projectId: projectId(),
        from: new Date(start - HOUR_MS).toISOString(),
        to: new Date(start).toISOString(),
        service,
        operation,
        kinds: 'all',
        limit: 1,
      })
      .then((rows) => {
        const row = rows?.find((r) => r.service === service && r.operation === operation);
        // A handful of samples makes any slower span read "very slow": below MIN_SAMPLES there is no data.
        const enough = row !== undefined && row.count >= MIN_SAMPLES;
        results.set(key, enough ? { p50: row.p50Ms, p95: row.p95Ms, p99: row.p99Ms } : null);
      })
      .catch(() => {
        results.set(key, null);
      });
  }

  return {
    bucketFor(service: string, operation: string, durationMs: number): string | null {
      if (!operation) return null;
      const key = `${service}|${operation}`;
      const found = results.get(key);
      if (!asked.has(key)) load(key, service, operation);
      return found ? operationBucket(durationMs, found) : null;
    },
  };
}
