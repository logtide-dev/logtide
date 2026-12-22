/**
 * What a live stream (WebSocket or SSE) may hold in memory for one client.
 * Messages wait in a list of their own and reach the socket one at a time, so
 * every one the client takes shows as progress. With too much waiting nothing
 * more is added: what is left out is counted and said once the client has
 * caught up, and a client that takes nothing for a while is disconnected.
 */

/** Waiting bytes above which a client is behind: nothing new is read for it. */
export const STREAM_BUFFER_LIMIT_BYTES = 1024 * 1024;
/** The most that waits, the batch that was being added when it fell behind included. */
export const STREAM_BUFFER_MAX_BYTES = 12 * 1024 * 1024;
/** How long nothing may be taken, with something waiting, before the client is let go. */
export const STREAM_STALL_MS = 60_000;
/** A client behind for this long is told so, also when nothing was counted. */
const HELD_NOTICE_MS = 10_000;
/** How long an ended response may take to hand over what is left. */
const END_GRACE_MS = 10_000;

export interface StreamSink {
  /** Writes one message and calls `taken` once the connection has taken it. */
  write(data: string, taken: () => void): void;
  /** End the connection; the client connects again. */
  drop(): void;
}

export interface BoundedStreamOptions {
  limitBytes?: number;
  maxBytes?: number;
  stallMs?: number;
  checkMs?: number;
}

export interface BoundedStream {
  /** True while the client is too far behind to be read for. */
  full(): boolean;
  /** Bytes waiting for the client. */
  waiting(): number;
  /** Adds one message, unless the most is waiting already: then `lines` are counted as left out. */
  send(data: string, lines?: number): boolean;
  /** Messages that belong together: all left out and counted when the client is behind. */
  sendBatch(messages: Array<{ data: string; lines: number }>): void;
  close(): void;
}

export function createBoundedStream(
  sink: StreamSink,
  /** The message that says the client fell behind; 0 when the number is not known. */
  notice: (skipped: number) => string,
  {
    limitBytes = STREAM_BUFFER_LIMIT_BYTES,
    maxBytes = STREAM_BUFFER_MAX_BYTES,
    stallMs = STREAM_STALL_MS,
    checkMs = 1000,
  }: BoundedStreamOptions = {},
): BoundedStream {
  let queue: string[] = [];
  let queued = 0;
  /** Size of the message the sink has and has not taken yet. */
  let inflight = 0;
  let pumping = false;
  let skipped = 0;
  let behindSince = 0;
  let movedAt = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const waiting = () => queued + inflight;

  const unwatch = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  const close = () => {
    closed = true;
    queue = [];
    queued = 0;
    unwatch();
  };

  const check = () => {
    if (waiting() === 0) {
      unwatch();
    } else if (Date.now() - movedAt >= stallMs) {
      close();
      sink.drop();
    }
  };

  const pump = () => {
    if (pumping) return;
    pumping = true;
    while (!closed && inflight === 0 && queue.length > 0) {
      const data = queue.shift()!;
      const size = Buffer.byteLength(data) || 1;
      queued -= size;
      inflight = size;
      sink.write(data, taken);
    }
    pumping = false;
  };

  const enqueue = (data: string) => {
    if (!timer) {
      movedAt = Date.now();
      timer = setInterval(check, checkMs);
    }
    queue.push(data);
    queued += Buffer.byteLength(data) || 1;
    pump();
  };

  /** Says what was left out, before anything newer. */
  const tell = () => {
    const count = skipped;
    const held = behindSince > 0 && Date.now() - behindSince >= HELD_NOTICE_MS;
    skipped = 0;
    behindSince = 0;
    if (count > 0 || held) enqueue(notice(count));
  };

  function taken() {
    inflight = 0;
    movedAt = Date.now();
    if (closed) return;
    if (waiting() < limitBytes) tell();
    pump();
    if (waiting() === 0) unwatch();
  }

  const full = () => {
    if (closed) return true;
    if (waiting() < limitBytes) return false;
    behindSince ||= Date.now();
    return true;
  };

  const send = (data: string, lines = 0) => {
    if (closed || waiting() >= maxBytes) {
      skipped += lines;
      behindSince ||= Date.now();
      return false;
    }
    if (skipped > 0) tell();
    enqueue(data);
    return true;
  };

  return {
    full,
    waiting,
    send,
    sendBatch(messages) {
      if (full()) {
        for (const message of messages) skipped += message.lines;
        return;
      }
      for (const message of messages) send(message.data, message.lines);
    },
    close,
  };
}

/** The part of an HTTP response a server sent events stream needs. */
interface SseResponse {
  readonly destroyed: boolean;
  write(data: string, taken?: () => void): unknown;
  end(): unknown;
  destroy(): unknown;
  on(event: 'error', listener: () => void): unknown;
  once(event: 'close', listener: () => void): unknown;
}

export interface SseStream extends BoundedStream {
  /** Ends the response, after `last` when given. Whatever is sent afterwards is dropped. */
  end(last?: string): void;
}

/** Bounded writer for an SSE response; the client is told with a `skipped` event. */
export function createSseStream(res: SseResponse, options?: BoundedStreamOptions): SseStream {
  const stream = createBoundedStream(
    {
      write: (data, taken) => void res.write(data, taken),
      drop: () => void res.destroy(),
    },
    (count) => `data: ${JSON.stringify({ type: 'skipped', count })}\n\n`,
    options,
  );
  // A failed write means the client is gone, which `close` handles.
  res.on('error', () => {});
  res.once('close', () => stream.close());
  let ended = false;
  return {
    ...stream,
    end(last) {
      if (ended) return;
      ended = true;
      stream.close();
      if (res.destroyed) return;
      if (last !== undefined) res.write(last);
      res.end();
      // A client that takes nothing would keep what is left for ever.
      const grace = setTimeout(() => res.destroy(), END_GRACE_MS);
      grace.unref?.();
      res.once('close', () => clearTimeout(grace));
    },
  };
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
