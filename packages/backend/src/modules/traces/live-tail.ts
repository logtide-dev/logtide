import { QueryTimeoutError } from '@logtide/reservoir';

/** The longest window one poll reads: traces that start further back than this are not tailed. */
export const LIVE_TAIL_MAX_WINDOW_MS = 120_000;
/** Polls that ran out of time one after the other before the tail gives up. */
export const LIVE_TAIL_TIMEOUTS_BEFORE_STOP = 3;
const TOO_SLOW = 'Live tail stopped: these filters take too long to read. Narrow them, then turn it on again.';

interface TailedTrace {
  trace_id: string;
  start_time: Date | string;
}

export interface LiveTailInput<T> {
  list: (from: Date, to: Date) => Promise<T[]>;
  send: (trace: T) => void;
  /** Keeps the stream open. */
  beat: () => void;
  /** Ends the stream; the reason is for the reader, null for a failure the client retries. */
  stop: (reason: string | null) => void;
}

/**
 * One tick of the trace live tail. A tick that finds the one before still
 * reading does nothing, so slow filters never hold more than one connection.
 */
export function createLiveTailPoll<T extends TailedTrace>({ list, send, beat, stop }: LiveTailInput<T>) {
  let last = Date.now();
  let sent = new Set<string>();
  let running = false;
  let stopped = false;
  let timeouts = 0;

  const end = (reason: string | null) => {
    stopped = true;
    stop(reason);
  };

  return async function poll(): Promise<void> {
    if (running || stopped) return;
    running = true;
    try {
      const now = Date.now();
      const traces = await list(new Date(Math.max(last, now - LIVE_TAIL_MAX_WINDOW_MS)), new Date(now));
      timeouts = 0;
      const fresh = traces.filter((t) => !sent.has(t.trace_id));
      if (fresh.length > 0) {
        last = traces.reduce((max, t) => Math.max(max, new Date(t.start_time).getTime()), last);
        // Only those at the newest instant can come back in the next window.
        sent = new Set(traces.filter((t) => new Date(t.start_time).getTime() === last).map((t) => t.trace_id));
        for (const t of fresh) send(t);
      }
      beat();
    } catch (e) {
      if (!(e instanceof QueryTimeoutError)) {
        console.error('Error in traces SSE stream:', e);
        end(null);
      } else if (++timeouts >= LIVE_TAIL_TIMEOUTS_BEFORE_STOP) {
        end(TOO_SLOW);
      } else {
        // Nothing sent and nothing moved: the next poll covers this window.
        beat();
      }
    } finally {
      running = false;
    }
  };
}
