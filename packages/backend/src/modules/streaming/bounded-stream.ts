/**
 * What a live stream (WebSocket or SSE) may hold in memory for one client.
 * Above the limit nothing more is written: what is left out is counted and
 * said once the client has caught up, and a client that takes nothing for a
 * while is disconnected.
 */

export const STREAM_BUFFER_LIMIT_BYTES = 4 * 1024 * 1024;
/** How long the waiting bytes may stay where they are before the client is let go. */
export const STREAM_STALL_MS = 60_000;

export interface StreamSink {
  /** Bytes written and not yet taken by the client. */
  buffered(): number;
  write(data: string): void;
  /** End the connection; the client connects again. */
  drop(): void;
}

export interface BoundedStreamOptions {
  limitBytes?: number;
  stallMs?: number;
  checkMs?: number;
}

export interface BoundedStream {
  /** True while the client is too far behind to be given more. */
  full(): boolean;
  /** Writes, unless the client is too far behind: then `lines` are counted as left out. */
  send(data: string, lines?: number): boolean;
  close(): void;
}

export function createBoundedStream(
  sink: StreamSink,
  /** The message that says the client fell behind; 0 when the number is not known. */
  notice: (skipped: number) => string,
  { limitBytes = STREAM_BUFFER_LIMIT_BYTES, stallMs = STREAM_STALL_MS, checkMs = 1000 }: BoundedStreamOptions = {},
): BoundedStream {
  let skipped = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lowest = 0;
  let movedAt = 0;
  let closed = false;

  const unwatch = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  const caughtUp = () => {
    unwatch();
    const count = skipped;
    skipped = 0;
    sink.write(notice(count));
  };

  const check = () => {
    const waiting = sink.buffered();
    if (waiting < limitBytes) {
      caughtUp();
    } else if (waiting < lowest) {
      lowest = waiting;
      movedAt = Date.now();
    } else if (Date.now() - movedAt >= stallMs) {
      closed = true;
      unwatch();
      sink.drop();
    }
  };

  const full = () => {
    if (closed) return true;
    const waiting = sink.buffered();
    if (waiting < limitBytes) {
      // Behind until now: say so before anything newer goes out.
      if (timer) caughtUp();
      return false;
    }
    if (!timer) {
      lowest = waiting;
      movedAt = Date.now();
      timer = setInterval(check, checkMs);
    }
    return true;
  };

  return {
    full,
    send(data, lines = 0) {
      if (full()) {
        skipped += lines;
        return false;
      }
      sink.write(data);
      return true;
    },
    close() {
      closed = true;
      unwatch();
    },
  };
}

/** The part of an HTTP response a server sent events stream needs. */
interface SseResponse {
  readonly writableLength: number;
  write(data: string): unknown;
  destroy(): unknown;
  once(event: 'close', listener: () => void): unknown;
}

/** Bounded writer for an SSE response; the client is told with a `skipped` event. */
export function createSseStream(res: SseResponse, options?: BoundedStreamOptions): BoundedStream {
  const stream = createBoundedStream(
    {
      buffered: () => res.writableLength,
      write: (data) => void res.write(data),
      drop: () => void res.destroy(),
    },
    (count) => `data: ${JSON.stringify({ type: 'skipped', count })}\n\n`,
    options,
  );
  res.once('close', () => stream.close());
  return stream;
}

/** Bytes of log JSON per WebSocket message; a single longer log goes alone. */
export const WS_MESSAGE_BYTES = 256 * 1024;

/** `{type:'logs'}` messages of a bounded size, with the number of logs in each. */
export function logsMessages(logs: unknown[], maxBytes = WS_MESSAGE_BYTES): Array<{ data: string; lines: number }> {
  const messages: Array<{ data: string; lines: number }> = [];
  let parts: string[] = [];
  let size = 0;
  const flush = () => {
    if (parts.length === 0) return;
    messages.push({ data: `{"type":"logs","logs":[${parts.join(',')}]}`, lines: parts.length });
    parts = [];
    size = 0;
  };
  for (const log of logs) {
    const json = JSON.stringify(log);
    const bytes = Buffer.byteLength(json);
    if (size + bytes > maxBytes) flush();
    parts.push(json);
    size += bytes;
  }
  flush();
  return messages;
}
