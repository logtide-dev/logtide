import { randomUUID } from 'crypto';
import { reservoir } from '../../database/reservoir.js';
import { mapApiLog, queryService, type ApiLog } from '../query/service.js';
import { buildLogFilter } from '../query/build-log-filter.js';
import { createLiveTailBatchFilter, notificationManager } from '../streaming/index.js';
import { McpToolError } from './access-context.js';

export const MAX_CONCURRENT_WAITS = 2;
/** After the first match, keep collecting this long to batch a burst. */
export const BATCH_WINDOW_MS = 500;
export const POLL_INTERVAL_MS = 2000;

const activeWaits = new Map<string, number>();

/**
 * Takes one wait slot of a credential (max 2 at a time). The returned function
 * releases it and is safe to call more than once.
 */
export function acquireWaitSlot(credentialId: string): () => void {
  const current = activeWaits.get(credentialId) ?? 0;
  if (current >= MAX_CONCURRENT_WAITS) {
    throw new McpToolError(
      `Too many concurrent wait_for_logs calls for this credential (max ${MAX_CONCURRENT_WAITS})`,
    );
  }
  activeWaits.set(credentialId, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (activeWaits.get(credentialId) ?? 1) - 1;
    if (n <= 0) activeWaits.delete(credentialId);
    else activeWaits.set(credentialId, n);
  };
}

export interface WaitForLogsParams {
  projectId: string;
  organizationId: string;
  filter: { service?: string; level?: string[]; q?: string };
  timeoutMs: number;
  limit: number;
  signal?: AbortSignal;
  /** Wraps reads so they run in the request context of the project. */
  run?: <T>(fn: () => Promise<T>) => Promise<T>;
}

export interface WaitForLogsResult {
  logs: ApiLog[];
  /** Nothing matched in time. False when `incomplete` leaves that open. */
  timedOut: boolean;
  /** Logs arrived that were not compared with the filter in time: there may be more matches than `logs`. */
  incomplete: boolean;
}

/**
 * Waits for new logs matching a filter. Uses the live tail subscription when
 * the notification manager is ready, otherwise polls the query service.
 * Every path (match, timeout, error, abort) unsubscribes and clears its timers.
 * Throws LogQueryError for an invalid q.
 */
export function waitForLogs(params: WaitForLogsParams): Promise<WaitForLogsResult> {
  const { projectId, filter, timeoutMs, limit, signal } = params;
  const run = params.run ?? (<T>(fn: () => Promise<T>) => fn());

  const built = buildLogFilter({ q: filter.q, service: filter.service, level: filter.level as never });
  const filterBatch = createLiveTailBatchFilter(
    { services: filter.service ? [filter.service] : undefined, levels: filter.level, query: built.query },
    async () => params.organizationId,
  );
  const started = new Date();
  const collected = new Map<string, ApiLog>();
  let incomplete = false;
  /** Batches still being read or compared. */
  let pending = 0;

  return new Promise<WaitForLogsResult>((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let batchTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;

    const onAbort = () => finish();

    function cleanup(): void {
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (batchTimer) clearTimeout(batchTimer);
      if (pollTimer) clearTimeout(pollTimer);
      timeoutTimer = batchTimer = pollTimer = undefined;
      signal?.removeEventListener('abort', onAbort);
      if (unsubscribe) {
        const u = unsubscribe;
        unsubscribe = undefined;
        u();
      }
    }

    function finish(error?: unknown): void {
      if (settled) return;
      cleanup();
      if (error !== undefined) {
        reject(error);
        return;
      }
      const logs = [...collected.values()]
        .sort((a, b) => a.time.getTime() - b.time.getTime())
        .slice(0, limit);
      const open = incomplete || pending > 0;
      resolve({ logs, timedOut: logs.length === 0 && !open, incomplete: open });
    }

    /** A failed read still returns what was already collected; it rejects only when nothing was. */
    function fail(err: unknown): void {
      incomplete = true;
      if (collected.size > 0) finish();
      else finish(err);
    }

    function add(logs: ApiLog[]): void {
      for (const log of logs) if (!collected.has(log.id)) collected.set(log.id, log);
      if (collected.size === 0 || settled) return;
      if (collected.size >= limit) {
        finish();
      } else if (!batchTimer) {
        batchTimer = setTimeout(() => void flush(), BATCH_WINDOW_MS);
      }
    }

    let flush: () => Promise<void> = async () => finish();
    let onTimeout: () => Promise<void> = async () => finish();
    let closing = false;

    if (signal?.aborted) {
      finish();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timeoutTimer = setTimeout(() => void onTimeout(), timeoutMs);

    if (notificationManager.isReady()) {
      try {
        unsubscribe = notificationManager.subscribe({
        id: `mcp-wait-${randomUUID()}`,
        projectId,
        services: filter.service ? [filter.service] : undefined,
        levels: filter.level,
        onNotification: async (event) => {
          if (settled) return;
          pending++;
          try {
            const rows = await run(() => reservoir.getByIds({ ids: event.logIds, projectId }));
            if (settled) return;
            const { matched, incomplete: leftOut } = await filterBatch(rows);
            if (leftOut) incomplete = true;
            pending--;
            if (!settled) add(matched.map(mapApiLog));
          } catch (err) {
            pending--;
            fail(err);
          }
        },
      });
      } catch (err) {
        finish(err);
      }
      return;
    }

    const poll = async (): Promise<void> => {
      const result = await run(() =>
        queryService.queryLogs({
          projectId,
          q: filter.q,
          service: filter.service,
          level: filter.level as never,
          from: started,
          to: new Date(),
          limit,
          skipCache: true,
        }),
      );
      if (!settled) add(result.logs);
    };
    // In polling mode the batch window ends with one more read to catch the burst.
    flush = async () => {
      try {
        await poll();
        finish();
      } catch (err) {
        fail(err);
      }
    };
    // Read once more at the deadline, so logs of the last seconds are not missed.
    onTimeout = async () => {
      if (settled) return;
      closing = true;
      if (batchTimer) clearTimeout(batchTimer);
      if (pollTimer) clearTimeout(pollTimer);
      batchTimer = pollTimer = undefined;
      try {
        await poll();
        finish();
      } catch (err) {
        fail(err);
      }
    };
    const schedule = () => {
      pollTimer = setTimeout(async () => {
        pollTimer = undefined;
        try {
          await poll();
        } catch (err) {
          fail(err);
          return;
        }
        if (!settled && !closing && !batchTimer) schedule();
      }, POLL_INTERVAL_MS);
    };
    schedule();
  });
}
