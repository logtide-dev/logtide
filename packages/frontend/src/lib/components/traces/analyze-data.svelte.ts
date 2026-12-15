import { createLatest } from '$lib/utils/latest';
import {
  tracesAPI,
  type SpanAggregateResponse,
  type SpanAttributeKey,
  type SpanHeatmapResponse,
  type SpanListItem,
} from '$lib/api/traces';

/** One area of the Analyze tab: its own data, error and request guard. */
export interface Slot<T> {
  readonly data: T | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly timedOut: boolean;
  /** Signature of the request whose answer (or failure) the slot holds. */
  readonly signature: string | null;
  /** Fetch unless the slot already holds, or is loading, this signature. */
  ensure(signature: string, fetcher: () => Promise<T>): void;
  /** Fetch again whatever the signature is (the retry button). */
  reload(signature: string, fetcher: () => Promise<T>): void;
}

function createSlot<T>(): Slot<T> {
  let data = $state.raw<T | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let timedOut = $state(false);
  let signature = $state<string | null>(null);
  const guard = createLatest();

  function run(next: string, fetcher: () => Promise<T>) {
    signature = next;
    const current = guard.begin();
    loading = true;
    error = null;
    timedOut = false;
    fetcher().then(
      (result) => {
        if (!current()) return;
        data = result;
        loading = false;
      },
      (e: unknown) => {
        if (!current()) return;
        data = null;
        loading = false;
        error = e instanceof Error && e.message ? e.message : 'The request failed';
        timedOut = (e as { timedOut?: boolean } | null)?.timedOut === true;
      },
    );
  }

  return {
    get data() { return data; },
    get loading() { return loading; },
    get error() { return error; },
    get timedOut() { return timedOut; },
    get signature() { return signature; },
    ensure(next, fetcher) {
      if (signature === next) return;
      run(next, fetcher);
    },
    reload: run,
  };
}

/**
 * The four requests of the Analyze tab. It lives with the page, not with the tab component, so leaving the
 * tab and coming back finds the same answers and asks for nothing that has not changed.
 */
export function createAnalyzeData() {
  const table = createSlot<SpanAggregateResponse>();
  const series = createSlot<SpanAggregateResponse>();
  const heatmap = createSlot<SpanHeatmapResponse>();
  const list = createSlot<{ spans: SpanListItem[]; total: number }>();

  const keyCache = new Map<string, SpanAttributeKey[]>();

  /** Attribute keys, cached per project and range; a failure is not cached. */
  async function loadKeys(cacheKey: string, query: Parameters<typeof tracesAPI.getSpanAttributeKeys>[0]) {
    const hit = keyCache.get(cacheKey);
    if (hit) return hit;
    const keys = await tracesAPI.getSpanAttributeKeys(query);
    keyCache.set(cacheKey, keys);
    return keys;
  }

  return { table, series, heatmap, list, loadKeys };
}

export type AnalyzeData = ReturnType<typeof createAnalyzeData>;
