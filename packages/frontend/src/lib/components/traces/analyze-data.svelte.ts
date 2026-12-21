import { createLatest } from '$lib/utils/latest';
import {
  tracesAPI,
  type SpanAggregateResponse,
  type SpanAttributeKey,
  type SpanHeatmapResponse,
  type SpanListItem,
} from '$lib/api/traces';

/** What a slot's data was asked for: a chart must be drawn on the range (and bucket size) it was answered for. */
export interface SlotMeta {
  /** The projects the answer is for; compared as a set, not by identity. */
  projectId: string | string[];
  from: Date;
  to: Date;
}

/** One area of the Analyze tab: its own data, error and request guard. */
export interface Slot<T> {
  readonly data: T | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly timedOut: boolean;
  /** Signature of the request whose answer (or failure) the slot holds. */
  readonly signature: string | null;
  /** The project and range the data in `data` was asked for. */
  readonly meta: SlotMeta | null;
  /** Counts the answers that were not quiet. */
  readonly loads: number;
  /**
   * Fetch unless the slot already holds, or is loading, this signature. `quiet` (an auto-refresh tick)
   * shows no loading state and keeps what the slot holds when the request fails.
   */
  ensure(signature: string, fetcher: () => Promise<T>, meta: SlotMeta, quiet?: boolean): void;
  /** Fetch again whatever the signature is (the retry button). */
  reload(signature: string, fetcher: () => Promise<T>, meta: SlotMeta): void;
}

function createSlot<T>(): Slot<T> {
  let data = $state.raw<T | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let timedOut = $state(false);
  let signature = $state<string | null>(null);
  let meta = $state.raw<SlotMeta | null>(null);
  let loads = $state(0);
  const guard = createLatest();

  function run(next: string, fetcher: () => Promise<T>, asked: SlotMeta, quiet = false) {
    signature = next;
    const current = guard.begin();
    if (!quiet) {
      loading = true;
      error = null;
      timedOut = false;
    }
    fetcher().then(
      (result) => {
        if (!current()) return;
        data = result;
        meta = asked;
        loading = false;
        error = null;
        timedOut = false;
        if (!quiet) loads++;
      },
      (e: unknown) => {
        if (!current() || quiet) return;
        data = null;
        meta = null;
        loads++;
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
    get meta() { return meta; },
    get loads() { return loads; },
    ensure(next, fetcher, asked, quiet = false) {
      if (signature === next) return;
      // The load already on its way brings the same answer.
      if (quiet && loading) return;
      run(next, fetcher, asked, quiet && signature !== null);
    },
    reload: (next, fetcher, asked) => run(next, fetcher, asked),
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
