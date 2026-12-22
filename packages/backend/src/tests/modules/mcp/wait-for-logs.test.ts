import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { notificationManager, type LogSubscriber } from '../../../modules/streaming/index.js';
import { pool as database } from '../../../database/connection.js';
import { GrokPool } from '../../../modules/log-pipeline/grok-pool.js';
import { reservoir } from '../../../database/reservoir.js';
import { queryService } from '../../../modules/query/service.js';
import { McpToolError } from '../../../modules/mcp/access-context.js';
import { waitForLogs, acquireWaitSlot } from '../../../modules/mcp/wait-for-logs.js';

const PROJECT = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';

const stored = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  time: new Date(),
  projectId: PROJECT,
  service: 'api',
  level: 'error',
  message: `msg ${id}`,
  metadata: null,
  traceId: null,
  spanId: null,
  sessionId: null,
  ...over,
});

describe('waitForLogs', () => {
  let subscriber: LogSubscriber | undefined;
  let unsubscribe: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    subscriber = undefined;
    unsubscribe = vi.fn();
    vi.spyOn(notificationManager, 'isReady').mockReturnValue(true);
    vi.spyOn(notificationManager, 'subscribe').mockImplementation((s) => {
      subscriber = s;
      return unsubscribe as unknown as () => void;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const params = (over: Record<string, unknown> = {}) => ({
    projectId: PROJECT,
    organizationId: ORG,
    filter: { service: 'api' } as { service?: string; level?: string[]; q?: string },
    timeoutMs: 10_000,
    limit: 20,
    ...over,
  });

  async function notify(ids: string[], rows: ReturnType<typeof stored>[]) {
    vi.spyOn(reservoir, 'getByIds').mockResolvedValue(rows as never);
    await subscriber!.onNotification({ projectId: PROJECT, logIds: ids, timestamp: new Date().toISOString() });
  }

  it('resolves on a matching log after the 500 ms batch window and unsubscribes', async () => {
    const p = waitForLogs(params());
    await notify(['a'], [stored('a')]);
    await vi.advanceTimersByTimeAsync(499);
    await notify(['b'], [stored('b')]);
    await vi.advanceTimersByTimeAsync(2);
    const r = await p;
    expect(r.timedOut).toBe(false);
    expect(r.logs.map((l) => l.id).sort()).toEqual(['a', 'b']);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a non-matching log and times out', async () => {
    const p = waitForLogs(params({ timeoutMs: 3000 }));
    await notify(['a'], [stored('a', { service: 'other' })]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await p).toEqual({ logs: [], timedOut: true, incomplete: false });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('matches a regex off the main thread', async () => {
    vi.useRealTimers();
    const p = waitForLogs(params({ filter: { q: '~("msg [ab]$")' }, limit: 2 }));
    await notify(['a', 'b', 'c'], [stored('a'), stored('b'), stored('c')]);
    expect((await p).logs.map((l) => l.id).sort()).toEqual(['a', 'b']);
  });

  it('says incomplete instead of a plain timeout when rows were left out', async () => {
    vi.useRealTimers();
    // No thread took the batch and the database does not answer either.
    vi.spyOn(GrokPool.prototype, 'run').mockImplementation(async (req) => ({
      outcome: 'overload', groups: req.values.map(() => undefined), elapsedMs: 0, waitedMs: 0,
    }));
    vi.spyOn(database, 'connect').mockImplementation((async () => { throw new Error('no connection'); }) as never);
    const p = waitForLogs(params({ filter: { q: '~("msg [ab]$")' }, timeoutMs: 200 }));
    await notify(['a'], [stored('a')]);
    expect(await p).toEqual({ logs: [], timedOut: false, incomplete: true });
  });

  it('stops early once limit logs are collected', async () => {
    const p = waitForLogs(params({ limit: 2 }));
    await notify(['a', 'b'], [stored('a'), stored('b')]);
    const r = await p;
    expect(r.logs).toHaveLength(2);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unsubscribes when the client aborts', async () => {
    const ac = new AbortController();
    const p = waitForLogs(params({ signal: ac.signal }));
    ac.abort();
    expect(await p).toEqual({ logs: [], timedOut: true, incomplete: false });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unsubscribes when the signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    expect(await waitForLogs(params({ signal: ac.signal }))).toEqual({ logs: [], timedOut: true, incomplete: false });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects and unsubscribes when loading logs fails', async () => {
    const p = waitForLogs(params());
    const assertion = expect(p).rejects.toThrow('boom');
    vi.spyOn(reservoir, 'getByIds').mockRejectedValue(new Error('boom'));
    await subscriber!.onNotification({ projectId: PROJECT, logIds: ['a'], timestamp: '' });
    await assertion;
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns collected logs when a later read fails', async () => {
    const p = waitForLogs(params());
    await notify(['a'], [stored('a')]);
    vi.spyOn(reservoir, 'getByIds').mockRejectedValue(new Error('boom'));
    await subscriber!.onNotification({ projectId: PROJECT, logIds: ['b'], timestamp: '' });
    const r = await p;
    expect(r.logs.map((l) => l.id)).toEqual(['a']);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up timers and abort listener when subscribe throws', async () => {
    vi.spyOn(notificationManager, 'subscribe').mockImplementation(() => {
      throw new Error('no subscribe');
    });
    const ac = new AbortController();
    const remove = vi.spyOn(ac.signal, 'removeEventListener');
    await expect(waitForLogs(params({ signal: ac.signal }))).rejects.toThrow('no subscribe');
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('applies q like the live tail', async () => {
    const p = waitForLogs(params({ filter: { q: 'timeout' }, timeoutMs: 1000 }));
    await notify(['a'], [stored('a', { message: 'all fine' })]);
    await notify(['b'], [stored('b', { message: 'db timeout' })]);
    await vi.advanceTimersByTimeAsync(600);
    expect((await p).logs.map((l) => l.id)).toEqual(['b']);
  });

  describe('polling fallback', () => {
    beforeEach(() => {
      vi.spyOn(notificationManager, 'isReady').mockReturnValue(false);
    });

    it('polls queryLogs every 2 s from the call start and does not subscribe', async () => {
      const start = Date.now();
      const spy = vi
        .spyOn(queryService, 'queryLogs')
        .mockResolvedValueOnce({ logs: [] } as never)
        .mockResolvedValue({ logs: [stored('a')] } as never);
      const p = waitForLogs(params());
      await vi.advanceTimersByTimeAsync(2000);
      expect(spy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(spy).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(600);
      const r = await p;
      expect(r.logs.map((l) => l.id)).toEqual(['a']);
      expect(notificationManager.subscribe).not.toHaveBeenCalled();
      const arg = spy.mock.calls[0][0];
      expect(arg.from?.getTime()).toBe(start);
      expect(arg.skipCache).toBe(true);
      expect(arg.service).toBe('api');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('returns a log that appears at 0.3 s of a 1 s wait', async () => {
      const t0 = Date.now();
      vi.spyOn(queryService, 'queryLogs').mockImplementation(
        async () => ({ logs: Date.now() - t0 >= 300 ? [stored('a')] : [] }) as never,
      );
      const p = waitForLogs(params({ timeoutMs: 1000 }));
      await vi.advanceTimersByTimeAsync(1000);
      const r = await p;
      expect(r.timedOut).toBe(false);
      expect(r.logs.map((l) => l.id)).toEqual(['a']);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('returns a log that appears 1 s before a 10 s deadline', async () => {
      const t0 = Date.now();
      vi.spyOn(queryService, 'queryLogs').mockImplementation(
        async () => ({ logs: Date.now() - t0 >= 9000 ? [stored('a')] : [] }) as never,
      );
      const p = waitForLogs(params({ timeoutMs: 10_000 }));
      await vi.advanceTimersByTimeAsync(10_000);
      const r = await p;
      expect(r.timedOut).toBe(false);
      expect(r.logs.map((l) => l.id)).toEqual(['a']);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('returns collected logs when a later poll throws, rejects when nothing was collected', async () => {
      vi.spyOn(queryService, 'queryLogs')
        .mockResolvedValueOnce({ logs: [stored('a')] } as never)
        .mockRejectedValue(new Error('db down'));
      const p = waitForLogs(params());
      await vi.advanceTimersByTimeAsync(2600);
      expect((await p).logs.map((l) => l.id)).toEqual(['a']);
      expect(vi.getTimerCount()).toBe(0);

      vi.spyOn(queryService, 'queryLogs').mockRejectedValue(new Error('db down'));
      const q = waitForLogs(params());
      const assertion = expect(q).rejects.toThrow('db down');
      await vi.advanceTimersByTimeAsync(2000);
      await assertion;
      expect(vi.getTimerCount()).toBe(0);
    });

    it('times out with no logs', async () => {
      vi.spyOn(queryService, 'queryLogs').mockResolvedValue({ logs: [] } as never);
      const p = waitForLogs(params({ timeoutMs: 5000 }));
      await vi.advanceTimersByTimeAsync(5000);
      expect(await p).toEqual({ logs: [], timedOut: true, incomplete: false });
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('acquireWaitSlot', () => {
  it('allows two concurrent slots per credential, refuses a third, and reuses a released one', () => {
    const r1 = acquireWaitSlot('cred-slot');
    const r2 = acquireWaitSlot('cred-slot');
    expect(() => acquireWaitSlot('cred-slot')).toThrow(McpToolError);
    expect(() => acquireWaitSlot('cred-slot')).toThrow(
      'Too many concurrent wait_for_logs calls for this credential (max 2)',
    );
    expect(() => acquireWaitSlot('other')()).not.toThrow();
    r1();
    r1(); // releasing twice must not free another slot
    const r3 = acquireWaitSlot('cred-slot');
    expect(() => acquireWaitSlot('cred-slot')).toThrow(McpToolError);
    r2();
    r3();
    acquireWaitSlot('cred-slot')();
  });
});
