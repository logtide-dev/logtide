import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { run, type ParsedCronItem, type Runner, type TaskList, type WorkerEvents } from 'graphile-worker';
import type { Pool, PoolClient, QueryResult } from 'pg';

interface Settings {
  taskList: TaskList;
  cronItems: ParsedCronItem[];
  /** The queue did not come back in time. The default ends the process, for whoever started it to start it again. */
  onGiveUp?: (message: string) => void;
  maxWaitMs?: number;
  giveUpMs?: number;
}
interface Life {
  runner: Runner;
  ending: AbortController;
  workerIds: string[];
  since: number;
}

/** A query without an answer for this long means the queue is not working. */
const STUCK_MS = 10_000;

/** The connection was lost, or the server cannot serve now (stopping, full, read only): the same query works later. */
function isPassing(err: unknown): boolean {
  const { severity, code } = err as { severity?: string; code?: string };
  return !severity || /^(08|53|57P|25006)/.test(code ?? '');
}

function withOwn<T extends object>(target: T, own: Record<string, unknown>): T {
  return new Proxy(target, {
    get(_, key) {
      if (typeof key === 'string' && Object.hasOwn(own, key)) return own[key];
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Keeps one graphile-worker runner alive. On its own the library loses a worker for good, and leaves its job locked
 * for 4 hours, when a job ends while the database is away; a recurring job due in that moment ends the process.
 * So a lost connection reaches the library as an error it already tries again, recurring jobs wait for the database,
 * a runner that stops all the same is started again, and one that cannot be is given up.
 */
export class GraphileRunner {
  private life: Life | null = null;
  private restarting: Promise<void> | null = null;
  private readonly stopping = new AbortController();
  private watch?: NodeJS.Timeout;
  private waitMs = 1000;
  /** What does not work now, and since when. */
  private readonly troubles = new Map<string, number>();
  private readonly asked = new Set<{ at: number }>();

  constructor(private readonly pool: Pool, private readonly settings: Settings) {}

  async start(): Promise<void> {
    const giveUpMs = this.settings.giveUpMs ?? 5 * 60_000;
    this.watch = setInterval(() => {
      if (this.troubledFor() < giveUpMs) return;
      clearInterval(this.watch);
      const message = `[Graphile] The job queue has not worked for ${Math.round(giveUpMs / 1000)} s (${[...this.troubles.keys()].join(', ') || 'no answer'}), ending the process so that it is started again`;
      (this.settings.onGiveUp ?? ((text) => { console.error(text); process.exit(1); }))(message);
    }, Math.min(1000, giveUpMs / 4));
    try {
      await this.launch();
    } catch (err) {
      clearInterval(this.watch);
      throw err;
    }
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    clearInterval(this.watch);
    await this.restarting;
    if (this.life) await this.end(this.life);
    this.life = null;
  }

  isHealthy(): boolean {
    return this.life !== null && !this.stopping.signal.aborted && this.troubles.size === 0 && this.troubledFor() < STUCK_MS;
  }

  private troubledFor(): number {
    return performance.now() - Math.min(performance.now(), ...this.troubles.values(), ...[...this.asked].map(({ at }) => at));
  }

  private trouble(name: string): void {
    if (!this.troubles.has(name)) this.troubles.set(name, performance.now());
  }

  private async launch(): Promise<void> {
    const ending = new AbortController();
    const workerIds: string[] = [];
    const events = new EventEmitter() as WorkerEvents;
    events.on('worker:create', ({ worker }) => { workerIds.push(worker.workerId); });
    events.on('worker:fatalError', ({ error }) => this.ended(error));
    const runner = await run({
      pgPool: this.poolFor(ending.signal),
      taskList: this.settings.taskList,
      parsedCronItems: this.settings.cronItems,
      concurrency: 5,
      pollInterval: 1000,
      noHandleSignals: true, // We handle signals ourselves
      events,
    });
    this.life = { runner, ending, workerIds, since: performance.now() };
    runner.promise.then(() => this.ended('it ended'), (err) => this.ended(err));
  }

  private ended(reason: unknown): void {
    if (this.stopping.signal.aborted || this.restarting || !this.life) return;
    this.restarting = this.restart(this.life, reason).finally(() => { this.restarting = null; });
  }

  private async restart(old: Life, reason: unknown): Promise<void> {
    this.life = null;
    this.trouble('runner stopped');
    const maxWaitMs = this.settings.maxWaitMs ?? 30_000;
    if (performance.now() - old.since > 2 * maxWaitMs) this.waitMs = 1000;
    console.error('[Graphile] The job queue stopped on its own, starting it again:', reason);
    await this.end(old); // never two at once
    for (;;) {
      await this.wait(Math.min(this.waitMs, maxWaitMs), this.stopping.signal);
      this.waitMs = Math.min(this.waitMs * 2, maxWaitMs);
      if (this.stopping.signal.aborted) return;
      try {
        // Nobody works on what these workers held any more
        await this.pool.query('SELECT graphile_worker.force_unlock_workers($1::text[])', [old.workerIds]);
        await this.launch();
        this.troubles.delete('runner stopped');
        console.log('[Graphile] The job queue works again');
        return;
      } catch (err) {
        console.error('[Graphile] The job queue could not be started, trying again:', err);
      }
    }
  }

  private async end({ runner, ending }: Life): Promise<void> {
    ending.abort();
    await runner.stop().catch(() => {}); // refused when it already stopped on its own
    await runner.promise.catch(() => {});
  }

  private async wait(ms: number, signal: AbortSignal): Promise<void> {
    await sleep(ms, undefined, { signal }).catch(() => {});
  }

  /** One question to the database: 57P03 is a code the library tries again, with growing waits. */
  private async ask<T>(question: () => Promise<T>): Promise<T> {
    const asked = { at: performance.now() };
    this.asked.add(asked);
    try {
      const answer = await question();
      this.troubles.delete('database');
      return answer;
    } catch (err) {
      if (!isPassing(err)) throw err;
      this.trouble('database');
      if (this.stopping.signal.aborted) throw err;
      throw Object.assign(new Error((err as Error).message, { cause: err }), { code: '57P03' });
    } finally {
      this.asked.delete(asked);
    }
  }

  /** The pool as the library sees it. Only its recurring jobs use `pool.query`, and an error there would end the process. */
  private poolFor(ending: AbortSignal): Pool {
    const clientFor = (client: PoolClient) =>
      withOwn(client, { query: (...args: unknown[]) => this.ask(() => (client.query as (...a: unknown[]) => Promise<QueryResult>)(...args)) });
    const recurring = async (...args: unknown[]): Promise<unknown> => {
      for (let ms = 1000; !ending.aborted; ms = Math.min(ms * 2, this.settings.maxWaitMs ?? 30_000)) {
        try {
          const answer = await this.ask(() => (this.pool.query as (...a: unknown[]) => Promise<QueryResult>)(...args));
          this.troubles.delete('recurring jobs');
          return answer;
        } catch (err) {
          this.trouble('recurring jobs');
          console.error('[Graphile] Recurring jobs wait for the database:', (err as Error).message);
          await this.wait(ms, ending);
        }
      }
      this.troubles.delete('recurring jobs');
      return { rows: [] };
    };
    return withOwn(this.pool, {
      connect: (callback?: Parameters<Pool['connect']>[0]) =>
        callback ? this.pool.connect(callback) : this.ask(() => this.pool.connect()).then(clientFor),
      query: recurring,
    });
  }
}
