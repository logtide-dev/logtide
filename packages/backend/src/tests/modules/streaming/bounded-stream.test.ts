import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createBoundedStream, logsMessages } from '../../../modules/streaming/bounded-stream.js';

/** A client that takes bytes only when told to. */
function setup() {
  const written: string[] = [];
  let waiting = 0;
  const drop = vi.fn();
  const stream = createBoundedStream(
    {
      buffered: () => waiting,
      write: (data) => {
        written.push(data);
        waiting += data.length;
      },
      drop,
    },
    (skipped) => `skipped:${skipped}`,
    { limitBytes: 100, stallMs: 5000, checkMs: 1000 },
  );
  return { stream, written, drop, waiting: () => waiting, read: (bytes: number) => (waiting = Math.max(0, waiting - bytes)) };
}

describe('createBoundedStream', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('writes everything to a client that keeps up', () => {
    const t = setup();
    for (let i = 0; i < 20; i++) {
      expect(t.stream.send('x'.repeat(60), 1)).toBe(true);
      t.read(60);
    }
    vi.advanceTimersByTime(60_000);
    expect(t.written).toHaveLength(20);
    expect(t.drop).not.toHaveBeenCalled();
  });

  it('stops writing above the limit and says how many were left out', () => {
    const t = setup();
    for (let i = 0; i < 50; i++) t.stream.send('x'.repeat(60), 1);
    expect(t.written).toHaveLength(2);
    expect(t.waiting()).toBe(120);

    t.read(120);
    vi.advanceTimersByTime(1000);
    expect(t.written.at(-1)).toBe('skipped:48');
    expect(t.drop).not.toHaveBeenCalled();
  });

  it('says what was left out before anything newer', () => {
    const t = setup();
    for (let i = 0; i < 3; i++) t.stream.send('x'.repeat(60), 1);
    t.read(120);
    t.stream.send('newer', 1);
    expect(t.written.slice(-2)).toEqual(['skipped:1', 'newer']);
  });

  it('keeps a slow client that still reads', () => {
    const t = setup();
    for (let i = 0; i < 3; i++) t.stream.send('x'.repeat(600), 1);
    for (let i = 0; i < 30; i++) {
      vi.advanceTimersByTime(1000);
      t.read(10);
    }
    expect(t.drop).not.toHaveBeenCalled();
  });

  it('lets go of a client that reads nothing', () => {
    const t = setup();
    for (let i = 0; i < 3; i++) t.stream.send('x'.repeat(60), 1);
    vi.advanceTimersByTime(6000);
    expect(t.drop).toHaveBeenCalledTimes(1);
    expect(t.stream.send('more', 1)).toBe(false);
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
