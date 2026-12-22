// The real graphile-worker over a fake pool: what a database outage does to the queue.
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCronItems } from 'graphile-worker';
import { GraphileRunner } from '../../queue/adapters/graphile-runner.js';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

function database(jobs: string[]) {
  const state = { failing: undefined as (() => Error) | undefined, hanging: false, failAtRecurring: false, failComplete: undefined as (() => Error) | undefined, jobs, done: [] as string[], recurring: 0, unlocked: [] as string[][], lockers: new Set<string>() };
  const answer = async (query: string | { text: string; values?: unknown[] }, params?: unknown[]) => {
    const text = typeof query === 'string' ? query : query.text;
    const values = (typeof query === 'string' ? params : query.values) ?? [];
    while (state.hanging) await wait(20);
    if (state.failing) throw state.failing();
    if (text.includes('force_unlock_workers')) { state.unlocked.push(values[0] as string[]); return { rows: [] }; }
    if (text.includes('server_version_num')) return { rows: [{ server_version_num: '160000', id: 18, biggest_breaking_id: null }] };
    if (text.includes('with specs as')) {
      if (state.failAtRecurring) { state.failing = refused; throw refused(); }
      state.recurring++;
      return { rows: [] };
    }
    if (text.includes('delete from') && text.includes('_private_jobs')) {
      if (state.failComplete) throw state.failComplete();
      state.done.push(String(values[0]));
      return { rows: [] };
    }
    if (text.includes('skip locked')) {
      state.lockers.add(String(values[0]));
      const id = state.jobs.shift();
      return { rows: id ? [{ id, task_id: 1, task_identifier: 'x', attempts: 1, max_attempts: 3, payload: {}, job_queue_id: null }] : [] };
    }
    if (text.includes('_private_tasks')) return { rows: [{ id: 1, identifier: 'x' }] };
    if (text.includes('_private_known_crontabs')) return { rows: [{ identifier: 'x', known_since: new Date(Date.now() - 3_600_000), last_execution: null }] };
    return { rows: [] };
  };
  class Client extends EventEmitter { query = answer; release() {} }
  class Pool extends EventEmitter {
    options = { max: 10 };
    query = answer;
    connect(callback?: (err: unknown, client: Client, release: () => void) => void) {
      const client = new Client();
      this.emit('connect', client);
      if (callback) return callback(null, client, () => {});
      return Promise.resolve(client);
    }
  }
  return { state, pool: new Pool() as never };
}

describe('GraphileRunner', () => {
  let runner: GraphileRunner;
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'trace').mockImplementation(() => {});
  });
  afterEach(async () => {
    await runner.stop();
    vi.restoreAllMocks();
  });

  it('records the jobs that end during an outage when it is over, once, and works on the others', async () => {
    const { state, pool } = database(['1', '2', '3', '4', '5']);
    const ran: string[] = [];
    runner = new GraphileRunner(pool, { taskList: { x: async (_, { job }) => { ran.push(job.id); await wait(200); } }, cronItems: [] });
    await runner.start();
    await wait(100);
    expect(runner.isHealthy()).toBe(true);
    state.failing = refused;
    await wait(300);
    expect(runner.isHealthy()).toBe(false);
    state.failing = undefined;
    state.jobs.push('6', '7');
    await vi.waitFor(() => expect([...state.done].sort()).toEqual(['1', '2', '3', '4', '5', '6', '7']), { timeout: 6000 });
    expect([...ran].sort()).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(runner.isHealthy()).toBe(true);
    expect(state.unlocked).toEqual([]);
  });

  it('a recurring job due during an outage waits for its end', async () => {
    const { state, pool } = database([]);
    // Backfilled at the start: the same query as the one of each minute.
    const cronItems = parseCronItems([{ task: 'x', match: '* * * * *', identifier: 'x', options: { backfillPeriod: 60_000 } }]);
    runner = new GraphileRunner(pool, { taskList: { x: async () => {} }, cronItems, maxWaitMs: 100 });
    state.failAtRecurring = true;
    await runner.start();
    await wait(300);
    expect(runner.isHealthy()).toBe(false);
    expect(state.recurring).toBe(0);
    state.failAtRecurring = false;
    state.failing = undefined;
    await vi.waitFor(() => expect(state.recurring).toBeGreaterThan(0), { timeout: 5000 });
    await vi.waitFor(() => expect(runner.isHealthy()).toBe(true), { timeout: 5000 });
  });

  it('starts again after a worker died, gives its job back, and never runs twice at once', async () => {
    const { state, pool } = database(['1']);
    let working = 0;
    let together = 0;
    runner = new GraphileRunner(pool, { taskList: { x: async () => { together = Math.max(together, ++working); await wait(50); working--; } }, cronItems: [], maxWaitMs: 100 });
    state.failComplete = () => Object.assign(new Error('permission denied'), { severity: 'ERROR', code: '42501' });
    await runner.start();
    await vi.waitFor(() => expect(state.unlocked).toHaveLength(1), { timeout: 5000 });
    expect(state.unlocked[0]).toHaveLength(5);
    expect(state.unlocked[0]).toEqual(expect.arrayContaining([...state.lockers].slice(0, 5)));
    state.failComplete = undefined;
    state.jobs.push('1');
    await vi.waitFor(() => expect(state.done).toEqual(['1']), { timeout: 5000 });
    expect(together).toBe(1);
    expect(runner.isHealthy()).toBe(true);
  });

  it.each([
    ['refuses', (state: ReturnType<typeof database>['state']) => { state.failing = refused; }],
    ['does not answer', (state: ReturnType<typeof database>['state']) => { state.hanging = true; }],
  ])('gives up, once and with a message, when the database %s for too long', async (_, breakIt) => {
    const { state, pool } = database([]);
    const onGiveUp = vi.fn();
    runner = new GraphileRunner(pool, { taskList: { x: async () => {} }, cronItems: [], onGiveUp, giveUpMs: 600 });
    await runner.start();
    await wait(800);
    expect(onGiveUp).not.toHaveBeenCalled();
    breakIt(state);
    await vi.waitFor(() => expect(onGiveUp).toHaveBeenCalled(), { timeout: 5000 });
    await wait(500);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect(onGiveUp.mock.calls[0][0]).toContain('has not worked for');
    state.failing = undefined;
    state.hanging = false;
  });

  it('a stop asked for stays a stop, also during an outage', async () => {
    const { state, pool } = database(['1']);
    runner = new GraphileRunner(pool, { taskList: { x: async () => { await wait(100); } }, cronItems: [], maxWaitMs: 50 });
    await runner.start();
    await vi.waitFor(() => expect(state.jobs).toEqual([]));
    state.failing = refused;
    await wait(300);
    await runner.stop();
    state.failing = undefined;
    state.jobs.push('2');
    await wait(1500);
    expect(state.jobs).toEqual(['2']);
    expect(runner.isHealthy()).toBe(false);
  });
});
