import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { createBoundedStream, createSseStream, logsMessages } from '../../../modules/streaming/bounded-stream.js';

/** A client that takes messages only when told to. */
function setup() {
  const written: string[] = [];
  const pending: Array<() => void> = [];
  const drop = vi.fn();
  const stream = createBoundedStream(
    {
      write: (data, taken) => {
        written.push(data);
        pending.push(taken);
      },
      drop,
    },
    (skipped) => `skipped:${skipped}`,
    { limitBytes: 100, maxBytes: 300, stallMs: 5000, checkMs: 1000 },
  );
  /** The client takes this many messages, each making room for the next. */
  const read = (count = Infinity) => {
    for (let i = 0; i < count && pending.length > 0; i++) pending.shift()!();
  };
  return { stream, written, drop, read };
}

const line = (n: number) => `${n}`.padEnd(60, '.');

describe('createBoundedStream', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('hands over one message at a time, in order, to a client that keeps up', () => {
    const t = setup();
    for (let i = 0; i < 20; i++) {
      expect(t.stream.send(line(i), 1)).toBe(true);
      t.read();
    }
    vi.advanceTimersByTime(60_000);
    expect(t.written).toEqual(Array.from({ length: 20 }, (_, i) => line(i)));
    expect(t.drop).not.toHaveBeenCalled();
  });

  it('gives a whole large batch to a client that is not behind', () => {
    const t = setup();
    t.stream.sendBatch(Array.from({ length: 4 }, (_, i) => ({ data: line(i), lines: 1 })));
    expect(t.written).toHaveLength(1);
    t.read();
    expect(t.written).toEqual([line(0), line(1), line(2), line(3)]);
  });

  it('holds no more than the most, and says how many were left out', () => {
    const t = setup();
    for (let i = 0; i < 50; i++) t.stream.send(line(i), 1);
    expect(t.stream.waiting()).toBeLessThan(360);
    expect(t.stream.full()).toBe(true);

    t.read();
    expect(t.written.at(-1)).toBe('skipped:45');
    expect(t.stream.waiting()).toBe(0);
  });

  it('leaves out a whole batch of a client that is behind, and says so before anything newer', () => {
    const t = setup();
    t.stream.send(line(0), 1);
    t.stream.send(line(1), 1);
    t.stream.sendBatch([{ data: line(2), lines: 3 }]);
    t.read(1);
    t.stream.send('newer', 1);
    t.read();
    expect(t.written).toEqual([line(0), line(1), 'skipped:3', 'newer']);
  });

  it('keeps a client that takes one message now and then', () => {
    const t = setup();
    for (let i = 0; i < 5; i++) t.stream.send(line(i), 1);
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(4000);
      t.read(1);
    }
    expect(t.drop).not.toHaveBeenCalled();
    expect(t.written).toHaveLength(5);
  });

  it('lets go of a client that takes nothing, also below the limit', () => {
    const t = setup();
    t.stream.send(line(0), 1);
    vi.advanceTimersByTime(6000);
    expect(t.drop).toHaveBeenCalledTimes(1);
    expect(t.stream.send('more', 1)).toBe(false);
    expect(t.stream.waiting()).toBeLessThan(100);
  });
});

describe('createSseStream', () => {
  it('drops what is sent after the end, also with data still waiting', async () => {
    let response!: http.ServerResponse;
    const server = http.createServer((_req, res) => (response = res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
    client.on('error', () => {});
    client.pause();
    client.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
    await vi.waitFor(() => expect(response).toBeDefined());

    const errors: unknown[] = [];
    const stream = createSseStream(response);
    response.on('error', (error) => errors.push(error));
    stream.send('x'.repeat(8 * 1024 * 1024), 1);
    stream.end('data: bye\n\n');
    for (let i = 0; i < 3; i++) expect(stream.send('late', 1)).toBe(false);
    stream.end();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(errors).toEqual([]);
    client.destroy();
    server.closeAllConnections();
    server.close();
  });
});

describe('logsMessages', () => {
  it('splits a large batch and keeps every row in order', () => {
    const logs = Array.from({ length: 10 }, (_, i) => ({ id: i, message: 'm'.repeat(100) }));
    const messages = logsMessages(logs, 300);
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.reduce((n, m) => n + m.lines, 0)).toBe(10);
    expect(messages.flatMap((m) => JSON.parse(m.data).logs.map((l: { id: number }) => l.id))).toEqual(
      logs.map((l) => l.id),
    );
  });

  it('keeps a small batch in one message', () => {
    expect(logsMessages([{ id: 1 }, { id: 2 }])).toEqual([{ data: '{"type":"logs","logs":[{"id":1},{"id":2}]}', lines: 2 }]);
  });
});
