import type { PoolClient, QueryConfig, QueryResult } from 'pg';
import { pool } from '../../database/connection.js';

/** Longest wait for an answer about the lock: a server that is gone must not hold a pass up. */
const ANSWER_LIMIT_MS = 5_000;

/** `query` of a client with a time limit on this side; the client is unusable after it. */
const ask = (client: PoolClient, text: string, values?: unknown[]): Promise<QueryResult> =>
  client.query({ text, values, query_timeout: ANSWER_LIMIT_MS } as QueryConfig);

/**
 * Has the server look after this connection: one of a worker that vanished without a word
 * (power, network) is closed, and its lock free, after about a minute instead of the two
 * hours of the system default. Not every platform or socket has these settings.
 */
const KEEPALIVE = 'SET tcp_keepalives_idle = 30; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3';

export interface HeldLock {
  /** Whether the connection, and the lock with it, is still there. */
  alive(): Promise<boolean>;
  release(): Promise<void>;
}

/**
 * Takes an advisory lock, or returns null when another worker has it. The lock belongs to
 * a transaction on a connection of its own: it goes away with the process or the connection.
 */
export async function takeLock(name: string): Promise<HeldLock | null> {
  const client = await pool.connect();
  let broken: Error | undefined;
  let released = false;
  // A checked out client reports a lost connection here; without a listener it would end the process.
  const onError = (err: Error) => {
    broken = err;
  };
  client.on('error', onError);
  const release = async () => {
    if (released) return;
    released = true;
    if (!broken) await ask(client, 'ROLLBACK').catch(onError);
    client.off('error', onError);
    client.release(broken);
  };
  try {
    await ask(client, KEEPALIVE).catch(() => undefined);
    await ask(client, 'BEGIN');
    const { rows } = await ask(client, 'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', [name]);
    if (!rows[0].acquired) {
      await release();
      return null;
    }
  } catch (err) {
    onError(err as Error);
    await release();
    throw err;
  }
  return {
    async alive() {
      if (!broken) await ask(client, 'SELECT 1').catch(onError);
      return !broken;
    },
    release,
  };
}

/** A lock one worker process holds at a time, for as long as any of its overlapping runs needs it. */
export class ProcessLock {
  private users = 0;
  private held: HeldLock | null = null;
  /** Taking and giving back go one after the other. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly name: string) {}

  private inTurn<T>(step: () => Promise<T>): Promise<T> {
    const result = this.turn.then(step);
    this.turn = result.catch(() => undefined);
    return result;
  }

  /** `fn` while this process holds the lock, or null when another one has it. */
  async run<T>(fn: () => Promise<T>): Promise<T | null> {
    if (!(await this.inTurn(() => this.acquire()))) return null;
    try {
      return await fn();
    } finally {
      await this.inTurn(() => this.giveBack());
    }
  }

  private async acquire(): Promise<boolean> {
    // The connection was lost under a run that is still going: take the lock again.
    if (this.held && !(await this.held.alive())) await this.close();
    this.held ??= await takeLock(this.name);
    if (!this.held) return false;
    this.users++;
    return true;
  }

  private async giveBack(): Promise<void> {
    if (--this.users === 0) await this.close();
  }

  private async close(): Promise<void> {
    const held = this.held;
    this.held = null;
    await held?.release();
  }
}
