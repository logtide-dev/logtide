import { describe, it, expect, vi, afterEach } from 'vitest';
import { QueryTimeoutError } from '@logtide/reservoir';
import { createLiveTailPoll, LIVE_TAIL_MAX_WINDOW_MS, LIVE_TAIL_TIMEOUTS_BEFORE_STOP } from '../../../modules/traces/live-tail.js';

const trace = (id: string, at: number) => ({ trace_id: id, start_time: new Date(at) });

function setup(list = vi.fn(async (_from: Date, _to: Date) => [] as ReturnType<typeof trace>[])) {
  const out = { send: vi.fn(), beat: vi.fn(), stop: vi.fn() };
  return { list, ...out, poll: createLiveTailPoll({ list, ...out }) };
}

describe('live tail poll', () => {
  afterEach(() => vi.useRealTimers());

  it('skips a tick while the one before is still reading', async () => {
    let done!: () => void;
    const list = vi.fn(() => new Promise<never[]>((resolve) => (done = () => resolve([]))));
    const { poll } = setup(list);
    const first = poll();
    await poll();
    await poll();
    expect(list).toHaveBeenCalledTimes(1);
    done();
    await first;
    void poll();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('never reads a window longer than its bound', async () => {
    vi.useFakeTimers({ now: 0 });
    const { poll, list } = setup();
    vi.setSystemTime(10 * LIVE_TAIL_MAX_WINDOW_MS);
    await poll();
    const [from, to] = list.mock.calls[0];
    expect(to.getTime() - from.getTime()).toBe(LIVE_TAIL_MAX_WINDOW_MS);
  });

  it('sends each trace once and reads on from the newest', async () => {
    vi.useFakeTimers({ now: 1000 });
    const list = vi.fn(async () => [trace('a', 1500)]);
    const { poll, send } = setup(list);
    await poll();
    await poll();
    expect(send).toHaveBeenCalledTimes(1);
    expect((list.mock.calls[1] as unknown as Date[])[0].getTime()).toBe(1500);
  });

  it('stops after repeated timeouts and says why', async () => {
    const list = vi.fn(async () => {
      throw new QueryTimeoutError(30_000);
    });
    const { poll, stop, beat } = setup(list);
    for (let i = 0; i < LIVE_TAIL_TIMEOUTS_BEFORE_STOP + 2; i++) await poll();
    expect(list).toHaveBeenCalledTimes(LIVE_TAIL_TIMEOUTS_BEFORE_STOP);
    expect(beat).toHaveBeenCalledTimes(LIVE_TAIL_TIMEOUTS_BEFORE_STOP - 1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop.mock.calls[0][0]).toMatch(/too long/);
  });

  it('counts only timeouts in a row', async () => {
    let n = 0;
    const list = vi.fn(async () => {
      if (++n % 2) throw new QueryTimeoutError(30_000);
      return [];
    });
    const { poll, stop } = setup(list);
    for (let i = 0; i < 10; i++) await poll();
    expect(stop).not.toHaveBeenCalled();
  });

  it('stops on any other error, without a reason to show', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { poll, stop, list } = setup(vi.fn(async () => Promise.reject(new Error('boom'))));
    await poll();
    await poll();
    expect(list).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith(null);
    error.mockRestore();
  });
});
